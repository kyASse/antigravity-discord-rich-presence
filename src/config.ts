import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    DEFAULT_CONFIG,
    DEFAULT_SUBAGENT_TTL_MS,
    parsePrivacyProfile,
    parseTechStackIcons,
    parseTechStackIconSlot,
    type PluginConfig
} from "./types.js";

const DEFAULT_WATCHDOG_TIMEOUT_MS = 1_800_000;

export interface ConfigOverrides extends Partial<PluginConfig> {
    watchdogTimeoutSeconds?: number;
    subagentTtlSeconds?: number;
}

export interface LoadedDaemonConfig {
    config: PluginConfig;
    globalConfig: Partial<PluginConfig>;
    envOverrides: Partial<PluginConfig>;
    watchdogMs: number;
    subagentTtlMs: number;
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

function normalizePrivacyLayer(
    target: ConfigOverrides,
    rawProfile: unknown,
    rawPrivacyMode: unknown
): void {
    const profile = typeof rawProfile === "string" ? parsePrivacyProfile(rawProfile) : undefined;
    if (profile) {
        target.privacyProfile = profile;
        target.privacyMode = profile === "stealth";
        return;
    }

    if (typeof rawPrivacyMode === "boolean") {
        target.privacyMode = rawPrivacyMode;
        target.privacyProfile = rawPrivacyMode ? "stealth" : "balanced";
    }
}

function parseOptionalBoolean(raw: unknown, allowString = true): boolean | undefined {
    if (typeof raw === "boolean") {
        return raw;
    }
    if (!allowString || typeof raw !== "string") {
        return undefined;
    }
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "true" || trimmed === "1") {
        return true;
    }
    if (trimmed === "false" || trimmed === "0") {
        return false;
    }
    return undefined;
}

