import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveSafeWatchDir } from "./fs-atomic.js";
import {
    CONFIG_SCHEMA,
    ConfigFingerprintTracker,
    DEFAULT_CONFIG,
    DEFAULT_SUBAGENT_TTL_MS,
    DEFAULT_WATCHDOG_TIMEOUT_MS,
    GLOBAL_PLUGIN_OVERRIDE_KEYS,
    WORKSPACE_OVERRIDE_KEYS,
    computeConfigFingerprint,
    parseConfigObject,
    parseConfigOverridesFromEnv,
    toPluginOverrides,
    toWorkspaceOverrides,
    type ConfigOverrides
} from "./config-schema.js";
import type { PluginConfig } from "./types.js";

export {
    CONFIG_SCHEMA,
    ConfigFingerprintTracker,
    GLOBAL_PLUGIN_OVERRIDE_KEYS,
    WORKSPACE_OVERRIDE_KEYS,
    computeConfigFingerprint,
    parseConfigObject,
    parseConfigOverridesFromEnv,
    toPluginOverrides,
    toWorkspaceOverrides,
    type ConfigOverrides
};

export interface LoadedDaemonConfig {
    config: PluginConfig;
    globalConfig: Partial<PluginConfig>;
    envOverrides: Partial<PluginConfig>;
    watchdogMs: number;
    subagentTtlMs: number;
}

export interface StrictConfigLoadResult {
    ok: boolean;
    missing?: boolean;
    overrides: ConfigOverrides;
}

export interface GlobalConfigWatcherOptions {
    globalConfigPath?: string;
    debounceMs?: number;
    onChange: (globalConfig: Partial<PluginConfig>) => void;
    onWarning?: (message: string) => void;
}

const DEFAULT_WATCH_DEBOUNCE_MS = 150;

function isEnoent(err: unknown): boolean {
    return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function matchesWatchedFilename(
    filename: string | Buffer | null | undefined,
    targetBasename: string
): boolean {
    if (filename === null || filename === undefined) {
        return true;
    }
    const rawName = Buffer.isBuffer(filename) ? filename.toString("utf8") : filename;
    if (!rawName) {
        return true;
    }
    const eventBase = path.basename(rawName);
    if (process.platform === "win32") {
        return eventBase.toLowerCase() === targetBasename.toLowerCase();
    }
    return eventBase === targetBasename;
}

/**
 * Returns the global user configuration file path (~/.gemini/antigravity-discord-rpc.json).
 */
export function getGlobalConfigPath(homedir: string = os.homedir()): string {
    return path.join(homedir, ".gemini", "antigravity-discord-rpc.json");
}

/**
 * Returns the workspace-scoped configuration file path (<cwd>/.agents/discord-rpc.json).
 */
export function getWorkspaceConfigPath(cwd: string): string {
    return path.join(path.resolve(cwd), ".agents", "discord-rpc.json");
}

/**
 * Reads and validates an optional JSON config file, distinguishing missing (`ENOENT`)
 * from empty, malformed, non-object, or unreadable files.
 */
export function loadConfigFileStrict(filePath: string): StrictConfigLoadResult {
    let raw: string;
    try {
        raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
    } catch (err) {
        if (isEnoent(err)) {
            return { ok: false, missing: true, overrides: {} };
        }
        return { ok: false, overrides: {} };
    }

    if (raw.trim().length === 0) {
        return { ok: false, overrides: {} };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { ok: false, overrides: {} };
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, overrides: {} };
    }

    return {
        ok: true,
        overrides: parseConfigObject(parsed)
    };
}

/**
 * Reads and validates an optional JSON config file.
 * Returns {} safely if the file does not exist, is unreadable, or contains invalid JSON.
 */
export function loadConfigFile(filePath: string): ConfigOverrides {
    return loadConfigFileStrict(filePath).overrides;
}

/**
 * Loads daemon-level configuration by merging Env Vars > Global Config > DEFAULT_CONFIG.
 */
export function loadDaemonConfig(
    options: { env?: NodeJS.ProcessEnv; globalConfigPath?: string } = {}
): LoadedDaemonConfig {
    const env = options.env ?? process.env;
    const globalPath = options.globalConfigPath ?? getGlobalConfigPath();

    const globalRaw = loadConfigFile(globalPath);
    const envRaw = parseConfigOverridesFromEnv(env);

    const globalConfig = toPluginOverrides(globalRaw);
    const envOverrides = toPluginOverrides(envRaw);

    const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        ...globalConfig,
        ...envOverrides
    };

    const watchdogSeconds = envRaw.watchdogTimeoutSeconds ?? globalRaw.watchdogTimeoutSeconds;
    const subagentTtlSeconds = envRaw.subagentTtlSeconds ?? globalRaw.subagentTtlSeconds;

    return {
        config,
        globalConfig,
        envOverrides,
        watchdogMs: watchdogSeconds !== undefined ? watchdogSeconds * 1000 : DEFAULT_WATCHDOG_TIMEOUT_MS,
        subagentTtlMs: subagentTtlSeconds !== undefined ? subagentTtlSeconds * 1000 : DEFAULT_SUBAGENT_TTL_MS
    };
}

