import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDirectExecution, runCli, type CliCheckResult } from "../src/cli.js";
import { clearHostConfigCache } from "../src/host-config.js";
import { PresenceStatus, type DaemonStatusSnapshot } from "../src/types.js";

const SECRET_WEBHOOK_TOKEN = "SUPER_SECRET_TOKEN_987654";
const VALID_WEBHOOK_URL = `https://discord.com/api/webhooks/123456/${SECRET_WEBHOOK_TOKEN}`;
const INVALID_WEBHOOK_URL = "https://evil.example/secret-token-xyz";

function makeRunningSnapshot(overrides: Partial<DaemonStatusSnapshot> = {}): DaemonStatusSnapshot {
    return {
        version: "1.6.0",
        pid: 4242,
        uptimeSeconds: 125,
        sidecarMode: true,
        discordConnected: true,
        reconnectAttempt: 0,
        status: PresenceStatus.EXECUTING_TOOL,
        activeWorkspaces: 2,
        activeSubagents: 1,
        activeWorkspaceName: "my-project",
        effectivePrivacyProfile: "balanced",
        currentDetails: "Working on my-project",
        currentState: "Editing cli.ts",
        ipcPath: "\\\\.\\pipe\\agy-discord-rpc-test",
        logEnabled: true,
        webhookConfigured: true,
        ...overrides
    };
}

