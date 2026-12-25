import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    getGlobalConfigPath,
    getWorkspaceConfigPath,
    loadConfigFileStrict,
    loadDaemonConfig
} from "./config.js";
import { assertNoSymlinkInChainSync } from "./fs-atomic.js";
import { getHostConfigPath, isPluginEnabledInHostConfig } from "./host-config.js";
import { getIpcAddress, probeSocketActive, sendIpcRequest } from "./ipc.js";
import { resolveDefaultLogFilePath } from "./logger.js";
import { isPidAlive, resolveDefaultPidFilePath } from "./pid-lock.js";
import { sanitizeHomeDirPaths, sanitizeSecretText } from "./sanitizer.js";
import type { DaemonStatusSnapshot } from "./types.js";
import { sendTestWebhook, validateDiscordWebhookUrl } from "./webhook.js";

export type CliCheckLevel = "PASS" | "WARN" | "FAIL";

export interface CliCheckResult {
    id: string;
    label: string;
    level: CliCheckLevel;
    message: string;
}

export interface CliRuntimeOptions {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    homedir?: string;
    nodeVersion?: string;
    fetchImpl?: typeof fetch;
    probeDiscordIpc?: () => Promise<string[]>;
    queryDaemonStatus?: (ipcPath: string) => Promise<DaemonStatusSnapshot | null>;
    hostConfigPath?: string;
    globalConfigPath?: string;
    pidFile?: string;
    logFile?: string;
}

export interface CliResult {
    exitCode: number;
    output: string;
}

type PrimaryCommand = "status" | "doctor" | "test-webhook";

interface ParsedArgs {
    command: PrimaryCommand | "help";
    json: boolean;
    cwd?: string;
    error?: string;
}

const DISCORD_IPC_PROBE_TIMEOUT_MS = 30;
const STATUS_QUERY_TIMEOUT_MS = 500;
const USAGE_TEXT = [
    "Antigravity Discord Rich Presence CLI",
    "",
    "Usage:",
    "  antigravity-discord-rpc --status [--json]",
    "  antigravity-discord-rpc --doctor [--json] [--cwd <dir>]",
    "  antigravity-discord-rpc --test-webhook [--json]",
    "  antigravity-discord-rpc --help | -h",
    "",
    "Options:",
    "  --status        Query live daemon status over IPC",
    "  --doctor        Run 6 read-only environment and safety diagnostics",
    "  --test-webhook  Send a test embed to the global/env Discord webhook",
    "  --json          Emit machine-readable JSON output",
    "  --cwd <dir>     Workspace directory for --doctor workspace config check",
    "  --help, -h      Show this usage message"
].join("\n");

function sanitizeText(value: string, homedir: string): string {
    return sanitizeHomeDirPaths(sanitizeSecretText(value), homedir);
}

function formatUptime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) {
        return "0s";
    }
    const total = Math.floor(seconds);
    if (total < 60) {
        return `${total}s`;
    }
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours > 0) {
        return `${hours}h ${minutes}m ${secs}s (${total}s)`;
    }
    return `${minutes}m ${secs}s (${total}s)`;
}

function parseNodeMajorVersion(raw: string): number | null {
    const match = /^v?(\d+)(?:\.\d+)?(?:\.\d+)?/i.exec(raw.trim());
    if (!match) {
        return null;
    }
    const major = Number.parseInt(match[1], 10);
    return Number.isFinite(major) ? major : null;
}

function resolveIpcPath(env: NodeJS.ProcessEnv, hasCustomEnv: boolean): string {
    const ipc = env.AGY_IPC_PATH?.trim();
    if (ipc) {
        return ipc;
    }
    const pipe = env.AGY_DISCORD_RPC_PIPE?.trim();
    if (pipe) {
        return pipe;
    }
    if (hasCustomEnv) {
        return process.platform === "win32"
            ? "\\\\.\\pipe\\agy-discord-rpc"
            : "/tmp/agy-discord-rpc.sock";
    }
    return getIpcAddress();
}

