import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CircuitBreaker } from "./circuit-breaker.js";
import {
    CONFIG_SCHEMA,
    GlobalConfigWatcher,
    WORKSPACE_OVERRIDE_KEYS,
    getGlobalConfigPath,
    loadDaemonConfig,
    parseConfigOverridesFromEnv,
    toPluginOverrides,
    writeGlobalConfigAtomic,
    writeWorkspaceConfigAtomic,
    type ConfigOverrides
} from "./config.js";
import type { ConfigKey } from "./config-schema.js";
import { NativeDiscordIpcClient, type DiscordRpcClientLike } from "./discord-ipc.js";
import { isPluginEnabledInHostConfig } from "./host-config.js";
import { IpcServer, probeSocketActive, sendIpcMessage, sendIpcRequest } from "./ipc.js";
import { DaemonLogger, resolveDefaultLogFilePath } from "./logger.js";
import {
    PidLockManager,
    registerDaemonShutdownSignals,
    resolveDefaultPidFilePath
} from "./pid-lock.js";
import { validateRpcButtonUrl } from "./sanitizer.js";
import { PresenceStateMachine } from "./state.js";
import {
    DEFAULT_CONFIG,
    PresenceStatus,
    decodeInitialPayload,
    type CompletedTurnSummary,
    type ConfigSaveRequest,
    type ControlCenterStateSnapshot,
    type DaemonStatusSnapshot,
    type HookPayload,
    type IpcCommandPayload,
    type PresenceActivity,
    type PluginConfig,
    type WebhookStatusSummary
} from "./types.js";
import {
    sendTaskCompletedWebhookDetailed,
    sendTestWebhook,
    validateDiscordWebhookUrl,
    type WebhookDeliveryResult
} from "./webhook.js";
import { WebUiServer } from "./web-ui-server.js";

const MAX_WEBHOOK_BREAKERS = 16;
const DEFAULT_FALLBACK_VERSION = "2.0.0";
const MAX_VERSION_WALK_DEPTH = 5;
const WORKSPACE_OVERRIDE_KEY_SET = new Set<string>(WORKSPACE_OVERRIDE_KEYS);
const OPTIONAL_STRING_CONFIG_KEYS = new Set<string>([
    "webhookUrl",
    "customButtonLabel",
    "customButtonUrl"
]);
const TAKEOVER_STATUS_TIMEOUT_MS = 250;
const TAKEOVER_COMMAND_TIMEOUT_MS = 300;
const TAKEOVER_POLL_INTERVAL_MS = 100;
const TAKEOVER_POLL_TIMEOUT_MS = 1500;

/**
 * Parses `ANTIGRAVITY_SIDECAR_WEB_PORT` strictly as a decimal integer in `1..65535`.
 * Returns `undefined` if unset, empty, malformed, or out of range.
 */
export function resolveSidecarWebPort(env: NodeJS.ProcessEnv): number | undefined {
    const raw = env.ANTIGRAVITY_SIDECAR_WEB_PORT?.trim();
    if (!raw || !/^\d+$/.test(raw)) {
        return undefined;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        return undefined;
    }
    return parsed;
}

/**
 * Thrown by `RpcDaemon.start()` when another live daemon already owns the PID lock or IPC socket.
 */
export class DaemonAlreadyRunningError extends Error {
    public readonly existingPid?: number;