/**
 * Resolves effective PluginConfig for a specific workspace cwd using:
 * Env Overrides > Workspace Config > Base (Global/Default) Config.
 */
export function resolveWorkspaceConfig(params: {
    baseConfig: PluginConfig;
    cwd?: string;
    envOverrides?: Partial<PluginConfig>;
    enableWorkspaceConfig?: boolean;
}): PluginConfig {
    const { baseConfig, cwd, envOverrides, enableWorkspaceConfig = true } = params;
    const workspaceRaw =
        enableWorkspaceConfig && cwd ? loadConfigFile(getWorkspaceConfigPath(cwd)) : {};
    const workspaceOverrides = toWorkspaceOverrides(workspaceRaw);

    return {
        ...baseConfig,
        ...workspaceOverrides,
        ...(envOverrides ?? {})
    };
}

/**
 * Watches the user's global config directory using `fs.watch` + canonical SHA-256 deduplication,
 * safely preserving prior valid configuration if an editor writes incomplete/malformed JSON.
 */
export class GlobalConfigWatcher {
    public readonly globalConfigPath: string;
    private readonly debounceMs: number;
    private readonly onChange: (globalConfig: Partial<PluginConfig>) => void;
    private readonly onWarning?: (message: string) => void;
    private readonly tracker = new ConfigFingerprintTracker();

    private watcher: fs.FSWatcher | null = null;
    private debounceTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(options: GlobalConfigWatcherOptions) {
        this.globalConfigPath = path.resolve(options.globalConfigPath ?? getGlobalConfigPath());
        this.debounceMs =
            typeof options.debounceMs === "number" && Number.isFinite(options.debounceMs) && options.debounceMs >= 0
                ? options.debounceMs
                : DEFAULT_WATCH_DEBOUNCE_MS;
        this.onChange = options.onChange;
        this.onWarning = options.onWarning;
    }

    public start(): void {
        if (this.watcher) {
            return;
        }

        const initial = loadConfigFileStrict(this.globalConfigPath);
        this.tracker.setBaseline(initial.ok ? toPluginOverrides(initial.overrides) : {});

        const watchDir = resolveSafeWatchDir(path.dirname(this.globalConfigPath));
        const targetBasename = path.basename(this.globalConfigPath);

        try {
            if (!fs.existsSync(watchDir)) {
                return;
            }
            const watcher = fs.watch(watchDir, { persistent: false }, (_eventType, filename) => {
                if (!matchesWatchedFilename(filename, targetBasename)) {
                    return;
                }
                this.scheduleReload();
            });
            watcher.on("error", () => {
                this.onWarning?.("Global config directory watcher encountered an error; stopping watcher.");
                this.stop();
            });
            this.watcher = watcher;
        } catch {
            // Degrade cleanly when the parent directory does not exist or cannot be watched.
        }
    }

    public stop(): void {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
        }
        if (this.watcher) {
            try {
                this.watcher.close();
            } catch {
                // Ignore close errors during teardown.
            }
            this.watcher = null;
        }
    }

    private scheduleReload(): void {
        if (!this.watcher) {
            return;
        }
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
        }
        this.debounceTimer = setTimeout(() => {
            this.debounceTimer = null;
            if (!this.watcher) {
                return;
            }
            this.handleReload();
        }, this.debounceMs);
        this.debounceTimer.unref?.();
    }

    private handleReload(): void {
        const loaded = loadConfigFileStrict(this.globalConfigPath);
        if (loaded.missing) {
            const result = this.tracker.checkAndUpdate({});
            if (result.changed) {
                this.onChange({});
            }
            return;
        }

        if (!loaded.ok) {
            this.onWarning?.(
                `Ignoring malformed or incomplete global config (${path.basename(this.globalConfigPath)}); keeping previous configuration.`
            );
            return;
        }

        const pluginOverrides = toPluginOverrides(loaded.overrides);
        const result = this.tracker.checkAndUpdate(pluginOverrides);
        if (result.changed) {
            this.onChange(pluginOverrides);
        }
    }
}