function parseCliArgs(argv: string[]): ParsedArgs {
    const primaryModes = new Set<PrimaryCommand>();
    let help = false;
    let json = false;
    let cwd: string | undefined;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--status") {
            primaryModes.add("status");
            continue;
        }
        if (arg === "--doctor") {
            primaryModes.add("doctor");
            continue;
        }
        if (arg === "--test-webhook") {
            primaryModes.add("test-webhook");
            continue;
        }
        if (arg === "--json") {
            json = true;
            continue;
        }
        if (arg === "--help" || arg === "-h") {
            help = true;
            continue;
        }
        if (arg === "--cwd") {
            const next = argv[i + 1];
            if (!next || next.trim().length === 0 || next.startsWith("--") || next === "-h") {
                return {
                    command: "help",
                    json,
                    error: "Missing value for --cwd."
                };
            }
            cwd = next;
            i++;
            continue;
        }
        if (arg.startsWith("--cwd=")) {
            const value = arg.slice("--cwd=".length);
            if (!value || value.trim().length === 0) {
                return {
                    command: "help",
                    json,
                    error: "Missing value for --cwd."
                };
            }
            cwd = value;
            continue;
        }
        return {
            command: "help",
            json,
            error: `Unknown argument: ${arg}`
        };
    }

    if (primaryModes.size > 1) {
        return {
            command: "help",
            json,
            error: "Flags --status, --doctor, and --test-webhook are mutually exclusive; specify only one."
        };
    }

    if (help || primaryModes.size === 0) {
        return { command: "help", json, cwd };
    }

    const [command] = primaryModes;
    return { command, json, cwd };
}

function getUnixDiscordCandidatePaths(env: NodeJS.ProcessEnv): string[] {
    const baseDirs = new Set<string>();
    for (const raw of [env.XDG_RUNTIME_DIR, env.TMPDIR, env.TMP, env.TEMP, "/tmp"]) {
        const trimmed = raw?.trim();
        if (trimmed) {
            baseDirs.add(trimmed);
        }
    }

    const scanDirs = new Set<string>();
    for (const base of baseDirs) {
        scanDirs.add(base);
        scanDirs.add(path.join(base, "snap.discord"));
        scanDirs.add(path.join(base, "app", "com.discordapp.Discord"));
    }

    const candidates = new Set<string>();
    for (const dir of scanDirs) {
        for (let i = 0; i <= 9; i++) {
            candidates.add(path.join(dir, `discord-ipc-${i}`));
        }
    }
    return Array.from(candidates);
}

async function defaultProbeDiscordIpc(env: NodeJS.ProcessEnv): Promise<string[]> {
    const candidates = process.platform === "win32"
        ? Array.from({ length: 10 }, (_, i) => `\\\\.\\pipe\\discord-ipc-${i}`)
        : getUnixDiscordCandidatePaths(env).filter((candidate) => {
            try {
                return fs.existsSync(candidate);
            } catch {
                return false;
            }
        });

    const results = await Promise.all(
        candidates.map(async (candidate) => {
            try {
                const active = await probeSocketActive(candidate, DISCORD_IPC_PROBE_TIMEOUT_MS);
                return active ? candidate : null;
            } catch {
                return null;
            }
        })
    );

    return results.filter((item): item is string => item !== null);
}

type DaemonStatusQueryResult =
    | { kind: "running"; snapshot: DaemonStatusSnapshot }
    | { kind: "legacy" }
    | { kind: "stopped" };

const LEGACY_DAEMON_MESSAGE =
    "Legacy pre-v1.6.0 daemon is holding the IPC pipe (no status/yield support). Stop the old node bin/daemon.js process and restart Antigravity.";