describe("cli", () => {
    const tempDirs: string[] = [];

    function makeTempDir(prefix = "agy-cli-"): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function setupIsolatedFixture(prefix = "agy-cli-") {
        const root = makeTempDir(prefix);
        const homedir = path.join(root, "home-alice-private");
        const cwd = path.join(root, "workspace-demo");
        const globalConfigPath = path.join(homedir, ".gemini", "antigravity-discord-rpc.json");
        const hostConfigPath = path.join(homedir, ".gemini", "config", "config.json");
        const workspaceConfigPath = path.join(cwd, ".agents", "discord-rpc.json");
        const dataDir = path.join(homedir, ".gemini", "antigravity-discord-rpc");
        const pidFile = path.join(dataDir, "daemon.pid");
        const logFile = path.join(dataDir, "daemon.log");

        fs.mkdirSync(path.dirname(globalConfigPath), { recursive: true });
        fs.mkdirSync(path.dirname(hostConfigPath), { recursive: true });
        fs.mkdirSync(cwd, { recursive: true });
        fs.mkdirSync(dataDir, { recursive: true });

        return {
            root,
            homedir,
            cwd,
            globalConfigPath,
            hostConfigPath,
            workspaceConfigPath,
            dataDir,
            pidFile,
            logFile,
            env: {} as NodeJS.ProcessEnv
        };
    }

    function writeJson(filePath: string, data: unknown): void {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
    }

    afterEach(() => {
        clearHostConfigCache();
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    describe("usage & argument parsing", () => {
        for (const args of [[], ["--help"], ["-h"]]) {
            it(`returns exitCode 0 and usage text for ${JSON.stringify(args)}`, async () => {
                const res = await runCli(args, { env: {} });
                assert.equal(res.exitCode, 0);
                assert.match(res.output, /--status/);
                assert.match(res.output, /--doctor/);
                assert.match(res.output, /--test-webhook/);
            });
        }

        it("rejects mutually exclusive primary flags with exitCode 1", async () => {
            const res = await runCli(["--status", "--doctor"], { env: {} });
            assert.equal(res.exitCode, 1);
            assert.match(res.output, /mutually exclusive|only one/i);

            const res2 = await runCli(["--doctor", "--test-webhook", "--json"], { env: {} });
            assert.equal(res2.exitCode, 1);
            const parsed = JSON.parse(res2.output) as { ok: boolean; error: string };
            assert.equal(parsed.ok, false);
        });

        it("rejects unknown flags and missing --cwd values with exitCode 1", async () => {
            const unknown = await runCli(["--unknown-flag"], { env: {} });
            assert.equal(unknown.exitCode, 1);

            const missingCwd = await runCli(["--doctor", "--cwd"], { env: {} });
            assert.equal(missingCwd.exitCode, 1);

            const emptyCwd = await runCli(["--doctor", "--cwd="], { env: {} });
            assert.equal(emptyCwd.exitCode, 1);
        });
    });

    describe("--status", () => {
        it("reports running snapshot details in text and --json modes", async () => {
            const fx = setupIsolatedFixture();
            const snapshot = makeRunningSnapshot({
                ipcPath: path.join(fx.homedir, "ipc.sock")
            });

            const textRes = await runCli(["--status"], {
                env: fx.env,
                homedir: fx.homedir,
                queryDaemonStatus: async () => snapshot
            });
            assert.equal(textRes.exitCode, 0);
            assert.match(textRes.output, /4242/);
            assert.match(textRes.output, /sidecar/i);
            assert.match(textRes.output, /125s|2m 5s/);
            assert.match(textRes.output, /connected/i);
            assert.match(textRes.output, /EXECUTING_TOOL/);
            assert.match(textRes.output, /2/);
            assert.match(textRes.output, /1/);
            assert.match(textRes.output, /balanced/);
            assert.match(textRes.output, /yes|true/i);
            assert.ok(!textRes.output.includes(fx.homedir), "raw homedir must be redacted");
            assert.ok(textRes.output.includes("<USER_HOME>"));

            const jsonRes = await runCli(["--status", "--json"], {
                env: fx.env,
                homedir: fx.homedir,
                queryDaemonStatus: async () => snapshot
            });
            assert.equal(jsonRes.exitCode, 0);
            const parsed = JSON.parse(jsonRes.output) as Record<string, unknown>;
            assert.equal(parsed.running, true);
            assert.equal(parsed.pid, 4242);
            assert.equal(parsed.mode, "sidecar");
            assert.equal(parsed.sidecarMode, true);
            assert.equal(parsed.uptimeSeconds, 125);
            assert.equal(parsed.discordConnected, true);
            assert.equal(parsed.status, PresenceStatus.EXECUTING_TOOL);
            assert.equal(parsed.activeWorkspaces, 2);
            assert.equal(parsed.activeSubagents, 1);
            assert.equal(parsed.effectivePrivacyProfile, "balanced");
            assert.equal(parsed.webhookConfigured, true);
            assert.equal("connectedPipe" in parsed, false);
            assert.equal("webUiEnabled" in parsed, false);
            assert.ok(!jsonRes.output.includes(fx.homedir), "raw homedir must be redacted in JSON");
            assert.ok(jsonRes.output.includes("<USER_HOME>"));
        });

        it("includes sanitized connectedPipe and webUiEnabled in --status text and JSON when present", async () => {
            const fx = setupIsolatedFixture();
            const snapshot = makeRunningSnapshot({
                connectedPipe: path.join(fx.homedir, "discord-ipc-2"),
                webUiEnabled: true
            });

            const textRes = await runCli(["--status"], {
                env: fx.env,
                homedir: fx.homedir,
                queryDaemonStatus: async () => snapshot
            });
            assert.equal(textRes.exitCode, 0);
            assert.match(textRes.output, /Connected Pipe:.*discord-ipc-2/);
            assert.match(textRes.output, /Web UI: enabled/);
            assert.ok(!textRes.output.includes(fx.homedir), "raw homedir must be redacted in connectedPipe");
            assert.ok(textRes.output.includes("<USER_HOME>"));

            const jsonRes = await runCli(["--status", "--json"], {
                env: fx.env,
                homedir: fx.homedir,
                queryDaemonStatus: async () => snapshot
            });
            assert.equal(jsonRes.exitCode, 0);
            const parsed = JSON.parse(jsonRes.output) as Record<string, unknown>;
            assert.ok(String(parsed.connectedPipe).includes("discord-ipc-2"));
            assert.ok(String(parsed.connectedPipe).includes("<USER_HOME>"));
            assert.equal(parsed.webUiEnabled, true);
            assert.ok(!jsonRes.output.includes(fx.homedir));

            const disabledUiRes = await runCli(["--status"], {
                env: fx.env,
                homedir: fx.homedir,
                queryDaemonStatus: async () => makeRunningSnapshot({ webUiEnabled: false })
            });
            assert.equal(disabledUiRes.exitCode, 0);
            assert.match(disabledUiRes.output, /Web UI: disabled/);
            assert.ok(!disabledUiRes.output.includes("Connected Pipe:"));
        });

        it("reports stopped status with exitCode 1 when daemon query returns null", async () => {
            const fx = setupIsolatedFixture();

            const textRes = await runCli(["--status"], {
                env: fx.env,
                homedir: fx.homedir,
                queryDaemonStatus: async () => null
            });
            assert.equal(textRes.exitCode, 1);
            assert.match(textRes.output, /stopped|not running/i);

            const jsonRes = await runCli(["--status", "--json"], {
                env: fx.env,
                homedir: fx.homedir,
                queryDaemonStatus: async () => null
            });
            assert.equal(jsonRes.exitCode, 1);
            const parsed = JSON.parse(jsonRes.output) as Record<string, unknown>;
            assert.equal(parsed.running, false);
        });
    });

    describe("--doctor", () => {
        it("returns exitCode 0 with all 6 checks PASS when environment is healthy", async () => {
            const fx = setupIsolatedFixture();
            writeJson(fx.globalConfigPath, {
                privacyProfile: "balanced",
                webhookUrl: VALID_WEBHOOK_URL
            });
            writeJson(fx.workspaceConfigPath, {
                privacyProfile: "showcase"
            });
            writeJson(fx.hostConfigPath, {
                plugins: {
                    "antigravity-discord-presence": { enabled: true }
                }
            });
            writeJson(fx.pidFile, {
                pid: process.pid,
                token: "test-token",
                startedAt: Date.now()
            });
            fs.writeFileSync(fx.logFile, "sample log entry\n", "utf8");

            const jsonRes = await runCli(["--doctor", "--json", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v22.11.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: fx.pidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"],
                queryDaemonStatus: async () => makeRunningSnapshot()
            });

            assert.equal(jsonRes.exitCode, 0);
            const parsed = JSON.parse(jsonRes.output) as {
                ok: boolean;
                checks: CliCheckResult[];
                effectiveConfig: Record<string, unknown>;
            };
            assert.equal(parsed.ok, true);
            assert.equal(parsed.checks.length, 6);
            assert.deepEqual(
                parsed.checks.map((c) => c.id),
                ["node", "discord-ipc", "global-config", "workspace-config", "host-toggle", "daemon-runtime"]
            );
            for (const check of parsed.checks) {
                assert.equal(check.level, "PASS", `Expected ${check.id} to PASS, got ${check.level}: ${check.message}`);
            }

            // Redaction assertions (JSON)
            assert.equal(parsed.effectiveConfig.webhookUrl, "configured (redacted)");
            assert.ok(!jsonRes.output.includes(VALID_WEBHOOK_URL));
            assert.ok(!jsonRes.output.includes(SECRET_WEBHOOK_TOKEN));
            assert.ok(!jsonRes.output.includes(fx.homedir));
            assert.ok(jsonRes.output.includes("<USER_HOME>"));
            // Log size in bytes reported
            const runtimeCheck = parsed.checks.find((c) => c.id === "daemon-runtime")!;
            assert.match(runtimeCheck.message, /17 bytes/);

            // Text mode redaction and checks
            const textRes = await runCli(["--doctor", `--cwd=${fx.cwd}`], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v22.11.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: fx.pidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"],
                queryDaemonStatus: async () => makeRunningSnapshot()
            });
            assert.equal(textRes.exitCode, 0);
            assert.ok(textRes.output.includes("configured (redacted)"));
            assert.ok(textRes.output.includes("<USER_HOME>"));
            assert.ok(!textRes.output.includes(VALID_WEBHOOK_URL));
            assert.ok(!textRes.output.includes(SECRET_WEBHOOK_TOKEN));
            assert.ok(!textRes.output.includes(fx.homedir));
        });

        it("fails global-config check when global config is malformed JSON", async () => {
            const fx = setupIsolatedFixture();
            fs.writeFileSync(fx.globalConfigPath, "{ invalid json", "utf8");

            const res = await runCli(["--doctor", "--json", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v20.0.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: fx.pidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"],
                queryDaemonStatus: async () => makeRunningSnapshot()
            });

            assert.equal(res.exitCode, 1);
            const parsed = JSON.parse(res.output) as { ok: boolean; checks: CliCheckResult[] };
            assert.equal(parsed.ok, false);
            assert.equal(parsed.checks.find((c) => c.id === "global-config")?.level, "FAIL");
        });

        it("fails workspace-config check when workspace config is malformed JSON", async () => {
            const fx = setupIsolatedFixture();
            fs.mkdirSync(path.dirname(fx.workspaceConfigPath), { recursive: true });
            fs.writeFileSync(fx.workspaceConfigPath, "[]", "utf8");

            const res = await runCli(["--doctor", "--json", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v20.0.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: fx.pidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"],
                queryDaemonStatus: async () => makeRunningSnapshot()
            });

            assert.equal(res.exitCode, 1);
            const parsed = JSON.parse(res.output) as { ok: boolean; checks: CliCheckResult[] };
            assert.equal(parsed.ok, false);
            assert.equal(parsed.checks.find((c) => c.id === "workspace-config")?.level, "FAIL");
        });

        it("fails node check when Node version is below 20.0.0", async () => {
            const fx = setupIsolatedFixture();

            const res = await runCli(["--doctor", "--json", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v18.19.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: fx.pidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"],
                queryDaemonStatus: async () => makeRunningSnapshot()
            });

            assert.equal(res.exitCode, 1);
            const parsed = JSON.parse(res.output) as { ok: boolean; checks: CliCheckResult[] };
            assert.equal(parsed.ok, false);
            assert.equal(parsed.checks.find((c) => c.id === "node")?.level, "FAIL");
        });

        it("returns WARN (exitCode 0) when 0 Discord IPC pipes, host disabled, and daemon stopped", async () => {
            const fx = setupIsolatedFixture();
            writeJson(fx.hostConfigPath, {
                plugins: {
                    "antigravity-discord-presence": { enabled: false }
                }
            });

            const res = await runCli(["--doctor", "--json", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v20.11.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: fx.pidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => [],
                queryDaemonStatus: async () => null
            });

            assert.equal(res.exitCode, 0);
            const parsed = JSON.parse(res.output) as {
                ok: boolean;
                checks: CliCheckResult[];
                effectiveConfig: Record<string, unknown>;
            };
            assert.equal(parsed.ok, true);
            assert.equal(parsed.checks.find((c) => c.id === "node")?.level, "PASS");
            assert.equal(parsed.checks.find((c) => c.id === "discord-ipc")?.level, "WARN");
            assert.equal(parsed.checks.find((c) => c.id === "global-config")?.level, "PASS");
            assert.equal(parsed.checks.find((c) => c.id === "workspace-config")?.level, "PASS");
            assert.equal(parsed.checks.find((c) => c.id === "host-toggle")?.level, "WARN");
            assert.equal(parsed.checks.find((c) => c.id === "daemon-runtime")?.level, "WARN");
            assert.equal(parsed.effectiveConfig.webhookUrl, "not configured");
        });

        it("fails daemon-runtime check when pidFile traverses a symlink/junction", async () => {
            const fx = setupIsolatedFixture();
            const realDir = path.join(fx.root, "real-dir");
            const linkDir = path.join(fx.root, "link-dir");
            fs.mkdirSync(realDir, { recursive: true });
            const realPid = path.join(realDir, "daemon.pid");
            fs.writeFileSync(realPid, JSON.stringify({ pid: process.pid }), "utf8");
            fs.symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
            const linkedPidFile = path.join(linkDir, "daemon.pid");

            const res = await runCli(["--doctor", "--json", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v20.11.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: linkedPidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"],
                queryDaemonStatus: async () => makeRunningSnapshot()
            });

            assert.equal(res.exitCode, 1);
            const parsed = JSON.parse(res.output) as { ok: boolean; checks: CliCheckResult[] };
            assert.equal(parsed.ok, false);
            assert.equal(parsed.checks.find((c) => c.id === "daemon-runtime")?.level, "FAIL");
            assert.match(parsed.checks.find((c) => c.id === "daemon-runtime")?.message ?? "", /symlink|symbolic link/i);
        });

        it("fails daemon-runtime check when logFile is a hardlink", async () => {
            const fx = setupIsolatedFixture();
            const otherFile = path.join(fx.root, "other.log");
            fs.writeFileSync(otherFile, "log data\n", "utf8");
            fs.linkSync(otherFile, fx.logFile);

            const res = await runCli(["--doctor", "--json", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v20.11.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: fx.pidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"],
                queryDaemonStatus: async () => makeRunningSnapshot()
            });

            assert.equal(res.exitCode, 1);
            const parsed = JSON.parse(res.output) as { ok: boolean; checks: CliCheckResult[] };
            assert.equal(parsed.ok, false);
            assert.equal(parsed.checks.find((c) => c.id === "daemon-runtime")?.level, "FAIL");
            assert.match(parsed.checks.find((c) => c.id === "daemon-runtime")?.message ?? "", /hardlink/i);
        });

        it("labels invalid-format webhookUrl without echoing raw URL", async () => {
            const fx = setupIsolatedFixture();
            writeJson(fx.globalConfigPath, { webhookUrl: INVALID_WEBHOOK_URL });

            const jsonRes = await runCli(["--doctor", "--json", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v22.11.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: fx.pidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"],
                queryDaemonStatus: async () => makeRunningSnapshot()
            });

            assert.equal(jsonRes.exitCode, 0);
            const parsed = JSON.parse(jsonRes.output) as {
                ok: boolean;
                effectiveConfig: Record<string, unknown>;
            };
            assert.equal(parsed.ok, true);
            assert.equal(parsed.effectiveConfig.webhookUrl, "configured (invalid format, redacted)");
            assert.ok(!jsonRes.output.includes(INVALID_WEBHOOK_URL));
            assert.ok(!jsonRes.output.includes("secret-token-xyz"));
            assert.ok(!jsonRes.output.includes("evil.example"));

            const textRes = await runCli(["--doctor", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                nodeVersion: "v22.11.0",
                globalConfigPath: fx.globalConfigPath,
                hostConfigPath: fx.hostConfigPath,
                pidFile: fx.pidFile,
                logFile: fx.logFile,
                probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"],
                queryDaemonStatus: async () => makeRunningSnapshot()
            });

            assert.equal(textRes.exitCode, 0);
            assert.ok(textRes.output.includes("configured (invalid format, redacted)"));
            assert.ok(!textRes.output.includes(INVALID_WEBHOOK_URL));
            assert.ok(!textRes.output.includes("secret-token-xyz"));
            assert.ok(!textRes.output.includes("evil.example"));
        });
    });

    describe("--test-webhook", () => {
        it("returns exitCode 1 when no global webhookUrl is configured", async () => {
            const fx = setupIsolatedFixture();
            let fetchCalled = false;
            const fetchImpl: typeof fetch = async () => {
                fetchCalled = true;
                return new Response(null, { status: 204 });
            };

            const textRes = await runCli(["--test-webhook"], {
                env: fx.env,
                homedir: fx.homedir,
                cwd: fx.cwd,
                globalConfigPath: fx.globalConfigPath,
                fetchImpl
            });
            assert.equal(textRes.exitCode, 1);
            assert.equal(fetchCalled, false);
            assert.ok(!textRes.output.includes(fx.homedir));

            const jsonRes = await runCli(["--test-webhook", "--json"], {
                env: fx.env,
                homedir: fx.homedir,
                cwd: fx.cwd,
                globalConfigPath: fx.globalConfigPath,
                fetchImpl
            });
            assert.equal(jsonRes.exitCode, 1);
            const parsed = JSON.parse(jsonRes.output) as { ok: boolean; reason: string };
            assert.equal(parsed.ok, false);
            assert.equal(fetchCalled, false);
        });

        it("returns exitCode 1 without echoing an invalid webhook URL token", async () => {
            const fx = setupIsolatedFixture();
            writeJson(fx.globalConfigPath, { webhookUrl: INVALID_WEBHOOK_URL });
            let fetchCalled = false;
            const fetchImpl: typeof fetch = async () => {
                fetchCalled = true;
                return new Response(null, { status: 204 });
            };

            const textRes = await runCli(["--test-webhook"], {
                env: fx.env,
                homedir: fx.homedir,
                cwd: fx.cwd,
                globalConfigPath: fx.globalConfigPath,
                fetchImpl
            });
            assert.equal(textRes.exitCode, 1);
            assert.equal(fetchCalled, false);
            assert.ok(!textRes.output.includes("secret-token-xyz"));
            assert.ok(!textRes.output.includes("evil.example"));

            const jsonRes = await runCli(["--test-webhook", "--json"], {
                env: fx.env,
                homedir: fx.homedir,
                cwd: fx.cwd,
                globalConfigPath: fx.globalConfigPath,
                fetchImpl
            });
            assert.equal(jsonRes.exitCode, 1);
            assert.equal(fetchCalled, false);
            assert.ok(!jsonRes.output.includes("secret-token-xyz"));
            const parsed = JSON.parse(jsonRes.output) as { ok: boolean; reason: string };
            assert.equal(parsed.ok, false);
            assert.equal(parsed.reason, "invalid_url");
        });

        it("strictly ignores workspace-only webhookUrl in <cwd>/.agents/discord-rpc.json", async () => {
            const fx = setupIsolatedFixture();
            writeJson(fx.workspaceConfigPath, { webhookUrl: VALID_WEBHOOK_URL });
            let fetchCalled = false;
            const fetchImpl: typeof fetch = async () => {
                fetchCalled = true;
                return new Response(null, { status: 204 });
            };

            const res = await runCli(["--test-webhook", "--cwd", fx.cwd], {
                env: fx.env,
                homedir: fx.homedir,
                globalConfigPath: fx.globalConfigPath,
                fetchImpl
            });

            assert.equal(res.exitCode, 1);
            assert.equal(fetchCalled, false);
            assert.ok(!res.output.includes(SECRET_WEBHOOK_TOKEN));
        });

        it("succeeds (exitCode 0) on HTTP 204 for valid global webhook without leaking token", async () => {
            const fx = setupIsolatedFixture();
            writeJson(fx.globalConfigPath, { webhookUrl: VALID_WEBHOOK_URL });
            let calledUrl: string | undefined;
            const fetchImpl: typeof fetch = async (input) => {
                calledUrl = String(input);
                return new Response(null, { status: 204 });
            };

            const textRes = await runCli(["--test-webhook"], {
                env: fx.env,
                homedir: fx.homedir,
                cwd: fx.cwd,
                globalConfigPath: fx.globalConfigPath,
                fetchImpl
            });
            assert.equal(textRes.exitCode, 0);
            assert.equal(calledUrl, VALID_WEBHOOK_URL);
            assert.ok(!textRes.output.includes(SECRET_WEBHOOK_TOKEN));
            assert.match(textRes.output, /204/);

            const jsonRes = await runCli(["--test-webhook", "--json"], {
                env: fx.env,
                homedir: fx.homedir,
                cwd: fx.cwd,
                globalConfigPath: fx.globalConfigPath,
                fetchImpl
            });
            assert.equal(jsonRes.exitCode, 0);
            assert.ok(!jsonRes.output.includes(SECRET_WEBHOOK_TOKEN));
            const parsed = JSON.parse(jsonRes.output) as { ok: boolean; statusCode: number };
            assert.equal(parsed.ok, true);
            assert.equal(parsed.statusCode, 204);
        });

        it("returns exitCode 1 with zero token echo on HTTP 404 or thrown network error", async () => {
            const fx = setupIsolatedFixture();
            writeJson(fx.globalConfigPath, { webhookUrl: VALID_WEBHOOK_URL });

            const notFoundRes = await runCli(["--test-webhook", "--json"], {
                env: fx.env,
                homedir: fx.homedir,
                cwd: fx.cwd,
                globalConfigPath: fx.globalConfigPath,
                fetchImpl: async () => new Response("not found", { status: 404 })
            });
            assert.equal(notFoundRes.exitCode, 1);
            assert.ok(!notFoundRes.output.includes(SECRET_WEBHOOK_TOKEN));
            const notFoundJson = JSON.parse(notFoundRes.output) as {
                ok: boolean;
                statusCode: number;
                reason: string;
            };
            assert.equal(notFoundJson.ok, false);
            assert.equal(notFoundJson.statusCode, 404);
            assert.equal(notFoundJson.reason, "http_4xx");

            const networkErrRes = await runCli(["--test-webhook"], {
                env: fx.env,
                homedir: fx.homedir,
                cwd: fx.cwd,
                globalConfigPath: fx.globalConfigPath,
                fetchImpl: async () => {
                    throw new Error(`connect ECONNREFUSED ${VALID_WEBHOOK_URL}`);
                }
            });
            assert.equal(networkErrRes.exitCode, 1);
            assert.ok(!networkErrRes.output.includes(SECRET_WEBHOOK_TOKEN));
            assert.match(networkErrRes.output, /network_error/);
        });
    });

    describe("legacy pre-v1.6.0 daemon detection", () => {
        it("reports RUNNING (legacy pre-v1.6.0 daemon) in --status and WARN in --doctor when pipe replies {ok:true} without data", async () => {
            const fx = setupIsolatedFixture();
            const pipePath = process.platform === "win32"
                ? `\\\\.\\pipe\\agy-cli-legacy-${process.pid}-${Date.now()}`
                : path.join(fx.root, "legacy.sock");

            const sockets = new Set<net.Socket>();
            const legacyServer = net.createServer((socket) => {
                sockets.add(socket);
                let buffer = "";
                socket.on("data", (chunk) => {
                    buffer += chunk.toString("utf8");
                    const lines = buffer.split("\n");
                    buffer = lines.pop() ?? "";
                    for (const line of lines) {
                        if (!line.trim()) continue;
                        socket.write(JSON.stringify({ ok: true }) + "\n");
                    }
                });
                socket.on("error", () => sockets.delete(socket));
                socket.on("close", () => sockets.delete(socket));
            });

            try {
                await new Promise<void>((resolve, reject) => {
                    legacyServer.once("error", reject);
                    legacyServer.listen(pipePath, () => resolve());
                });

                const env = { ...fx.env, AGY_IPC_PATH: pipePath };

                const statusText = await runCli(["--status"], {
                    env,
                    homedir: fx.homedir,
                    cwd: fx.cwd,
                    globalConfigPath: fx.globalConfigPath,
                    hostConfigPath: fx.hostConfigPath,
                    pidFile: fx.pidFile,
                    logFile: fx.logFile
                });
                assert.equal(statusText.exitCode, 1);
                assert.match(statusText.output, /Status: RUNNING \(legacy pre-v1\.6\.0 daemon\)/);
                assert.match(statusText.output, /node bin\/daemon\.js/i);
                assert.match(statusText.output, /restart Antigravity/i);
                assert.ok(!statusText.output.includes("Status: STOPPED"));

                const statusJson = await runCli(["--status", "--json"], {
                    env,
                    homedir: fx.homedir,
                    cwd: fx.cwd,
                    globalConfigPath: fx.globalConfigPath,
                    hostConfigPath: fx.hostConfigPath,
                    pidFile: fx.pidFile,
                    logFile: fx.logFile
                });
                assert.equal(statusJson.exitCode, 1);
                const parsedStatus = JSON.parse(statusJson.output) as {
                    running: boolean;
                    legacy: boolean;
                    ipcPath: string;
                    message: string;
                };
                assert.equal(parsedStatus.running, true);
                assert.equal(parsedStatus.legacy, true);
                assert.equal(parsedStatus.ipcPath, pipePath);
                assert.match(parsedStatus.message, /pre-v1\.6\.0/i);

                const doctorRes = await runCli(["--doctor", "--json"], {
                    env,
                    homedir: fx.homedir,
                    cwd: fx.cwd,
                    globalConfigPath: fx.globalConfigPath,
                    hostConfigPath: fx.hostConfigPath,
                    pidFile: fx.pidFile,
                    logFile: fx.logFile,
                    nodeVersion: "v24.1.0",
                    probeDiscordIpc: async () => ["\\\\.\\pipe\\discord-ipc-0"]
                });
                assert.equal(doctorRes.exitCode, 0);
                const parsedDoctor = JSON.parse(doctorRes.output) as { checks: CliCheckResult[] };
                const runtimeCheck = parsedDoctor.checks.find((c) => c.id === "daemon-runtime");
                assert.ok(runtimeCheck);
                assert.equal(runtimeCheck.level, "WARN");
                assert.match(runtimeCheck.message, /Legacy pre-v1\.6\.0 daemon/i);
                assert.ok(!runtimeCheck.message.includes("Daemon is not running"));
            } finally {
                for (const sock of sockets) {
                    sock.destroy();
                }
                await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
            }
        });
    });

    describe("isDirectExecution", () => {
        it("returns false for missing, empty, nonexistent, or different paths", () => {
            const fx = setupIsolatedFixture();
            const targetFile = path.join(fx.root, "cli.js");
            const otherFile = path.join(fx.root, "other.js");
            fs.writeFileSync(targetFile, "", "utf8");
            fs.writeFileSync(otherFile, "", "utf8");
            const moduleUrl = pathToFileURL(targetFile).href;

            assert.equal(isDirectExecution(undefined, moduleUrl), false);
            assert.equal(isDirectExecution("", moduleUrl), false);
            assert.equal(isDirectExecution(path.join(fx.root, "does-not-exist.js"), moduleUrl), false);
            assert.equal(isDirectExecution(otherFile, moduleUrl), false);
            assert.equal(isDirectExecution(targetFile, "not-a-file-url"), false);
        });

        it("returns true for direct path and symlink/junction alias (package.json#bin style)", () => {
            const fx = setupIsolatedFixture();
            const realDir = path.join(fx.root, "real-bin");
            const linkDir = path.join(fx.root, "link-bin");
            fs.mkdirSync(realDir, { recursive: true });
            const realCli = path.join(realDir, "cli.js");
            fs.writeFileSync(realCli, "", "utf8");
            const moduleUrl = pathToFileURL(realCli).href;

            assert.equal(isDirectExecution(realCli, moduleUrl), true);

            // Directory junction (works unprivileged on Windows and POSIX)
            fs.symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
            assert.equal(isDirectExecution(path.join(linkDir, "cli.js"), moduleUrl), true);

            // Renamed file symlink (e.g. node_modules/.bin/antigravity-discord-rpc -> bin/cli.js)
            const binAlias = path.join(fx.root, "antigravity-discord-rpc");
            let fileSymlinkCreated = false;
            try {
                fs.symlinkSync(realCli, binAlias, "file");
                fileSymlinkCreated = true;
            } catch (err) {
                const code = (err as NodeJS.ErrnoException | null)?.code;
                if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) {
                    throw err;
                }
            }
            if (fileSymlinkCreated) {
                assert.equal(isDirectExecution(binAlias, moduleUrl), true);
            }
        });
    });
});