    constructor(existingPid?: number, message?: string) {
        super(
            message ??
                (existingPid !== undefined
                    ? `RPC daemon is already running (PID ${existingPid})`
                    : "RPC daemon is already running")
        );
        this.name = "DaemonAlreadyRunningError";
        this.existingPid = existingPid;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/**
 * Thrown by `RpcDaemon.start()` when host Antigravity config explicitly disables the plugin.
 */
export class PluginDisabledError extends Error {
    constructor(message: string = "Plugin is disabled in host config") {
        super(message);
        this.name = "PluginDisabledError";
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/**
 * Walks up from `startDir` (or `import.meta.url`) looking for the nearest `package.json#version`,
 * falling back to `"1.6.0"` if none is found within 5 parent directories.
 */
export function resolvePackageVersion(startDir?: string): string {
    let currentDir: string;
    if (startDir === undefined) {
        currentDir = path.dirname(fileURLToPath(import.meta.url));
    } else if (startDir.startsWith("file://")) {
        try {
            currentDir = path.dirname(fileURLToPath(startDir));
        } catch {
            return DEFAULT_FALLBACK_VERSION;
        }
    } else {
        currentDir = path.resolve(startDir);
    }

    for (let depth = 0; depth <= MAX_VERSION_WALK_DEPTH; depth++) {
        const candidate = path.join(currentDir, "package.json");
        try {
            const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as unknown;
            if (
                parsed &&
                typeof parsed === "object" &&
                typeof (parsed as { version?: unknown }).version === "string"
            ) {
                const version = (parsed as { version: string }).version.trim();
                if (version.length > 0) {
                    return version;
                }
            }
        } catch {
            // Keep walking upward until the root or depth limit is reached
        }
        const parentDir = path.dirname(currentDir);
        if (parentDir === currentDir) {
            break;
        }
        currentDir = parentDir;
    }

    return DEFAULT_FALLBACK_VERSION;
}

export interface DaemonOptions {
    ipcPath?: string;
    throttleMs?: number;
    rpcClient?: DiscordRpcClientLike;
    clientFactory?: () => DiscordRpcClientLike;
    reconnectBaseMs?: number;
    reconnectMaxMs?: number;
    watchdogMs?: number;
    activeWatchdogMs?: number;
    subagentTtlMs?: number;
    env?: NodeJS.ProcessEnv;
    globalConfig?: Partial<PluginConfig>;
    enableWorkspaceConfig?: boolean;
    onWatchdogExit?: () => void;
    webhookFetch?: typeof fetch;
    webhookTimeoutMs?: number;
    pidFile?: string;
    logFile?: string;
    logger?: DaemonLogger;
    globalConfigPath?: string;
    enableGlobalConfigWatch?: boolean;
    sidecarMode?: boolean;
    webUiPort?: number;
    enableWebUi?: boolean;
    enableHostConfigCheck?: boolean;
    hostConfigPath?: string;
    hostConfigPollMs?: number;
    pluginDirName?: string;
    onHostDisabledExit?: () => void;
    onYieldExit?: () => void;
    version?: string;
}

/**
 * Background daemon that orchestrates:
 * 1. The local IPC server listening for Antigravity hook events.
 * 2. The native Discord IPC client (NativeDiscordIpcClient) connection with auto-reconnection.
 * 3. The PresenceStateMachine for subagent arbitration and status mapping.
 * 4. Presence update rate limiting (2000ms throttle per Discord guidelines).
 * 5. Inactivity idle countdown timer (default 5 minutes).
 * 6. 2-tier inactivity watchdog auto-shutdown.
 */
export class RpcDaemon {
    public readonly config: PluginConfig;
    public readonly stateMachine: PresenceStateMachine;
    public readonly ipcServer: IpcServer;
    private readonly throttleMs: number;
    private readonly reconnectBaseMs: number;
    private readonly reconnectMaxMs: number;
    private readonly watchdogMs: number;
    private readonly activeWatchdogMs: number;
    private readonly onWatchdogExit?: () => void;
    private readonly clientFactory?: () => DiscordRpcClientLike;
    private readonly hasCustomClient: boolean;
    private readonly webhookFetch?: typeof fetch;
    private readonly webhookTimeoutMs?: number;
    private readonly logger: DaemonLogger;
    private readonly hasConfiguredLogger: boolean;
    private readonly pidLock: PidLockManager | null;
    private readonly globalConfigPath: string;
    private readonly enableGlobalConfigWatch: boolean;
    private readonly sidecarMode: boolean;
    private readonly enableWebUi: boolean;
    private readonly webUiPort?: number;
    private readonly enableHostConfigCheck: boolean;
    private readonly hostConfigPath?: string;
    private readonly hostConfigPollMs: number;
    private readonly pluginDirName?: string;
    private readonly onHostDisabledExit?: () => void;
    private readonly onYieldExit?: () => void;
    private readonly version: string;
    private readonly envOverrides: Partial<PluginConfig>;
    private readonly webhookBreakers = new Map<string, CircuitBreaker>();

    private rpcClient: DiscordRpcClientLike;
    private webUiServer: WebUiServer | null = null;
    private globalConfigWatcher: GlobalConfigWatcher | null = null;
    private hostConfigPollTimer: NodeJS.Timeout | null = null;
    private startedAt = Date.now();
    private ownsPidLock = false;
    private isBooting = false;
    private yieldShutdownTriggered = false;
    private liveIpcConversationsDuringBoot: Set<string> | null = null;
    private hookChain: Promise<void> = Promise.resolve();
    private connectPromise: Promise<void> | null = null;
    private presenceChain: Promise<void> = Promise.resolve();
    private _isConnected = false;
    private isConnecting = false;
    private isStopping = false;

    private lastUpdateTime = 0;
    private throttleTimer: NodeJS.Timeout | null = null;
    private pendingActivity: PresenceActivity | null | undefined = undefined;

    private idleTimer: NodeJS.Timeout | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempt = 0;

    private watchdogTimer: NodeJS.Timeout | null = null;
    private subagentReaperTimer: NodeJS.Timeout | null = null;
    private lastSentSignature: string | undefined = undefined;

    constructor(config: PluginConfig = DEFAULT_CONFIG, options: DaemonOptions = {}) {
        this.config = config;
        this.webhookFetch = options.webhookFetch;
        this.webhookTimeoutMs = options.webhookTimeoutMs;
        this.envOverrides = options.env
            ? toPluginOverrides(parseConfigOverridesFromEnv(options.env))
            : {};
        const trimmedLogFile = options.logFile?.trim();
        this.hasConfiguredLogger = Boolean(options.logger || trimmedLogFile);
        this.globalConfigPath = options.globalConfigPath ?? getGlobalConfigPath();
        this.enableGlobalConfigWatch = Boolean(options.enableGlobalConfigWatch);
        this.sidecarMode = Boolean(options.sidecarMode);
        this.enableWebUi = options.enableWebUi ?? (options.webUiPort !== undefined || this.sidecarMode);
        this.webUiPort =
            this.enableWebUi &&
            typeof options.webUiPort === "number" &&
            Number.isInteger(options.webUiPort) &&
            options.webUiPort >= 0 &&
            options.webUiPort <= 65535
                ? options.webUiPort
                : undefined;
        this.enableHostConfigCheck = Boolean(options.enableHostConfigCheck);
        this.hostConfigPath = options.hostConfigPath;
        this.hostConfigPollMs = options.hostConfigPollMs ?? 5000;
        this.pluginDirName = options.pluginDirName;
        this.onHostDisabledExit = options.onHostDisabledExit;
        this.onYieldExit = options.onYieldExit;
        this.version = options.version ?? resolvePackageVersion();

        const trimmedPidFile = options.pidFile?.trim();
        this.pidLock = trimmedPidFile ? new PidLockManager({ pidFile: trimmedPidFile }) : null;

        const initialLogEnabled =
            this.envOverrides.logEnabled ??
            options.globalConfig?.logEnabled ??
            config.logEnabled ??
            DEFAULT_CONFIG.logEnabled ??
            true;
        this.logger = options.logger
            ? options.logger
            : trimmedLogFile
              ? new DaemonLogger({ logFile: trimmedLogFile, silent: !initialLogEnabled })
              : new DaemonLogger({ silent: true });

        this.stateMachine = new PresenceStateMachine(this.config, {
            subagentTtlMs: options.subagentTtlMs,
            env: options.env,
            globalConfig: options.globalConfig,
            enableWorkspaceConfig: options.enableWorkspaceConfig,
            onGitCircuitOpen: (workspaceKey) => {
                this.logger.warn(
                    `Git probe circuit breaker opened for workspace ${workspaceKey}; cooling down`
                );
            },
            onTurnCompleted: (summary) => {
                if (this.isStopping || !summary.webhookUrl) {
                    return;
                }
                void this.dispatchWebhook(summary);
            }
        });
        this.ipcServer = new IpcServer(options.ipcPath);
        this.throttleMs = options.throttleMs ?? 2000;
        this.reconnectBaseMs = options.reconnectBaseMs ?? 2000;
        this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
        this.watchdogMs = options.watchdogMs ?? 1_800_000;
        this.activeWatchdogMs = options.activeWatchdogMs ?? 14_400_000;
        this.onWatchdogExit = options.onWatchdogExit;
        this.clientFactory = options.clientFactory;
        this.hasCustomClient = Boolean(options.rpcClient);
        this.rpcClient = options.rpcClient ?? this.createNewClient();

        this.setupRpcClientEvents();
    }

    public get isConnected(): boolean {
        return this._isConnected;
    }

    public get boundWebUiPort(): number | null {
        return this.webUiServer?.port ?? null;
    }

    /**
     * Returns a sanitized snapshot of daemon runtime metadata and presence state
     * suitable for IPC `__query: "status"` responses.
     */
    public getStatusSnapshot(): DaemonStatusSnapshot {
        const connectedPipe = this.rpcClient?.connectedPipe;
        return {
            ...this.stateMachine.getStatusSnapshot(),
            version: this.version,
            pid: process.pid,
            uptimeSeconds: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)),
            sidecarMode: this.sidecarMode,
            discordConnected: this._isConnected,
            reconnectAttempt: this.reconnectAttempt,
            ipcPath: this.ipcServer.path,
            logEnabled: !this.logger.isSilent(),
            webhookConfigured: Boolean(this.stateMachine.getEffectiveWebhookUrl()),
            ...(connectedPipe ? { connectedPipe } : {}),
            webUiEnabled: Boolean(this.webUiServer && this.webUiServer.port !== null)
        };
    }

    /**
     * Returns a sanitized snapshot of daemon, preview, workspace, config, and breaker state
     * for the Control Center Web UI (never exposing raw webhookUrl tokens or unredacted home paths).
     */
    public getControlCenterState(): ControlCenterStateSnapshot {
        const rawWebhookUrl = this.stateMachine.getEffectiveWebhookUrl();
        const validWebhookUrl = validateDiscordWebhookUrl(rawWebhookUrl);
        const webhook: WebhookStatusSummary = validWebhookUrl
            ? { configured: true, host: new URL(validWebhookUrl).hostname }
            : { configured: false };

        const effectiveConfig: Partial<PluginConfig> = { ...this.stateMachine.config };
        delete effectiveConfig.webhookUrl;

        const webhookBreakers = Array.from(this.webhookBreakers.entries()).map(([urlHash, breaker]) => {
            const snap = breaker.getSnapshot();
            return {
                id: urlHash.slice(0, 12),
                open: snap.open,
                failCount: snap.failCount,
                remainingMs: snap.remainingMs
            };
        });

        return {
            daemon: this.getStatusSnapshot(),
            preview: this.stateMachine.getCurrentActivity(),
            workspaces: this.stateMachine.getControlCenterWorkspaceSnapshots(),
            globalConfig: this.stateMachine.getGlobalConfigSnapshot(),
            effectiveConfig,
            envOverriddenKeys: this.stateMachine.getEnvOverriddenKeys(),
            webhook,
            webhookBreakers
        };
    }

    /**
     * Returns recent redacted daemon log lines and current logging enabled state.
     */
    public getRecentLogs(limit?: number): { lines: string[]; logEnabled: boolean } {
        return {
            lines: this.logger.getRecentLines(limit),
            logEnabled: !this.logger.isSilent()
        };
    }

    /**
     * Forces a fresh Discord IPC reconnect and re-syncs current presence if connected.
     */
    public async forceReconnect(): Promise<{
        ok: boolean;
        discordConnected: boolean;
        connectedPipe?: string;
    }> {
        if (this.isStopping) {
            return { ok: false, discordConnected: false };
        }

        this.clearReconnectTimer();
        this.reconnectAttempt = 0;

        const prevConnect = this.connectPromise;
        if (prevConnect) {
            await prevConnect.catch(() => {});
        }

        if (!this.hasCustomClient) {
            const oldClient = this.rpcClient;
            this.detachRpcClientEvents(oldClient);
            this._isConnected = false;
            this.lastSentSignature = undefined;
            try {
                await oldClient?.destroy?.();
            } catch {
                // ignore
            }
            this.rpcClient = this.createNewClient();
            this.setupRpcClientEvents();
        } else {
            this._isConnected = false;
            this.lastSentSignature = undefined;
            try {
                await this.rpcClient?.destroy?.();
            } catch {
                // ignore
            }
        }

        await this.connectDiscord();
        if (this._isConnected) {
            await this.reSyncPresence();
        }

        const connectedPipe = this.rpcClient?.connectedPipe;
        return {
            ok: this._isConnected,
            discordConnected: this._isConnected,
            ...(connectedPipe ? { connectedPipe } : {})
        };
    }

    /**
     * Clears Discord Rich Presence immediately on a best-effort basis and resets dedup cache.
     */
    public async clearPresenceNow(): Promise<{ ok: boolean }> {
        this.clearThrottleTimer();
        this.lastSentSignature = undefined;
        if (this._isConnected && this.rpcClient.user?.clearActivity) {
            try {
                await this.rpcClient.user.clearActivity();
            } catch {
                // Best-effort clear only
            }
        }
        return { ok: true };
    }

    /**
     * Sends a diagnostic test embed to the effective global/env Discord webhook.
     */
    public async testWebhookNow(): Promise<WebhookDeliveryResult> {
        return sendTestWebhook(this.stateMachine.getEffectiveWebhookUrl(), {
            fetchImpl: this.webhookFetch,
            timeoutMs: this.webhookTimeoutMs
        });
    }

    private isMalformedConfigError(err: unknown): boolean {
        return err instanceof Error && err.message.includes("malformed JSON");
    }

    /**
     * Validates and atomically persists global or tracked-workspace config updates from the Control Center UI.
     */
    public saveConfigFromUi(
        request: ConfigSaveRequest
    ): { ok: true; state: ControlCenterStateSnapshot } | { ok: false; status: number; error: string } {
        if (!request || typeof request !== "object" || Array.isArray(request)) {
            return { ok: false, status: 400, error: "Invalid configuration save request." };
        }
        if (request.scope !== "global" && request.scope !== "workspace") {
            return { ok: false, status: 400, error: "Invalid configuration scope." };
        }
        if (!request.updates || typeof request.updates !== "object" || Array.isArray(request.updates)) {
            return { ok: false, status: 400, error: "Configuration updates must be a JSON object." };
        }

        const removeKeys = request.removeKeys;
        if (
            removeKeys !== undefined &&
            (!Array.isArray(removeKeys) || removeKeys.some((key) => typeof key !== "string"))
        ) {
            return { ok: false, status: 400, error: "removeKeys must be an array of strings." };
        }

        const updateKeys = Object.keys(request.updates);
        const touchedKeys = [...updateKeys, ...(removeKeys ?? [])];

        for (const key of touchedKeys) {
            if (!Object.prototype.hasOwnProperty.call(CONFIG_SCHEMA, key)) {
                return { ok: false, status: 400, error: "Unknown configuration key." };
            }
            if (request.scope === "workspace" && !WORKSPACE_OVERRIDE_KEY_SET.has(key)) {
                return {
                    ok: false,
                    status: 400,
                    error: "Configuration key is not allowed in workspace scope."
                };
            }
        }

        const parsedUpdates: ConfigOverrides = {};
        for (const key of updateKeys) {
            const rawValue = request.updates[key];
            if (key === "webhookUrl") {
                if (typeof rawValue !== "string") {
                    return { ok: false, status: 400, error: "Invalid webhookUrl value." };
                }
                const trimmed = rawValue.trim();
                if (trimmed.length > 0 && !validateDiscordWebhookUrl(trimmed)) {
                    return {
                        ok: false,
                        status: 400,
                        error: "Invalid Discord webhook URL. Expected an https://discord.com/api/webhooks/<id>/<token> URL."
                    };
                }
                if (trimmed.length > 0) {
                    parsedUpdates.webhookUrl = trimmed;
                }
                continue;
            }
            if (key === "customButtonUrl") {
                if (typeof rawValue !== "string") {
                    return { ok: false, status: 400, error: "Invalid customButtonUrl value." };
                }
                const trimmed = rawValue.trim();
                if (trimmed.length > 0 && !validateRpcButtonUrl(trimmed)) {
                    return {
                        ok: false,
                        status: 400,
                        error: "Invalid customButtonUrl. Expected an http:// or https:// URL (max 512 chars)."
                    };
                }
                if (trimmed.length > 0) {
                    parsedUpdates.customButtonUrl = trimmed;
                }
                continue;
            }
            if (OPTIONAL_STRING_CONFIG_KEYS.has(key)) {
                if (typeof rawValue !== "string") {
                    return { ok: false, status: 400, error: `Invalid value for ${key}.` };
                }
                const trimmed = rawValue.trim();
                if (trimmed.length > 0) {
                    (parsedUpdates as Record<string, unknown>)[key] = trimmed;
                }
                continue;
            }

            const entry = CONFIG_SCHEMA[key as ConfigKey];
            const parsed = entry.parseJson(rawValue);
            if (parsed === undefined) {
                return { ok: false, status: 400, error: `Invalid value for ${key}.` };
            }
            (parsedUpdates as Record<string, unknown>)[key] = parsed;
        }

        if (request.scope === "workspace") {
            const workspaceKey = typeof request.workspaceKey === "string" ? request.workspaceKey : "";
            const cwd = this.stateMachine.getWorkspaceCwd(workspaceKey);
            if (!cwd) {
                return { ok: false, status: 400, error: "Unknown or inactive workspace key." };
            }

            try {
                writeWorkspaceConfigAtomic(cwd, parsedUpdates, {
                    removeKeys: removeKeys as Array<keyof PluginConfig> | undefined
                });
            } catch (err) {
                if (this.isMalformedConfigError(err)) {
                    return {
                        ok: false,
                        status: 400,
                        error: "Existing config file contains malformed JSON; fix it manually before saving."
                    };
                }
                return { ok: false, status: 500, error: "Failed to save workspace configuration." };
            }

            this.stateMachine.invalidateWorkspaceConfigCache(workspaceKey);
            const refreshed = this.stateMachine.getCurrentActivity();
            this.schedulePresenceUpdate(refreshed);
            return { ok: true, state: this.getControlCenterState() };
        }

        let merged: Partial<PluginConfig>;
        try {
            merged = writeGlobalConfigAtomic(this.globalConfigPath, parsedUpdates, {
                removeKeys: removeKeys as ConfigKey[] | undefined
            });
        } catch (err) {
            if (this.isMalformedConfigError(err)) {
                return {
                    ok: false,
                    status: 400,
                    error: "Existing config file contains malformed JSON; fix it manually before saving."
                };
            }
            return { ok: false, status: 500, error: "Failed to save global configuration." };
        }

        this.globalConfigWatcher?.markSelfWrite(merged);
        const effectiveLogEnabled =
            this.envOverrides.logEnabled ??
            merged.logEnabled ??
            DEFAULT_CONFIG.logEnabled ??
            true;
        if (this.hasConfiguredLogger) {
            this.logger.setSilent(!effectiveLogEnabled);
        }
        const refreshed = this.stateMachine.updateGlobalConfig(merged);
        if (this.stateMachine.getCurrentStatus() === PresenceStatus.WAITING_REVIEW) {
            this.resetIdleTimer();
        }
        this.schedulePresenceUpdate(refreshed);
        return { ok: true, state: this.getControlCenterState() };
    }

    private createNewClient(): DiscordRpcClientLike {
        if (this.clientFactory) {
            return this.clientFactory();
        }
        return new NativeDiscordIpcClient({ clientId: this.config.clientId });
    }

    private detachRpcClientEvents(client?: DiscordRpcClientLike): void {
        if (!client) return;

        try {
            if (typeof (client as any).removeAllListeners === "function") {
                (client as any).removeAllListeners();
            }
            if (typeof (client as any).on === "function") {
                (client as any).on("error", () => {});
            }
        } catch {
            // ignore
        }

        try {
            if (client.transport) {
                if (typeof (client.transport as any).removeAllListeners === "function") {
                    (client.transport as any).removeAllListeners();
                }
                if (typeof (client.transport as any).on === "function") {
                    (client.transport as any).on("error", () => {});
                }
            }
        } catch {
            // ignore
        }
    }

    private setupRpcClientEvents(): void {
        if (!this.rpcClient) return;

        const client = this.rpcClient;

        const onConnect = () => {
            if (this.rpcClient !== client) return;
            const wasDisconnected = !this._isConnected;
            this._isConnected = true;
            this.reconnectAttempt = 0;
            this.clearReconnectTimer();
            if (wasDisconnected) {
                this.logger.info("Connected to Discord RPC");
            }
        };

        const onDisconnect = (err?: unknown) => {
            if (this.rpcClient !== client) return;
            const wasConnected = this._isConnected;
            this._isConnected = false;
            this.lastSentSignature = undefined;
            if (!this.isStopping) {
                if (wasConnected) {
                    const detail = err instanceof Error ? `: ${err.message}` : "";
                    this.logger.warn(`Disconnected from Discord RPC${detail}; scheduling reconnect`);
                }
                this.scheduleReconnect();
            }
        };

        if (typeof (client as any).on === "function") {
            (client as any).on("ready", onConnect);
            (client as any).on("connected", onConnect);
            (client as any).on("disconnected", onDisconnect);
            (client as any).on("error", onDisconnect);
        }

        // Catch low-level transport errors to prevent unhandled node exceptions
        if (client.transport && typeof (client.transport as any).on === "function") {
            (client.transport as any).on("error", onDisconnect);
            (client.transport as any).on("close", onDisconnect);
        }
    }

    /**
     * Connects to local Discord RPC socket defensively.
     */
    private connectDiscord(): Promise<void> {
        if (this._isConnected || this.isStopping) {
            return Promise.resolve();
        }
        if (this.connectPromise) {
            return this.connectPromise;
        }

        this.isConnecting = true;
        this.clearReconnectTimer();

        this.connectPromise = (async () => {
            try {
                const wasReconnect = this.reconnectAttempt > 0;
                if (!this.hasCustomClient && this.reconnectAttempt > 0) {
                    this.detachRpcClientEvents(this.rpcClient);
                    try {
                        if (this.rpcClient?.destroy) {
                            await this.rpcClient.destroy();
                        }
                    } catch {
                        // ignore
                    }
                    this.rpcClient = this.createNewClient();
                    this.setupRpcClientEvents();
                }

                await this.rpcClient.login();
                if (this.isStopping) {
                    try {
                        await this.rpcClient.destroy?.();
                    } catch {
                        // ignore
                    }
                    return;
                }
                this._isConnected = true;
                this.reconnectAttempt = 0;
                this.clearReconnectTimer();
                this.logger.info(wasReconnect ? "Reconnected to Discord RPC" : "Connected to Discord RPC");
            } catch (err) {
                this._isConnected = false;
                const errMsg = err instanceof Error ? err.message : String(err ?? "unknown error");
                this.logger.warn(`Discord RPC login failed: ${errMsg}`);
                this.scheduleReconnect();
            } finally {
                this.isConnecting = false;
                this.connectPromise = null;
            }
        })();

        return this.connectPromise;
    }

    private scheduleReconnect(): void {
        if (this.isStopping || this._isConnected || this.reconnectTimer) return;

        const delay = Math.min(
            this.reconnectMaxMs,
            this.reconnectBaseMs * Math.pow(2, this.reconnectAttempt)
        );
        this.reconnectAttempt++;

        this.reconnectTimer = setTimeout(async () => {
            this.reconnectTimer = null;
            if (this.isStopping || this._isConnected) return;
            await this.connectDiscord();
            if (this._isConnected) {
                await this.reSyncPresence();
            }
        }, delay);
        this.reconnectTimer.unref();
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    private async reSyncPresence(): Promise<void> {
        if (this.isStopping || !this._isConnected) return;
        const currentStatus = this.stateMachine.getCurrentStatus();
        if (currentStatus !== PresenceStatus.STOPPED) {
            const currentActivity = this.stateMachine.getCurrentActivity();
            await this.sendPresenceToDiscord(currentActivity);
        }
    }

    private getWebhookBreaker(urlHash: string): CircuitBreaker {
        const existing = this.webhookBreakers.get(urlHash);
        if (existing) {
            // Refresh insertion order so the oldest unused target is evicted at capacity.
            this.webhookBreakers.delete(urlHash);
            this.webhookBreakers.set(urlHash, existing);
            return existing;
        }
        if (this.webhookBreakers.size >= MAX_WEBHOOK_BREAKERS) {
            const oldestKey = this.webhookBreakers.keys().next().value;
            if (oldestKey !== undefined) {
                this.webhookBreakers.delete(oldestKey);
            }
        }
        const breaker = new CircuitBreaker();
        this.webhookBreakers.set(urlHash, breaker);
        return breaker;
    }

    private async dispatchWebhook(summary: CompletedTurnSummary): Promise<void> {
        const webhookUrl = summary.webhookUrl?.trim();
        if (!webhookUrl || this.isStopping) {
            return;
        }

        const urlHash = crypto.createHash("sha256").update(webhookUrl, "utf8").digest("hex");
        const shortHash = urlHash.slice(0, 12);
        const breaker = this.getWebhookBreaker(urlHash);

        if (!breaker.canAttempt()) {
            this.logger.info(`Skipping webhook delivery (${shortHash}): circuit breaker open`);
            return;
        }

        try {
            const result = await sendTaskCompletedWebhookDetailed(summary, {
                fetchImpl: this.webhookFetch,
                timeoutMs: this.webhookTimeoutMs
            });
            if (result.ok) {
                breaker.recordSuccess();
                return;
            }

            const wasOpen = breaker.getSnapshot().open;
            breaker.recordFailure(result.reason ?? "http_error");
            const snapshot = breaker.getSnapshot();
            const statusText = result.statusCode !== undefined ? ` status=${result.statusCode}` : "";
            const openText =
                !wasOpen && snapshot.open
                    ? `; circuit opened for ${Math.ceil(snapshot.remainingMs / 1000)}s`
                    : "";
            this.logger.warn(
                `Webhook delivery failed (${shortHash}): reason=${result.reason ?? "unknown"}${statusText} failures=${snapshot.failCount}${openText}`
            );
        } catch {
            breaker.recordFailure("network_error");
            this.logger.warn(`Webhook delivery failed (${shortHash}): reason=network_error`);
        }
    }

    private isAddrInUseError(err: unknown): boolean {
        if (!err || typeof err !== "object") {
            return false;
        }
        const code = (err as { code?: unknown }).code;
        const message = (err as { message?: unknown }).message;
        return (
            code === "EADDRINUSE" ||
            (typeof message === "string" && message.includes("EADDRINUSE"))
        );
    }

    private async forwardInitialPayloadAndYield(
        initialPayload: HookPayload | null,
        existingPid?: number,
        reasonDetail?: string
    ): Promise<never> {
        if (initialPayload) {
            try {
                await sendIpcMessage(initialPayload, 200, this.ipcServer.path);
            } catch {
                // Best-effort forwarding to active sibling daemon
            }
        }
        const pidLabel = existingPid !== undefined ? `PID ${existingPid}` : "active IPC owner";
        const suffix = reasonDetail ? ` (${reasonDetail})` : "";
        this.logger.info(
            `[boot] Another RPC daemon is already running (${pidLabel})${suffix}; yielding.`
        );
        await this.logger.flushAsync();
        this.logger.flush();
        throw new DaemonAlreadyRunningError(existingPid);
    }

    private async triggerYieldShutdown(): Promise<void> {
        if (this.yieldShutdownTriggered) {
            return;
        }
        this.yieldShutdownTriggered = true;
        this.logger.info("Yielding ownership to incoming sidecar daemon");
        try {
            await this.stop();
        } catch {
            // ignore
        }
        try {
            this.onYieldExit?.();
        } catch {
            // ignore
        }
    }

    private async attemptSidecarTakeover(existingPid?: number): Promise<boolean> {
        if (!this.pidLock) {
            return false;
        }

        const statusRes = await sendIpcRequest<DaemonStatusSnapshot>(
            { __query: "status" },
            TAKEOVER_STATUS_TIMEOUT_MS,
            this.ipcServer.path
        );
        if (statusRes?.ok && !statusRes.data) {
            this.logger.warn(
                "Detected legacy pre-v1.6.0 RPC daemon holding IPC pipe (no status/yield support); stop the old node bin/daemon.js process and restart Antigravity."
            );
            return false;
        }
        if (!statusRes?.ok || !statusRes.data) {
            return false;
        }

        const owner = statusRes.data;
        const ownerPidLabel = existingPid ?? owner.pid ?? "unknown";
        const isHeadlessHook = owner.sidecarMode === false;
        const isLegacySidecar = owner.sidecarMode === true && !owner.webUiEnabled;
        if (!isHeadlessHook && !isLegacySidecar) {
            return false;
        }

        const yieldRes = await sendIpcRequest(
            { __command: "yield_to_sidecar" },
            TAKEOVER_COMMAND_TIMEOUT_MS,
            this.ipcServer.path
        );

        if (isLegacySidecar && yieldRes?.ok === false && yieldRes.error === "unsupported_command") {
            this.logger.warn(
                "Existing sidecar predates v2.0.0 Web UI (unsupported_command for yield_to_sidecar); restart Antigravity or the sidecar once after upgrading to v2.0.0."
            );
            return false;
        }

        if (!yieldRes?.ok) {
            return false;
        }

        const deadline = Date.now() + TAKEOVER_POLL_TIMEOUT_MS;
        while (Date.now() <= deadline) {
            await new Promise((resolve) => setTimeout(resolve, TAKEOVER_POLL_INTERVAL_MS));
            const retry = await this.pidLock.claimOwnership({
                probeIpc: () => probeSocketActive(this.ipcServer.path, 50)
            });

            if (retry.reason === "security_error") {
                this.logger.error("Refusing to start RPC daemon due to unsafe PID lock path");
                this.logger.flush();
                throw new Error(`Refusing unsafe PID lockfile path: ${this.pidLock.pidFile}`);
            }

            if (retry.acquired) {
                this.ownsPidLock = true;
                try {
                    await this.ipcServer.start();
                    this.logger.info("Took over ownership from existing daemon");
                    return true;
                } catch (err) {
                    this.pidLock.releaseOwnership();
                    this.ownsPidLock = false;
                    if (!this.isAddrInUseError(err)) {
                        throw err;
                    }
                    // IPC socket may still be closing; keep polling until deadline.
                }
            } else if (retry.reason === "unresponsive_pid") {
                try {
                    await this.ipcServer.start();
                } catch (err) {
                    if (!this.isAddrInUseError(err)) {
                        throw err;
                    }
                    continue;
                }
                const forced = await this.pidLock.claimOwnership({ forceOverwriteStale: true });
                if (!forced.acquired) {
                    await this.ipcServer.stop();
                    this.logger.error("Refusing to start RPC daemon due to unsafe PID lock path");
                    this.logger.flush();
                    throw new Error(`Refusing unsafe PID lockfile path: ${this.pidLock.pidFile}`);
                }
                this.ownsPidLock = true;
                this.logger.info("Took over ownership from existing daemon");
                return true;
            }
        }

        if (isLegacySidecar) {
            this.logger.warn(
                `Existing sidecar (PID ${ownerPidLabel}) predates v2.0.0 Web UI and did not yield; restart Antigravity or the sidecar once after upgrading to v2.0.0.`
            );
        } else {
            this.logger.warn(
                `Timed out waiting for existing daemon (PID ${ownerPidLabel}) to yield ownership`
            );
        }
        return false;
    }

    private async claimLockAndBindIpc(initialPayload: HookPayload | null): Promise<void> {
        this.ipcServer.onMessage = async (payload: HookPayload) => {
            if (this.liveIpcConversationsDuringBoot) {
                this.liveIpcConversationsDuringBoot.add(payload.conversationId || "default");
            }
            const task = this.handlePayload(payload);
            if (!this.isBooting) {
                await task;
            } else {
                task.catch((err) => {
                    const msg = err instanceof Error ? err.message : String(err ?? "unknown error");
                    this.logger.warn(`Failed to handle boot IPC payload: ${msg}`);
                });
            }
        };
        this.ipcServer.onQuery = () => this.getStatusSnapshot() as unknown as Record<string, unknown>;
        this.ipcServer.onCommand = (cmd: IpcCommandPayload) => {
            if (cmd.__command === "yield_to_sidecar") {
                if (this.sidecarMode === false) {
                    setImmediate(() => {
                        void this.triggerYieldShutdown();
                    });
                    return true;
                }
                return false;
            }
            return false;
        };

        if (!this.pidLock) {
            await this.ipcServer.start();
            return;
        }

        const claim = await this.pidLock.claimOwnership({
            probeIpc: () => probeSocketActive(this.ipcServer.path, 50)
        });

        if (claim.reason === "security_error") {
            this.logger.error("Refusing to start RPC daemon due to unsafe PID lock path");
            this.logger.flush();
            throw new Error(`Refusing unsafe PID lockfile path: ${this.pidLock.pidFile}`);
        }

        if (claim.reason === "already_running") {
            if (this.sidecarMode && this.webUiPort !== undefined) {
                const tookOver = await this.attemptSidecarTakeover(claim.existingPid);
                if (tookOver) {
                    return;
                }
            }
            await this.forwardInitialPayloadAndYield(initialPayload, claim.existingPid);
        }

        if (claim.reason === "unresponsive_pid") {
            try {
                await this.ipcServer.start();
            } catch (err) {
                if (this.isAddrInUseError(err)) {
                    if (this.sidecarMode && this.webUiPort !== undefined) {
                        const tookOver = await this.attemptSidecarTakeover(claim.existingPid);
                        if (tookOver) {
                            return;
                        }
                    }
                    await this.forwardInitialPayloadAndYield(
                        initialPayload,
                        claim.existingPid,
                        "IPC arbitration"
                    );
                }
                throw err;
            }

            this.logger.warn(
                `Reclaiming stale PID lock from unresponsive PID ${claim.existingPid ?? "unknown"} after binding IPC`
            );
            const forced = await this.pidLock.claimOwnership({ forceOverwriteStale: true });
            if (!forced.acquired) {
                await this.ipcServer.stop();
                this.logger.error("Refusing to start RPC daemon due to unsafe PID lock path");
                this.logger.flush();
                throw new Error(`Refusing unsafe PID lockfile path: ${this.pidLock.pidFile}`);
            }
            this.ownsPidLock = true;
            return;
        }

        this.ownsPidLock = true;
        try {
            await this.ipcServer.start();
        } catch (err) {
            this.pidLock.releaseOwnership();
            this.ownsPidLock = false;
            if (this.isAddrInUseError(err)) {
                if (this.sidecarMode && this.webUiPort !== undefined) {
                    const tookOver = await this.attemptSidecarTakeover();
                    if (tookOver) {
                        return;
                    }
                }
                await this.forwardInitialPayloadAndYield(
                    initialPayload,
                    undefined,
                    "concurrent bind race"
                );
            }
            throw err;
        }
    }

    private startGlobalConfigWatcher(): void {
        if (!this.enableGlobalConfigWatch || this.isStopping) {
            return;
        }
        this.stopGlobalConfigWatcher();
        this.globalConfigWatcher = new GlobalConfigWatcher({
            globalConfigPath: this.globalConfigPath,
            onChange: (newGlobal) => {
                if (this.isStopping) {
                    return;
                }
                const effectiveLogEnabled =
                    this.envOverrides.logEnabled ??
                    newGlobal.logEnabled ??
                    DEFAULT_CONFIG.logEnabled ??
                    true;
                if (this.hasConfiguredLogger) {
                    this.logger.setSilent(!effectiveLogEnabled);
                }
                const refreshed = this.stateMachine.updateGlobalConfig(newGlobal);
                if (this.stateMachine.getCurrentStatus() === PresenceStatus.WAITING_REVIEW) {
                    this.resetIdleTimer();
                }
                this.logger.info("Reloaded global configuration");
                this.schedulePresenceUpdate(refreshed);
            },
            onWarning: (message) => {
                this.logger.warn(message);
            }
        });
        this.globalConfigWatcher.start();
    }

    private stopGlobalConfigWatcher(): void {
        if (this.globalConfigWatcher) {
            this.globalConfigWatcher.stop();
            this.globalConfigWatcher = null;
        }
    }

    private startHostConfigWatcher(): void {
        if (
            !this.enableHostConfigCheck ||
            !Number.isFinite(this.hostConfigPollMs) ||
            this.hostConfigPollMs <= 0 ||
            this.isStopping
        ) {
            return;
        }
        this.stopHostConfigWatcher();
        this.hostConfigPollTimer = setInterval(() => {
            if (this.isStopping) {
                this.stopHostConfigWatcher();
                return;
            }
            if (
                !isPluginEnabledInHostConfig({
                    configPath: this.hostConfigPath,
                    pluginDirName: this.pluginDirName
                })
            ) {
                this.stopHostConfigWatcher();
                this.logger.warn("Plugin disabled in host config; clearing presence and shutting down");
                void (async () => {
                    try {
                        await this.stop();
                    } catch {
                        // ignore
                    }
                    try {
                        this.onHostDisabledExit?.();
                    } catch {
                        // ignore
                    }
                })();
            }
        }, this.hostConfigPollMs);
        this.hostConfigPollTimer.unref();
    }

    private stopHostConfigWatcher(): void {
        if (this.hostConfigPollTimer) {
            clearInterval(this.hostConfigPollTimer);
            this.hostConfigPollTimer = null;
        }
    }

    private enqueueHookTask<T>(task: () => Promise<T>): Promise<T> {
        const run = this.hookChain.then(task, task);
        this.hookChain = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    private async startWebUiServer(): Promise<void> {
        if (this.webUiPort === undefined || !this.enableWebUi || this.isStopping) {
            return;
        }
        const assetsDir = path.resolve(
            path.dirname(fileURLToPath(import.meta.url)),
            "..",
            "assets",
            "discord-rpc"
        );
        const server = new WebUiServer({
            port: this.webUiPort,
            version: this.version,
            assetsDir,
            handler: {
                getControlCenterState: () => this.getControlCenterState(),
                getRecentLogs: (limit) => this.getRecentLogs(limit),
                saveConfigFromUi: (req) => this.saveConfigFromUi(req),
                forceReconnect: () => this.forceReconnect(),
                clearPresenceNow: () => this.clearPresenceNow(),
                testWebhookNow: () => this.testWebhookNow()
            },
            onWarning: (msg) => {
                this.logger.warn(msg);
            }
        });

        try {
            const boundPort = await server.start();
            if (this.isStopping) {
                await server.stop();
                return;
            }
            this.webUiServer = server;
            this.logger.info(`Control Center Web UI listening on http://127.0.0.1:${boundPort}`);
        } catch (err) {
            try {
                await server.stop();
            } catch {
                // ignore
            }
            const errMsg = err instanceof Error ? err.message : String(err ?? "unknown error");
            this.logger.warn(
                `Failed to start Control Center Web UI on 127.0.0.1:${this.webUiPort}: ${errMsg}`
            );
        }
    }

    /**
     * Starts the IPC server and connects to Discord RPC.
     */
    public async start(): Promise<void> {
        this.startedAt = Date.now();
        this.isStopping = false;
        this.ownsPidLock = false;
        this.isBooting = true;

        const rawInitialPayload = process.env.AGY_INITIAL_PAYLOAD;
        delete process.env.AGY_INITIAL_PAYLOAD;
        const initialPayload = decodeInitialPayload(rawInitialPayload);

        try {
            if (
                this.enableHostConfigCheck &&
                !isPluginEnabledInHostConfig({
                    configPath: this.hostConfigPath,
                    pluginDirName: this.pluginDirName
                })
            ) {
                this.logger.info("[boot] Plugin disabled in host config; exiting cleanly");
                await this.logger.flushAsync();
                this.logger.flush();
                throw new PluginDisabledError();
            }

            this.liveIpcConversationsDuringBoot = new Set<string>();
            try {
                await this.claimLockAndBindIpc(initialPayload);
                if (this.isStopping) {
                    await this.ipcServer.stop();
                    if (this.ownsPidLock) {
                        this.pidLock?.releaseOwnership();
                        this.ownsPidLock = false;
                    }
                    return;
                }
                this.logger.info("[boot] Starting RPC daemon");

                if (this.webUiPort !== undefined && this.enableWebUi) {
                    await this.startWebUiServer();
                }

                // Warm up git metadata cache sequentially so concurrent boot hooks share one git probe
                try {
                    await this.enqueueHookTask(() =>
                        this.stateMachine.handleHook({ event: "Init", isSubagent: true, conversationId: "__init__" })
                    );
                } catch {
                    // ignore
                }

                if (this.isStopping) {
                    return;
                }

                if (initialPayload) {
                    const convKey = initialPayload.conversationId || "default";
                    if (!this.liveIpcConversationsDuringBoot.has(convKey)) {
                        await this.applyHookToState(initialPayload);
                    }
                } else if (this.liveIpcConversationsDuringBoot.size === 0) {
                    this.resetWatchdogTimer(this.stateMachine.getCurrentStatus());
                }
            } finally {
                this.liveIpcConversationsDuringBoot = null;
            }

            if (this.isStopping) {
                return;
            }

            await this.connectDiscord();
            await this.hookChain;
            await this.presenceChain;

            if (
                !this.isStopping &&
                this._isConnected &&
                this.stateMachine.getCurrentStatus() !== PresenceStatus.STOPPED
            ) {
                const currentActivity = this.stateMachine.getCurrentActivity();
                if (this.computeSignature(currentActivity) !== this.lastSentSignature) {
                    this.lastUpdateTime = Date.now();
                    await this.sendPresenceToDiscord(currentActivity);
                }
            }

            this.startGlobalConfigWatcher();
            this.startHostConfigWatcher();
        } finally {
            this.isBooting = false;
        }
    }

    /**
     * Gracefully stops the daemon, clears Discord Rich Presence, and shuts down IPC.
     */
    public async stop(): Promise<void> {
        const alreadyStopping = this.isStopping;
        this.isStopping = true;
        if (!alreadyStopping) {
            this.logger.info("Stopping RPC daemon");
        }
        this.stopGlobalConfigWatcher();
        this.stopHostConfigWatcher();
        this.clearWatchdogTimer();
        this.clearReconnectTimer();
        this.clearIdleTimer();
        this.clearThrottleTimer();
        this.clearSubagentReaperTimer();

        if (this.webUiServer) {
            const webUi = this.webUiServer;
            this.webUiServer = null;
            try {
                await webUi.stop();
            } catch {
                // ignore
            }
        }

        if (this._isConnected && this.rpcClient.user?.clearActivity) {
            try {
                await this.rpcClient.user.clearActivity();
            } catch {
                // ignore
            }
        }

        this.detachRpcClientEvents(this.rpcClient);
        if (this.rpcClient.destroy) {
            try {
                await this.rpcClient.destroy();
            } catch {
                // ignore
            }
        }
        this._isConnected = false;
        this.lastSentSignature = undefined;

        await this.ipcServer.stop();
        if (this.ownsPidLock) {
            this.pidLock?.releaseOwnership();
            this.ownsPidLock = false;
        }
        if (this.hasConfiguredLogger) {
            await this.logger.flushAsync();
            this.logger.flush();
        }
    }

    private syncLifecycleTimers(status: PresenceStatus): void {
        if (status === PresenceStatus.WAITING_REVIEW) {
            this.resetIdleTimer();
        } else if (status === PresenceStatus.STOPPED) {
            this.clearIdleTimer();
        }
        this.resetWatchdogTimer(status);
    }

    /**
     * Applies an incoming Antigravity lifecycle hook event to internal state and watchdog timers.
     */
    private applyHookToState(payload: HookPayload): Promise<PresenceActivity | null> {
        return this.enqueueHookTask(async () => {
            // Clear idle countdown if active work has resumed
            if (payload.event === "PreInvocation" || payload.event === "PreToolUse") {
                this.clearIdleTimer();
            }

            const activity = await this.stateMachine.handleHook(payload);
            const currentStatus = this.stateMachine.getCurrentStatus();
            this.syncLifecycleTimers(currentStatus);
            this.resetSubagentReaperTimer();
            return activity;
        });
    }

    /**
     * Processes an incoming Antigravity lifecycle hook event.
     */
    public async handlePayload(payload: HookPayload): Promise<void> {
        const activity = await this.applyHookToState(payload);
        this.schedulePresenceUpdate(activity);
    }

    private computeSignature(activity: PresenceActivity | null): string {
        if (activity === null) {
            return "CLEARED";
        }
        return JSON.stringify({
            details: activity.details,
            state: activity.state,
            largeImageKey: activity.largeImageKey,
            largeImageText: activity.largeImageText,
            smallImageKey: activity.smallImageKey,
            smallImageText: activity.smallImageText,
            buttons: activity.buttons,
            party: activity.party
        });
    }

    /**
     * Schedules a throttled presence update to Discord to adhere to the 2-second rate limit.
     */
    private schedulePresenceUpdate(activity: PresenceActivity | null): void {
        const now = Date.now();
        const elapsed = now - this.lastUpdateTime;

        if (this.throttleMs === 0 || (elapsed >= this.throttleMs && !this.throttleTimer)) {
            this.lastUpdateTime = now;
            this.sendPresenceToDiscord(activity).catch(() => {});
            return;
        }

        this.pendingActivity = activity;
        if (!this.throttleTimer) {
            const delay = Math.max(0, this.throttleMs - elapsed);
            this.throttleTimer = setTimeout(() => {
                this.throttleTimer = null;
                if (this.pendingActivity !== undefined) {
                    const act = this.pendingActivity;
                    this.pendingActivity = undefined;
                    this.lastUpdateTime = Date.now();
                    this.sendPresenceToDiscord(act).catch(() => {});
                }
            }, delay);
            this.throttleTimer.unref();
        }
    }

    /**
     * Sends the formatted presence payload to Discord RPC client.
     */
    private sendPresenceToDiscord(activity: PresenceActivity | null): Promise<void> {
        const run = this.presenceChain.then(
            () => this.sendPresenceToDiscordNow(activity),
            () => this.sendPresenceToDiscordNow(activity)
        );
        this.presenceChain = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    private async sendPresenceToDiscordNow(activity: PresenceActivity | null): Promise<void> {
        if (this.isStopping) {
            return;
        }
        if (!this._isConnected) {
            await this.connectDiscord();
            if (this.isStopping || !this._isConnected) return;
        }

        const signature = this.computeSignature(activity);
        if (this._isConnected && signature === this.lastSentSignature) {
            return;
        }

        try {
            if (activity === null) {
                if (this.rpcClient.user?.clearActivity) {
                    await this.rpcClient.user.clearActivity();
                }
            } else if (this.rpcClient.user?.setActivity) {
                const presencePayload: any = {
                    details: activity.details,
                    state: activity.state,
                    startTimestamp: activity.startTimestamp,
                    largeImageKey: activity.largeImageKey,
                    largeImageText: activity.largeImageText,
                    smallImageKey: activity.smallImageKey,
                    smallImageText: activity.smallImageText
                };

                if (activity.buttons && activity.buttons.length > 0) {
                    presencePayload.buttons = activity.buttons;
                }

                if (activity.party) {
                    presencePayload.partyId = activity.party.id;
                    presencePayload.partySize = activity.party.size[0];
                    presencePayload.partyMax = activity.party.size[1];
                }

                await this.rpcClient.user.setActivity(presencePayload);
            }
            this.lastUpdateTime = Date.now();
            this.lastSentSignature = signature;
        } catch (err) {
            this._isConnected = false;
            this.lastSentSignature = undefined;
            const errMsg = err instanceof Error ? err.message : String(err ?? "unknown error");
            this.logger.warn(`Failed to update Discord Rich Presence: ${errMsg}`);
            this.scheduleReconnect();
        }
    }

    private resetWatchdogTimer(status: PresenceStatus): void {
        this.clearWatchdogTimer();
        if (this.isStopping) return;

        const timeoutMs = (status === PresenceStatus.IDLE || status === PresenceStatus.STOPPED)
            ? this.watchdogMs
            : this.activeWatchdogMs;

        this.watchdogTimer = setTimeout(async () => {
            this.watchdogTimer = null;
            if (this.isStopping) return;
            if (this.sidecarMode) {
                const currentStatus = this.stateMachine.getCurrentStatus();
                if (
                    (currentStatus === PresenceStatus.IDLE ||
                        currentStatus === PresenceStatus.STOPPED) &&
                    this._isConnected
                ) {
                    this.logger.info("Inactivity watchdog triggered in sidecar mode; clearing presence");
                    this.schedulePresenceUpdate(null);
                }
                return;
            }
            this.logger.info("Inactivity watchdog triggered; shutting down daemon");
            try {
                await this.stop();
            } catch {
                // ignore
            }
            try {
                this.onWatchdogExit?.();
            } catch {
                // ignore
            }
        }, timeoutMs);
        this.watchdogTimer.unref();
    }

    private clearWatchdogTimer(): void {
        if (this.watchdogTimer) {
            clearTimeout(this.watchdogTimer);
            this.watchdogTimer = null;
        }
    }

    private resetIdleTimer(): void {
        this.clearIdleTimer();
        const timeoutSeconds = this.stateMachine.getActiveIdleTimeoutSeconds();
        const ms = Math.max(10, (timeoutSeconds ?? 300) * 1000);
        this.idleTimer = setTimeout(() => {
            try {
                const idleActivity = this.stateMachine.handleIdleTimeout();
                if (idleActivity) {
                    this.schedulePresenceUpdate(idleActivity);
                }
                this.resetWatchdogTimer(this.stateMachine.getCurrentStatus());
            } catch {
                // ignore
            }
        }, ms);
        this.idleTimer.unref();
    }

    private clearIdleTimer(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    private clearThrottleTimer(): void {
        if (this.throttleTimer) {
            clearTimeout(this.throttleTimer);
            this.throttleTimer = null;
        }
        this.pendingActivity = undefined;
    }

    private clearSubagentReaperTimer(): void {
        if (this.subagentReaperTimer) {
            clearTimeout(this.subagentReaperTimer);
            this.subagentReaperTimer = null;
        }
    }

    private resetSubagentReaperTimer(): void {
        this.clearSubagentReaperTimer();
        if (this.isStopping) return;

        const nextExpiryMs = this.stateMachine.getNextSubagentExpiryMs();
        if (nextExpiryMs === null) return;

        const delay = Math.min(nextExpiryMs, 2_147_483_647);

        this.subagentReaperTimer = setTimeout(() => {
            this.subagentReaperTimer = null;
            if (this.isStopping) return;

            try {
                const { prunedCount, status, activity } = this.stateMachine.reapStaleSubagents();
                if (prunedCount > 0) {
                    this.syncLifecycleTimers(status);
                    this.schedulePresenceUpdate(activity);
                }
            } catch {
                // ignore
            } finally {
                this.resetSubagentReaperTimer();
            }
        }, delay);
        this.subagentReaperTimer.unref();
    }
}

/**
 * Runs the standalone RPC daemon with PID lock, global config watching, host toggle awareness,
 * and graceful signal shutdown handling.
 */
export async function runStandaloneDaemon(options?: {
    sidecarMode?: boolean;
    argv?: string[];
    env?: NodeJS.ProcessEnv;
}): Promise<void> {
    const argv = options?.argv ?? process.argv;
    const env = options?.env ?? process.env;
    const sidecarMode = Boolean(options?.sidecarMode || argv.includes("--sidecar"));
    const enableHostConfigCheck = env.AGY_DISABLE_HOST_CONFIG_CHECK !== "1";

    const globalConfigPath = getGlobalConfigPath();
    const loaded = loadDaemonConfig({ env, globalConfigPath });
    const pidFile = resolveDefaultPidFilePath({ env });
    const logFile = resolveDefaultLogFilePath({ env });

    const webUiPort = sidecarMode ? resolveSidecarWebPort(env) : undefined;
    const daemon = new RpcDaemon(loaded.config, {
        watchdogMs: loaded.watchdogMs,
        subagentTtlMs: loaded.subagentTtlMs,
        env,
        globalConfig: loaded.globalConfig,
        pidFile,
        logFile,
        globalConfigPath,
        enableGlobalConfigWatch: true,
        sidecarMode,
        webUiPort,
        enableHostConfigCheck,
        onWatchdogExit: () => process.exit(0),
        onHostDisabledExit: () => process.exit(0),
        onYieldExit: () => process.exit(0)
    });

    let disposeSignals: () => void = () => {};
    let isShuttingDown = false;
    const shutdown = async () => {
        if (isShuttingDown) return;
        isShuttingDown = true;
        disposeSignals();
        await daemon.stop();
        process.exit(0);
    };

    disposeSignals = registerDaemonShutdownSignals(shutdown);

    try {
        await daemon.start();
    } catch (err) {
        disposeSignals();
        if (err instanceof DaemonAlreadyRunningError || err instanceof PluginDisabledError) {
            process.exit(0);
            return;
        }
        console.error("Failed to start RPC daemon:", err);
        process.exit(1);
    }
}

// Standalone entry execution support when launched directly
const isDirectRun = Boolean(
    process.argv[1] &&
    (process.argv[1].endsWith("daemon.js") || process.argv[1].endsWith("daemon.ts")) &&
    !process.argv[1].includes("test")
);

if (isDirectRun) {
    void runStandaloneDaemon();
}