async function defaultQueryDaemonStatusDetailed(ipcPath: string): Promise<DaemonStatusQueryResult> {
    const res = await sendIpcRequest<DaemonStatusSnapshot>(
        { __query: "status" },
        STATUS_QUERY_TIMEOUT_MS,
        ipcPath
    );
    if (res?.ok && res.data) {
        return { kind: "running", snapshot: res.data };
    }
    if (res?.ok && !res.data) {
        return { kind: "legacy" };
    }
    return { kind: "stopped" };
}

function isEnoent(err: unknown): boolean {
    return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function inspectRuntimePathSafety(filePath: string): { safe: boolean; error?: string } {
    try {
        assertNoSymlinkInChainSync(filePath, { expectDir: false });
        return { safe: true };
    } catch (err) {
        if (isEnoent(err)) {
            return { safe: true };
        }
        return {
            safe: false,
            error: err instanceof Error ? err.message : String(err)
        };
    }
}

function describePidFile(pidFile: string, displayPid: string): string {
    let stats: fs.Stats;
    try {
        stats = fs.lstatSync(pidFile);
    } catch (err) {
        if (isEnoent(err)) {
            return `pidFile: ${displayPid} (absent)`;
        }
        return `pidFile: ${displayPid} (unreadable)`;
    }
    if (!stats.isFile()) {
        return `pidFile: ${displayPid} (non-regular)`;
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(pidFile, "utf8")) as { pid?: unknown };
        if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
            const alive = isPidAlive(parsed.pid);
            return `pidFile: ${displayPid} (pid=${parsed.pid}, ${alive ? "alive" : "stale"})`;
        }
    } catch {
        // Fall through to generic unreadable/malformed label.
    }
    return `pidFile: ${displayPid} (present)`;
}

function describeLogFile(logFile: string, displayLog: string): string {
    let stats: fs.Stats;
    try {
        stats = fs.lstatSync(logFile);
    } catch (err) {
        if (isEnoent(err)) {
            return `log: ${displayLog} (not created yet)`;
        }
        return `log: ${displayLog} (unreadable)`;
    }
    if (!stats.isFile()) {
        return `log: ${displayLog} (non-regular)`;
    }
    return `log: ${displayLog} (${stats.size} bytes)`;
}