function parseOptionalNonEmptyString(raw: unknown): string | undefined {
    if (typeof raw !== "string") {
        return undefined;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
    const trimmed = raw?.trim();
    if (trimmed && /^\d+$/.test(trimmed)) {
        const parsed = Number.parseInt(trimmed, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return undefined;
}

interface RawPluginOverrideFields {
    clientId?: unknown;
    privacyProfile?: unknown;
    privacyMode?: unknown;
    showRepoButton?: unknown;
    techStackIcons?: unknown;
    techStackIconSlot?: unknown;
    showBranchUrl?: unknown;
    customButtonLabel?: unknown;
    customButtonUrl?: unknown;
    webhookUrl?: unknown;
}

function assignCommonPluginOverrides(
    target: ConfigOverrides,
    raw: RawPluginOverrideFields,
    allowStringBooleans: boolean
): void {
    const clientId = parseOptionalNonEmptyString(raw.clientId);
    if (clientId !== undefined) {
        target.clientId = clientId;
    }

    normalizePrivacyLayer(
        target,
        raw.privacyProfile,
        parseOptionalBoolean(raw.privacyMode, allowStringBooleans)
    );

    const showRepoButton = parseOptionalBoolean(raw.showRepoButton, allowStringBooleans);
    if (showRepoButton !== undefined) {
        target.showRepoButton = showRepoButton;
    }

    const techStackIcons = parseTechStackIcons(raw.techStackIcons);
    if (techStackIcons !== undefined) {
        target.techStackIcons = techStackIcons;
    }

    const techStackIconSlot = parseTechStackIconSlot(raw.techStackIconSlot);
    if (techStackIconSlot !== undefined) {
        target.techStackIconSlot = techStackIconSlot;
    }

    const showBranchUrl = parseOptionalBoolean(raw.showBranchUrl, allowStringBooleans);
    if (showBranchUrl !== undefined) {
        target.showBranchUrl = showBranchUrl;
    }

    const customButtonLabel = parseOptionalNonEmptyString(raw.customButtonLabel);
    if (customButtonLabel !== undefined) {
        target.customButtonLabel = customButtonLabel;
    }

    const customButtonUrl = parseOptionalNonEmptyString(raw.customButtonUrl);
    if (customButtonUrl !== undefined) {
        target.customButtonUrl = customButtonUrl;
    }

    const webhookUrl = parseOptionalNonEmptyString(raw.webhookUrl);
    if (webhookUrl !== undefined) {
        target.webhookUrl = webhookUrl;
    }
}

/**
 * Reads and validates an optional JSON config file.
 * Returns {} safely if the file does not exist, is unreadable, or contains invalid JSON.
 */
export function loadConfigFile(filePath: string): ConfigOverrides {
    try {
        const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return {};
        }

        const data = parsed as Record<string, unknown>;
        const overrides: ConfigOverrides = {};

        assignCommonPluginOverrides(overrides, data, false);

        if (
            typeof data.idleTimeoutSeconds === "number" &&
            Number.isFinite(data.idleTimeoutSeconds) &&
            data.idleTimeoutSeconds > 0
        ) {
            overrides.idleTimeoutSeconds = data.idleTimeoutSeconds;
        }

        if (
            typeof data.watchdogTimeoutSeconds === "number" &&
            Number.isInteger(data.watchdogTimeoutSeconds) &&
            data.watchdogTimeoutSeconds > 0
        ) {
            overrides.watchdogTimeoutSeconds = data.watchdogTimeoutSeconds;
        }

        if (
            typeof data.subagentTtlSeconds === "number" &&
            Number.isInteger(data.subagentTtlSeconds) &&
            data.subagentTtlSeconds > 0
        ) {
            overrides.subagentTtlSeconds = data.subagentTtlSeconds;
        }

        if (
            typeof data.notifyMinSeconds === "number" &&
            Number.isInteger(data.notifyMinSeconds) &&
            data.notifyMinSeconds > 0
        ) {
            overrides.notifyMinSeconds = data.notifyMinSeconds;
        }

        return overrides;
    } catch {
        return {};
    }
}

/**
 * Extracts only explicitly and validly configured AGY_DISCORD_* overrides from an environment map.
 */
export function parseConfigOverridesFromEnv(env: NodeJS.ProcessEnv = process.env): ConfigOverrides {
    const overrides: ConfigOverrides = {};

    assignCommonPluginOverrides(
        overrides,
        {
            clientId: env.AGY_DISCORD_CLIENT_ID,
            privacyProfile: env.AGY_DISCORD_PRIVACY_PROFILE,
            privacyMode: env.AGY_DISCORD_PRIVACY_MODE,
            showRepoButton: env.AGY_DISCORD_SHOW_REPO_BUTTON,
            techStackIcons: env.AGY_DISCORD_TECH_STACK_ICONS,
            techStackIconSlot: env.AGY_DISCORD_TECH_STACK_ICON_SLOT,
            showBranchUrl: env.AGY_DISCORD_SHOW_BRANCH_URL,
            customButtonLabel: env.AGY_DISCORD_CUSTOM_BUTTON_LABEL,
            customButtonUrl: env.AGY_DISCORD_CUSTOM_BUTTON_URL,
            webhookUrl: env.AGY_DISCORD_WEBHOOK_URL
        },
        true
    );

    const idleTimeoutSeconds = parseOptionalPositiveInt(env.AGY_DISCORD_IDLE_TIMEOUT);
    if (idleTimeoutSeconds !== undefined) {
        overrides.idleTimeoutSeconds = idleTimeoutSeconds;
    }

    const watchdogTimeoutSeconds = parseOptionalPositiveInt(env.AGY_DISCORD_WATCHDOG_TIMEOUT);
    if (watchdogTimeoutSeconds !== undefined) {
        overrides.watchdogTimeoutSeconds = watchdogTimeoutSeconds;
    }

    const subagentTtlSeconds = parseOptionalPositiveInt(env.AGY_DISCORD_SUBAGENT_TTL);
    if (subagentTtlSeconds !== undefined) {
        overrides.subagentTtlSeconds = subagentTtlSeconds;
    }

    const notifyMinSeconds = parseOptionalPositiveInt(env.AGY_DISCORD_NOTIFY_MIN_SECONDS);
    if (notifyMinSeconds !== undefined) {
        overrides.notifyMinSeconds = notifyMinSeconds;
    }

    return overrides;
}

const WORKSPACE_OVERRIDE_KEYS = [
    "privacyProfile",
    "privacyMode",
    "idleTimeoutSeconds",
    "showRepoButton",
    "techStackIcons",
    "techStackIconSlot",
    "showBranchUrl",
    "customButtonLabel",
    "customButtonUrl",
    "notifyMinSeconds"
] as const;

/**
 * Filters config overrides to fields allowed at the workspace (.agents/discord-rpc.json) scope.
 */
export function toWorkspaceOverrides(overrides: ConfigOverrides): Partial<PluginConfig> {
    const result: Partial<PluginConfig> = {};
    for (const key of WORKSPACE_OVERRIDE_KEYS) {
        const value = overrides[key];
        if (value !== undefined) {
            (result as Record<string, unknown>)[key] = value;
        }
    }
    return result;
}

export function toPluginOverrides(overrides: ConfigOverrides): Partial<PluginConfig> {
    const result = toWorkspaceOverrides(overrides);
    if (overrides.clientId !== undefined) {
        result.clientId = overrides.clientId;
    }
    if (overrides.webhookUrl !== undefined) {
        result.webhookUrl = overrides.webhookUrl;
    }
    return result;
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