async function handleStatus(params: {
    json: boolean;
    ipcPath: string;
    homedir: string;
    queryDaemonStatus: (ipcPath: string) => Promise<DaemonStatusQueryResult>;
}): Promise<CliResult> {
    const { json, ipcPath, homedir, queryDaemonStatus } = params;
    const safeIpcPath = sanitizeText(ipcPath, homedir);
    let result: DaemonStatusQueryResult;
    try {
        result = await queryDaemonStatus(ipcPath);
    } catch {
        result = { kind: "stopped" };
    }

    if (result.kind === "legacy") {
        if (json) {
            return {
                exitCode: 1,
                output: JSON.stringify(
                    {
                        running: true,
                        legacy: true,
                        ipcPath: safeIpcPath,
                        message: LEGACY_DAEMON_MESSAGE
                    },
                    null,
                    2
                )
            };
        }
        return {
            exitCode: 1,
            output: [
                "Status: RUNNING (legacy pre-v1.6.0 daemon)",
                `IPC: ${safeIpcPath}`,
                LEGACY_DAEMON_MESSAGE
            ].join("\n")
        };
    }

    if (result.kind === "stopped") {
        if (json) {
            return {
                exitCode: 1,
                output: JSON.stringify(
                    {
                        running: false,
                        ipcPath: safeIpcPath,
                        message: "Daemon is not running"
                    },
                    null,
                    2
                )
            };
        }
        return {
            exitCode: 1,
            output: [
                "Status: STOPPED",
                `IPC: ${safeIpcPath}`,
                "Daemon is not running."
            ].join("\n")
        };
    }

    const snapshot = result.snapshot;

    const mode = snapshot.sidecarMode ? "sidecar" : "hook";
    const sanitizedSnapshot = {
        running: true,
        version: sanitizeText(String(snapshot.version ?? ""), homedir),
        pid: snapshot.pid,
        mode,
        sidecarMode: Boolean(snapshot.sidecarMode),
        uptimeSeconds: snapshot.uptimeSeconds,
        discordConnected: Boolean(snapshot.discordConnected),
        reconnectAttempt: snapshot.reconnectAttempt,
        status: sanitizeText(String(snapshot.status ?? ""), homedir),
        activeWorkspaces: snapshot.activeWorkspaces,
        activeSubagents: snapshot.activeSubagents,
        ...(snapshot.activeWorkspaceName !== undefined
            ? { activeWorkspaceName: sanitizeText(snapshot.activeWorkspaceName, homedir) }
            : {}),
        effectivePrivacyProfile: sanitizeText(String(snapshot.effectivePrivacyProfile ?? ""), homedir),
        ...(snapshot.currentDetails !== undefined
            ? { currentDetails: sanitizeText(snapshot.currentDetails, homedir) }
            : {}),
        ...(snapshot.currentState !== undefined
            ? { currentState: sanitizeText(snapshot.currentState, homedir) }
            : {}),
        ipcPath: sanitizeText(String(snapshot.ipcPath || ipcPath), homedir),
        logEnabled: Boolean(snapshot.logEnabled),
        webhookConfigured: Boolean(snapshot.webhookConfigured),
        ...(typeof snapshot.connectedPipe === "string" && snapshot.connectedPipe.length > 0
            ? { connectedPipe: sanitizeText(snapshot.connectedPipe, homedir) }
            : {}),
        ...(typeof snapshot.webUiEnabled === "boolean"
            ? { webUiEnabled: snapshot.webUiEnabled }
            : {})
    };

    if (json) {
        return {
            exitCode: 0,
            output: JSON.stringify(sanitizedSnapshot, null, 2)
        };
    }

    const discordLabel = sanitizedSnapshot.discordConnected
        ? "connected"
        : sanitizedSnapshot.reconnectAttempt > 0
            ? `disconnected (reconnect attempt ${sanitizedSnapshot.reconnectAttempt})`
            : "disconnected";

    const lines = [
        "Status: RUNNING",
        `Version: ${sanitizedSnapshot.version}`,
        `PID: ${sanitizedSnapshot.pid}`,
        `Mode: ${sanitizedSnapshot.mode}`,
        `Uptime: ${formatUptime(sanitizedSnapshot.uptimeSeconds)}`,
        `Discord: ${discordLabel}`
    ];

    if (sanitizedSnapshot.connectedPipe !== undefined) {
        lines.push(`Connected Pipe: ${sanitizedSnapshot.connectedPipe}`);
    }
    lines.push(`Presence: ${sanitizedSnapshot.status}`);

    if (sanitizedSnapshot.activeWorkspaceName !== undefined) {
        lines.push(`Workspace: ${sanitizedSnapshot.activeWorkspaceName}`);
    }
    if (sanitizedSnapshot.currentDetails !== undefined) {
        lines.push(`Details: ${sanitizedSnapshot.currentDetails}`);
    }
    if (sanitizedSnapshot.currentState !== undefined) {
        lines.push(`State: ${sanitizedSnapshot.currentState}`);
    }

    lines.push(
        `Workspaces: ${sanitizedSnapshot.activeWorkspaces}`,
        `Subagents: ${sanitizedSnapshot.activeSubagents}`,
        `Privacy: ${sanitizedSnapshot.effectivePrivacyProfile}`,
        `Logging: ${sanitizedSnapshot.logEnabled ? "enabled" : "disabled"}`,
        `Webhook configured: ${sanitizedSnapshot.webhookConfigured ? "yes" : "no"}`,
        `IPC: ${sanitizedSnapshot.ipcPath}`
    );

    if (sanitizedSnapshot.webUiEnabled !== undefined) {
        lines.push(`Web UI: ${sanitizedSnapshot.webUiEnabled ? "enabled" : "disabled"}`);
    }

    return {
        exitCode: 0,
        output: lines.join("\n")
    };
}

async function handleDoctor(params: {
    json: boolean;
    env: NodeJS.ProcessEnv;
    cwd: string;
    homedir: string;
    nodeVersion: string;
    ipcPath: string;
    globalConfigPath: string;
    hostConfigPath: string;
    pidFile: string;
    logFile: string;
    probeDiscordIpc: () => Promise<string[]>;
    queryDaemonStatus: (ipcPath: string) => Promise<DaemonStatusQueryResult>;
}): Promise<CliResult> {
    const {
        json,
        env,
        cwd,
        homedir,
        nodeVersion,
        ipcPath,
        globalConfigPath,
        hostConfigPath,
        pidFile,
        logFile,
        probeDiscordIpc,
        queryDaemonStatus
    } = params;

    const checks: CliCheckResult[] = [];

    // 1. Node.js Runtime
    const major = parseNodeMajorVersion(nodeVersion);
    const displayNodeVersion = sanitizeText(nodeVersion, homedir);
    checks.push({
        id: "node",
        label: "Node.js Runtime",
        level: major !== null && major >= 20 ? "PASS" : "FAIL",
        message: major !== null && major >= 20
            ? `Node.js ${displayNodeVersion} (>= 20.0.0 required)`
            : `Node.js ${displayNodeVersion} is unsupported (>= 20.0.0 required)`
    });

    // 2. Discord IPC Endpoints
    let endpoints: string[] = [];
    try {
        endpoints = await probeDiscordIpc();
    } catch {
        endpoints = [];
    }
    const sanitizedEndpoints = endpoints.map((ep) => sanitizeText(ep, homedir));
    checks.push({
        id: "discord-ipc",
        label: "Discord IPC Endpoints",
        level: sanitizedEndpoints.length >= 1 ? "PASS" : "WARN",
        message: sanitizedEndpoints.length >= 1
            ? `Found ${sanitizedEndpoints.length} active endpoint(s): ${sanitizedEndpoints.join(", ")}`
            : "No active discord-ipc-0..9 endpoints found. Start Discord (Stable, PTB, or Canary) to enable Rich Presence."
    });

    // 3. Global Config
    const displayGlobalPath = sanitizeText(globalConfigPath, homedir);
    const globalStrict = loadConfigFileStrict(globalConfigPath);
    checks.push({
        id: "global-config",
        label: "Global Config",
        level: globalStrict.missing || globalStrict.ok ? "PASS" : "FAIL",
        message: globalStrict.missing
            ? `${displayGlobalPath} not present (using defaults)`
            : globalStrict.ok
                ? `${displayGlobalPath} is valid JSON`
                : `${displayGlobalPath} is malformed, empty, non-object, or unreadable`
    });

    // 4. Workspace Config
    const workspaceConfigPath = getWorkspaceConfigPath(cwd);
    const displayWorkspacePath = sanitizeText(workspaceConfigPath, homedir);
    const workspaceStrict = loadConfigFileStrict(workspaceConfigPath);
    checks.push({
        id: "workspace-config",
        label: "Workspace Config",
        level: workspaceStrict.missing || workspaceStrict.ok ? "PASS" : "FAIL",
        message: workspaceStrict.missing
            ? `${displayWorkspacePath} not present (optional)`
            : workspaceStrict.ok
                ? `${displayWorkspacePath} is valid JSON`
                : `${displayWorkspacePath} is malformed, empty, non-object, or unreadable`
    });

    // 5. Host Plugin Toggle
    const displayHostPath = sanitizeText(hostConfigPath, homedir);
    const hostEnabled = isPluginEnabledInHostConfig({ configPath: hostConfigPath });
    checks.push({
        id: "host-toggle",
        label: "Host Plugin Toggle",
        level: hostEnabled ? "PASS" : "WARN",
        message: hostEnabled
            ? `Plugin is enabled in ${displayHostPath} (or no explicit disable entry found)`
            : `Plugin is explicitly disabled in ${displayHostPath}`
    });

    // 6. Daemon & Runtime Files
    const displayPid = sanitizeText(pidFile, homedir);
    const displayLog = sanitizeText(logFile, homedir);
    const safeIpcPath = sanitizeText(ipcPath, homedir);
    const pidSafety = inspectRuntimePathSafety(pidFile);
    const logSafety = inspectRuntimePathSafety(logFile);

    const safetyIssues: string[] = [];
    if (!pidSafety.safe) {
        safetyIssues.push(`PID file safety check failed: ${sanitizeText(pidSafety.error ?? displayPid, homedir)}`);
    }
    if (!logSafety.safe) {
        safetyIssues.push(`Log file safety check failed: ${sanitizeText(logSafety.error ?? displayLog, homedir)}`);
    }

    const pidDesc = pidSafety.safe
        ? describePidFile(pidFile, displayPid)
        : `pidFile: ${displayPid} (unsafe)`;
    const logDesc = logSafety.safe
        ? describeLogFile(logFile, displayLog)
        : `log: ${displayLog} (unsafe)`;

    let statusResult: DaemonStatusQueryResult;
    try {
        statusResult = await queryDaemonStatus(ipcPath);
    } catch {
        statusResult = { kind: "stopped" };
    }

    let runtimeLevel: CliCheckLevel;
    let runtimeMessage: string;
    if (safetyIssues.length > 0) {
        runtimeLevel = "FAIL";
        const daemonSummary =
            statusResult.kind === "running"
                ? `daemon running (PID ${statusResult.snapshot.pid})`
                : statusResult.kind === "legacy"
                    ? `legacy pre-v1.6.0 daemon running (${safeIpcPath})`
                    : `daemon stopped (${safeIpcPath})`;
        runtimeMessage = `${safetyIssues.join("; ")}; ${daemonSummary}; ${pidDesc}; ${logDesc}`;
    } else if (statusResult.kind === "running") {
        const snapshot = statusResult.snapshot;
        runtimeLevel = "PASS";
        const mode = snapshot.sidecarMode ? "sidecar" : "hook";
        const discordState = snapshot.discordConnected ? "connected" : "disconnected";
        runtimeMessage = `Daemon running (PID ${snapshot.pid}, mode=${mode}, discord=${discordState}); ${pidDesc}; ${logDesc}`;
    } else if (statusResult.kind === "legacy") {
        runtimeLevel = "WARN";
        runtimeMessage = `${LEGACY_DAEMON_MESSAGE} (ipc=${safeIpcPath}); ${pidDesc}; ${logDesc}`;
    } else {
        runtimeLevel = "WARN";
        runtimeMessage = `Daemon is not running (ipc=${safeIpcPath}); ${pidDesc}; ${logDesc}`;
    }

    checks.push({
        id: "daemon-runtime",
        label: "Daemon & Runtime Files",
        level: runtimeLevel,
        message: sanitizeText(runtimeMessage, homedir)
    });

    const loaded = loadDaemonConfig({ env, globalConfigPath });
    const rawWebhookUrl = loaded.config.webhookUrl;
    const webhookUrlStatus =
        typeof rawWebhookUrl === "string" && rawWebhookUrl.length > 0
            ? (validateDiscordWebhookUrl(rawWebhookUrl)
                ? "configured (redacted)"
                : "configured (invalid format, redacted)")
            : "not configured";
    const effectiveConfig: Record<string, unknown> = {
        clientId: sanitizeText(loaded.config.clientId, homedir),
        privacyProfile: loaded.config.privacyProfile,
        privacyMode: loaded.config.privacyMode,
        idleTimeoutSeconds: loaded.config.idleTimeoutSeconds,
        showRepoButton: loaded.config.showRepoButton,
        showBranchUrl: loaded.config.showBranchUrl,
        techStackIcons: loaded.config.techStackIcons,
        techStackIconSlot: loaded.config.techStackIconSlot,
        notifyMinSeconds: loaded.config.notifyMinSeconds,
        logEnabled: loaded.config.logEnabled,
        watchdogTimeoutSeconds: Math.round(loaded.watchdogMs / 1000),
        subagentTtlSeconds: Math.round(loaded.subagentTtlMs / 1000),
        ...(loaded.config.customButtonLabel !== undefined
            ? { customButtonLabel: sanitizeText(loaded.config.customButtonLabel, homedir) }
            : {}),
        ...(loaded.config.customButtonUrl !== undefined
            ? { customButtonUrl: sanitizeText(loaded.config.customButtonUrl, homedir) }
            : {}),
        webhookUrl: webhookUrlStatus
    };

    const failCount = checks.filter((c) => c.level === "FAIL").length;
    const warnCount = checks.filter((c) => c.level === "WARN").length;
    const passCount = checks.filter((c) => c.level === "PASS").length;
    const ok = failCount === 0;

    if (json) {
        return {
            exitCode: ok ? 0 : 1,
            output: JSON.stringify({ ok, checks, effectiveConfig }, null, 2)
        };
    }

    const lines = ["Antigravity Discord RPC Doctor", ""];
    for (const check of checks) {
        lines.push(`[${check.level}] ${check.label}: ${check.message}`);
    }
    lines.push("", "Effective Config (global + env):");
    for (const [key, value] of Object.entries(effectiveConfig)) {
        lines.push(`  ${key}: ${String(value)}`);
    }
    lines.push("", `Summary: ${passCount} PASS, ${warnCount} WARN, ${failCount} FAIL`);

    return {
        exitCode: ok ? 0 : 1,
        output: lines.join("\n")
    };
}

async function handleTestWebhook(params: {
    json: boolean;
    env: NodeJS.ProcessEnv;
    homedir: string;
    globalConfigPath: string;
    fetchImpl?: typeof fetch;
}): Promise<CliResult> {
    const { json, env, homedir, globalConfigPath, fetchImpl } = params;
    const loaded = loadDaemonConfig({ env, globalConfigPath });
    const rawWebhookUrl = loaded.config.webhookUrl;
    const displayGlobalPath = sanitizeText(globalConfigPath, homedir);

    if (!rawWebhookUrl) {
        const message = `No global webhookUrl configured. Set webhookUrl in ${displayGlobalPath} or AGY_DISCORD_WEBHOOK_URL.`;
        return {
            exitCode: 1,
            output: json
                ? JSON.stringify({ ok: false, reason: "not_configured", message }, null, 2)
                : `Webhook test failed: ${message}`
        };
    }

    const validatedUrl = validateDiscordWebhookUrl(rawWebhookUrl);
    if (!validatedUrl) {
        const message = "Configured global webhookUrl is invalid. Expected an https://discord.com/api/webhooks/<id>/<token> URL.";
        return {
            exitCode: 1,
            output: json
                ? JSON.stringify({ ok: false, reason: "invalid_url", message }, null, 2)
                : `Webhook test failed: ${message}`
        };
    }

    let delivery: Awaited<ReturnType<typeof sendTestWebhook>>;
    try {
        delivery = await sendTestWebhook(validatedUrl, { fetchImpl });
    } catch {
        delivery = { ok: false, reason: "network_error" };
    }

    if (delivery.ok) {
        const statusPart = delivery.statusCode !== undefined ? ` (HTTP ${delivery.statusCode})` : "";
        const message = `Test webhook delivered successfully${statusPart}.`;
        return {
            exitCode: 0,
            output: json
                ? JSON.stringify(
                    {
                        ok: true,
                        ...(delivery.statusCode !== undefined ? { statusCode: delivery.statusCode } : {}),
                        message
                    },
                    null,
                    2
                )
                : message
        };
    }

    const reason = delivery.reason ?? "network_error";
    const statusSuffix = delivery.statusCode !== undefined ? `, HTTP ${delivery.statusCode}` : "";
    const message = `Test webhook delivery failed (reason: ${reason}${statusSuffix}).`;
    return {
        exitCode: 1,
        output: json
            ? JSON.stringify(
                {
                    ok: false,
                    reason,
                    ...(delivery.statusCode !== undefined ? { statusCode: delivery.statusCode } : {}),
                    message
                },
                null,
                2
            )
            : message
    };
}

/**
 * Executes the standalone diagnostics CLI (`--status`, `--doctor`, `--test-webhook`, `--help`).
 * Strictly read-only with respect to host config and redacts secrets and home directory paths.
 */
export async function runCli(argv: string[], options?: CliRuntimeOptions): Promise<CliResult> {
    const hasCustomEnv = options?.env !== undefined;
    const env = options?.env ?? process.env;
    const homedir = options?.homedir ?? os.homedir();
    const parsed = parseCliArgs(argv);

    if (parsed.error) {
        const message = sanitizeText(parsed.error, homedir);
        return {
            exitCode: 1,
            output: parsed.json
                ? JSON.stringify({ ok: false, error: message }, null, 2)
                : `Error: ${message}\n\n${USAGE_TEXT}`
        };
    }

    if (parsed.command === "help") {
        return {
            exitCode: 0,
            output: USAGE_TEXT
        };
    }

    const cwd = parsed.cwd ?? options?.cwd ?? process.cwd();
    const ipcPath = resolveIpcPath(env, hasCustomEnv);
    const globalConfigPath = options?.globalConfigPath ?? getGlobalConfigPath(homedir);
    const hostConfigPath = options?.hostConfigPath ?? getHostConfigPath(homedir);
    const pidFile = options?.pidFile ?? resolveDefaultPidFilePath({ env, homedir });
    const logFile = options?.logFile ?? resolveDefaultLogFilePath({ env, homedir });
    const injectedQuery = options?.queryDaemonStatus;
    const queryDaemonStatus: (ipcPath: string) => Promise<DaemonStatusQueryResult> = injectedQuery
        ? async (targetPath) => {
            const snapshot = await injectedQuery(targetPath);
            return snapshot ? { kind: "running", snapshot } : { kind: "stopped" };
        }
        : defaultQueryDaemonStatusDetailed;
    const probeDiscordIpc = options?.probeDiscordIpc ?? (() => defaultProbeDiscordIpc(env));
    const nodeVersion = options?.nodeVersion ?? process.version;

    switch (parsed.command) {
        case "status":
            return handleStatus({
                json: parsed.json,
                ipcPath,
                homedir,
                queryDaemonStatus
            });
        case "doctor":
            return handleDoctor({
                json: parsed.json,
                env,
                cwd,
                homedir,
                nodeVersion,
                ipcPath,
                globalConfigPath,
                hostConfigPath,
                pidFile,
                logFile,
                probeDiscordIpc,
                queryDaemonStatus
            });
        case "test-webhook":
            return handleTestWebhook({
                json: parsed.json,
                env,
                homedir,
                globalConfigPath,
                fetchImpl: options?.fetchImpl
            });
    }
}

/**
 * Returns true when `argv1` resolves (following symlinks/junctions) to the same file as `moduleUrl`.
 */
export function isDirectExecution(argv1: string | undefined, moduleUrl: string): boolean {
    if (!argv1) {
        return false;
    }
    try {
        const resolvedArgv = pathToFileURL(fs.realpathSync(argv1)).href;
        const resolvedModule = pathToFileURL(fs.realpathSync(fileURLToPath(moduleUrl))).href;
        return resolvedArgv === resolvedModule;
    } catch {
        return false;
    }
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
    runCli(process.argv.slice(2))
        .then((result) => {
            process.stdout.write(result.output + "\n");
            process.exitCode = result.exitCode;
        })
        .catch(() => {
            process.stderr.write("Unexpected CLI error.\n");
            process.exitCode = 1;
        });
}
