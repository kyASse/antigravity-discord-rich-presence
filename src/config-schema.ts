import crypto from "node:crypto";

export type PrivacyProfile = "stealth" | "balanced" | "showcase";
export type TechStackIconsSetting = "auto" | boolean;
export type TechStackIconSlot = "small" | "large";

export interface PluginConfig {
    clientId: string;
    privacyMode: boolean;
    privacyProfile: PrivacyProfile;
    idleTimeoutSeconds: number;
    showRepoButton: boolean;
    techStackIcons?: TechStackIconsSetting;
    techStackIconSlot?: TechStackIconSlot;
    showBranchUrl?: boolean;
    customButtonLabel?: string;
    customButtonUrl?: string;
    webhookUrl?: string;
    notifyMinSeconds?: number;
    logEnabled?: boolean;
}

export interface ConfigOverrides extends Partial<PluginConfig> {
    watchdogTimeoutSeconds?: number;
    subagentTtlSeconds?: number;
}

export type ConfigScope = "workspace" | "global" | "daemon";
export type ConfigKey = keyof ConfigOverrides;

export interface ConfigFieldSchema<K extends ConfigKey = ConfigKey> {
    readonly key: K;
    readonly envVar: string;
    readonly scope: ConfigScope;
    readonly inPluginConfig: boolean;
    readonly defaultValue?: ConfigOverrides[K];
    readonly parseJson: (raw: unknown) => ConfigOverrides[K] | undefined;
    readonly parseEnv: (raw: string | undefined) => ConfigOverrides[K] | undefined;
}

/**
 * Parses a raw tech stack icons setting into `"auto"` or a boolean, or undefined if invalid.
 */
export function parseTechStackIcons(raw: unknown): TechStackIconsSetting | undefined {
    if (typeof raw === "boolean") {
        return raw;
    }
    if (typeof raw !== "string") {
        return undefined;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === "auto") {
        return "auto";
    }
    if (normalized === "true" || normalized === "1") {
        return true;
    }
    if (normalized === "false" || normalized === "0") {
        return false;
    }
    return undefined;
}

/**
 * Parses a raw tech stack icon slot into `"small"` or `"large"`, or undefined if invalid.
 */
export function parseTechStackIconSlot(raw: unknown): TechStackIconSlot | undefined {
    if (typeof raw !== "string") {
        return undefined;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === "small" || normalized === "large") {
        return normalized;
    }
    return undefined;
}

/**
 * Parses a raw privacy profile string into a canonical PrivacyProfile, or undefined if invalid.
 */
export function parsePrivacyProfile(raw: string | undefined): PrivacyProfile | undefined {
    if (!raw || typeof raw !== "string") {
        return undefined;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === "stealth" || normalized === "balanced" || normalized === "showcase") {
        return normalized;
    }
    return undefined;
}

/**
 * Resolves the effective PrivacyProfile from a PluginConfig, preserving backward compatibility
 * where legacy `privacyMode: true` maps to `"stealth"`.
 */
export function resolveEffectivePrivacyProfile(
    config: Pick<PluginConfig, "privacyMode" | "privacyProfile">
): PrivacyProfile {
    if (config.privacyMode === true) {
        return "stealth";
    }
    return parsePrivacyProfile(config.privacyProfile) ?? DEFAULT_CONFIG.privacyProfile;
}

function parseOptionalNonEmptyString(raw: unknown): string | undefined {
    if (typeof raw !== "string") {
        return undefined;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalBoolean(raw: unknown, allowString: boolean): boolean | undefined {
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

function parseStrictJsonBoolean(raw: unknown): boolean | undefined {
    return parseOptionalBoolean(raw, false);
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
    return parseOptionalBoolean(raw, true);
}

function parsePositiveFiniteNumber(raw: unknown): number | undefined {
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

function parsePositiveIntNumber(raw: unknown): number | undefined {
    return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

function parsePositiveIntString(raw: string | undefined): number | undefined {
    const trimmed = raw?.trim();
    if (trimmed && /^\d+$/.test(trimmed)) {
        const parsed = Number.parseInt(trimmed, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return undefined;
}

function parsePrivacyProfileFromJson(raw: unknown): PrivacyProfile | undefined {
    return typeof raw === "string" ? parsePrivacyProfile(raw) : undefined;
}

/**
 * Declarative single source of truth for all 15 plugin, workspace, and daemon config keys.
 */
export const CONFIG_SCHEMA = {
    clientId: {
        key: "clientId",
        envVar: "AGY_DISCORD_CLIENT_ID",
        scope: "daemon",
        inPluginConfig: true,
        defaultValue: "1568484776703299726",
        parseJson: parseOptionalNonEmptyString,
        parseEnv: parseOptionalNonEmptyString
    },
    watchdogTimeoutSeconds: {
        key: "watchdogTimeoutSeconds",
        envVar: "AGY_DISCORD_WATCHDOG_TIMEOUT",
        scope: "daemon",
        inPluginConfig: false,
        defaultValue: 1800,
        parseJson: parsePositiveIntNumber,
        parseEnv: parsePositiveIntString
    },
    subagentTtlSeconds: {
        key: "subagentTtlSeconds",
        envVar: "AGY_DISCORD_SUBAGENT_TTL",
        scope: "daemon",
        inPluginConfig: false,
        defaultValue: 600,
        parseJson: parsePositiveIntNumber,
        parseEnv: parsePositiveIntString
    },
    webhookUrl: {
        key: "webhookUrl",
        envVar: "AGY_DISCORD_WEBHOOK_URL",
        scope: "global",
        inPluginConfig: true,
        parseJson: parseOptionalNonEmptyString,
        parseEnv: parseOptionalNonEmptyString
    },
    logEnabled: {
        key: "logEnabled",
        envVar: "AGY_DISCORD_LOG_ENABLED",
        scope: "global",
        inPluginConfig: true,
        defaultValue: true,
        parseJson: parseStrictJsonBoolean,
        parseEnv: parseEnvBoolean
    },
    privacyProfile: {
        key: "privacyProfile",
        envVar: "AGY_DISCORD_PRIVACY_PROFILE",
        scope: "workspace",
        inPluginConfig: true,
        defaultValue: "balanced",
        parseJson: parsePrivacyProfileFromJson,
        parseEnv: parsePrivacyProfile
    },
    privacyMode: {
        key: "privacyMode",
        envVar: "AGY_DISCORD_PRIVACY_MODE",
        scope: "workspace",
        inPluginConfig: true,
        defaultValue: false,
        parseJson: parseStrictJsonBoolean,
        parseEnv: parseEnvBoolean
    },
    idleTimeoutSeconds: {
        key: "idleTimeoutSeconds",
        envVar: "AGY_DISCORD_IDLE_TIMEOUT",
        scope: "workspace",
        inPluginConfig: true,
        defaultValue: 300,
        parseJson: parsePositiveFiniteNumber,
        parseEnv: parsePositiveIntString
    },
    showRepoButton: {
        key: "showRepoButton",
        envVar: "AGY_DISCORD_SHOW_REPO_BUTTON",
        scope: "workspace",
        inPluginConfig: true,
        defaultValue: true,
        parseJson: parseStrictJsonBoolean,
        parseEnv: parseEnvBoolean
    },
    techStackIcons: {
        key: "techStackIcons",
        envVar: "AGY_DISCORD_TECH_STACK_ICONS",
        scope: "workspace",
        inPluginConfig: true,
        defaultValue: "auto",
        parseJson: parseTechStackIcons,
        parseEnv: parseTechStackIcons
    },
    techStackIconSlot: {
        key: "techStackIconSlot",
        envVar: "AGY_DISCORD_TECH_STACK_ICON_SLOT",
        scope: "workspace",
        inPluginConfig: true,
        defaultValue: "small",
        parseJson: parseTechStackIconSlot,
        parseEnv: parseTechStackIconSlot
    },
    showBranchUrl: {
        key: "showBranchUrl",
        envVar: "AGY_DISCORD_SHOW_BRANCH_URL",
        scope: "workspace",
        inPluginConfig: true,
        defaultValue: true,
        parseJson: parseStrictJsonBoolean,
        parseEnv: parseEnvBoolean
    },
    customButtonLabel: {
        key: "customButtonLabel",
        envVar: "AGY_DISCORD_CUSTOM_BUTTON_LABEL",
        scope: "workspace",
        inPluginConfig: true,
        parseJson: parseOptionalNonEmptyString,
        parseEnv: parseOptionalNonEmptyString
    },
    customButtonUrl: {
        key: "customButtonUrl",
        envVar: "AGY_DISCORD_CUSTOM_BUTTON_URL",
        scope: "workspace",
        inPluginConfig: true,
        parseJson: parseOptionalNonEmptyString,
        parseEnv: parseOptionalNonEmptyString
    },
    notifyMinSeconds: {
        key: "notifyMinSeconds",
        envVar: "AGY_DISCORD_NOTIFY_MIN_SECONDS",
        scope: "workspace",
        inPluginConfig: true,
        defaultValue: 180,
        parseJson: parsePositiveIntNumber,
        parseEnv: parsePositiveIntString
    }
} as const satisfies { readonly [K in ConfigKey]: ConfigFieldSchema<K> };

const SCHEMA_ENTRIES = Object.values(CONFIG_SCHEMA) as ReadonlyArray<ConfigFieldSchema>;

function buildDefaultConfig(): PluginConfig {
    const defaults: Record<string, unknown> = {};
    for (const entry of SCHEMA_ENTRIES) {
        if (entry.inPluginConfig && "defaultValue" in entry && entry.defaultValue !== undefined) {
            defaults[entry.key] = entry.defaultValue;
        }
    }
    return defaults as unknown as PluginConfig;
}

export const DEFAULT_CONFIG: PluginConfig = buildDefaultConfig();
export const DEFAULT_WATCHDOG_TIMEOUT_MS = CONFIG_SCHEMA.watchdogTimeoutSeconds.defaultValue * 1000;
export const DEFAULT_SUBAGENT_TTL_MS = CONFIG_SCHEMA.subagentTtlSeconds.defaultValue * 1000;

export const WORKSPACE_OVERRIDE_KEYS = SCHEMA_ENTRIES
    .filter((entry) => entry.scope === "workspace")
    .map((entry) => entry.key) as ReadonlyArray<keyof PluginConfig>;

export const GLOBAL_PLUGIN_OVERRIDE_KEYS = SCHEMA_ENTRIES
    .filter((entry) => entry.inPluginConfig)
    .map((entry) => entry.key) as ReadonlyArray<keyof PluginConfig>;

function normalizePrivacyCoupling(overrides: ConfigOverrides): void {
    if (overrides.privacyProfile !== undefined) {
        overrides.privacyMode = overrides.privacyProfile === "stealth";
    } else if (overrides.privacyMode !== undefined) {
        overrides.privacyProfile = overrides.privacyMode ? "stealth" : "balanced";
    }
}

function pickPluginKeys(
    overrides: ConfigOverrides,
    keys: ReadonlyArray<keyof PluginConfig>
): Partial<PluginConfig> {
    const result: Partial<PluginConfig> = {};
    for (const key of keys) {
        const value = overrides[key];
        if (value !== undefined) {
            (result as Record<string, unknown>)[key] = value;
        }
    }
    return result;
}

/**
 * Filters config overrides to fields allowed at the workspace (.agents/discord-rpc.json) scope.
 */
export function toWorkspaceOverrides(overrides: ConfigOverrides): Partial<PluginConfig> {
    return pickPluginKeys(overrides, WORKSPACE_OVERRIDE_KEYS);
}

/**
 * Filters config overrides to fields belonging to PluginConfig (daemon/global + workspace fields).
 */
export function toPluginOverrides(overrides: ConfigOverrides): Partial<PluginConfig> {
    return pickPluginKeys(overrides, GLOBAL_PLUGIN_OVERRIDE_KEYS);
}

/**
 * Parses and validates a raw JSON object against CONFIG_SCHEMA without discarding valid sibling fields.
 */
export function parseConfigObject(raw: unknown): ConfigOverrides {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {};
    }

    const data = raw as Record<string, unknown>;
    const overrides: ConfigOverrides = {};

    for (const entry of SCHEMA_ENTRIES) {
        const parsed = entry.parseJson(data[entry.key]);
        if (parsed !== undefined) {
            (overrides as Record<string, unknown>)[entry.key] = parsed;
        }
    }

    normalizePrivacyCoupling(overrides);
    return overrides;
}

/**
 * Extracts only explicitly and validly configured AGY_DISCORD_* overrides from an environment map.
 */
export function parseConfigOverridesFromEnv(env: NodeJS.ProcessEnv = process.env): ConfigOverrides {
    const overrides: ConfigOverrides = {};

    for (const entry of SCHEMA_ENTRIES) {
        const parsed = entry.parseEnv(env[entry.envVar]);
        if (parsed !== undefined) {
            (overrides as Record<string, unknown>)[entry.key] = parsed;
        }
    }

    normalizePrivacyCoupling(overrides);
    return overrides;
}

/**
 * Loads PluginConfig from environment variables (AGY_DISCORD_*), safely falling back
 * to DEFAULT_CONFIG values when variables are unset, empty, or invalid.
 */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PluginConfig {
    return {
        ...DEFAULT_CONFIG,
        ...toPluginOverrides(parseConfigOverridesFromEnv(env))
    };
}

/**
 * Loads watchdog timeout in milliseconds from AGY_DISCORD_WATCHDOG_TIMEOUT (specified in seconds).
 * Defaults to DEFAULT_WATCHDOG_TIMEOUT_MS (1,800,000 ms / 30 minutes).
 */
export function loadWatchdogTimeoutMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
    const seconds = CONFIG_SCHEMA.watchdogTimeoutSeconds.parseEnv(
        env[CONFIG_SCHEMA.watchdogTimeoutSeconds.envVar]
    );
    return seconds !== undefined ? seconds * 1000 : DEFAULT_WATCHDOG_TIMEOUT_MS;
}

/**
 * Loads subagent TTL in milliseconds from AGY_DISCORD_SUBAGENT_TTL (specified in seconds).
 * Defaults to DEFAULT_SUBAGENT_TTL_MS (600,000 ms / 10 minutes).
 */
export function loadSubagentTtlMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
    const seconds = CONFIG_SCHEMA.subagentTtlSeconds.parseEnv(
        env[CONFIG_SCHEMA.subagentTtlSeconds.envVar]
    );
    return seconds !== undefined ? seconds * 1000 : DEFAULT_SUBAGENT_TTL_MS;
}

function canonicalizeValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => canonicalizeValue(item));
    }
    if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort()) {
            const prop = record[key];
            if (prop !== undefined) {
                sorted[key] = canonicalizeValue(prop);
            }
        }
        return sorted;
    }
    return value;
}

/**
 * Computes a key-order-invariant canonical SHA-256 fingerprint for a config object or raw JSON string.
 * Returns `""` for empty, malformed, or non-object inputs.
 */
export function computeConfigFingerprint(objOrRaw: unknown): string {
    if (objOrRaw === undefined || objOrRaw === null) {
        return "";
    }

    let target: unknown = objOrRaw;
    if (typeof objOrRaw === "string") {
        const trimmed = objOrRaw.replace(/^\uFEFF/, "").trim();
        if (trimmed.length === 0) {
            return "";
        }
        try {
            target = JSON.parse(trimmed);
        } catch {
            return "";
        }
    }

    if (target === null || typeof target !== "object" || Array.isArray(target)) {
        return "";
    }

    try {
        const serialized = JSON.stringify(canonicalizeValue(target));
        if (typeof serialized !== "string") {
            return "";
        }
        return crypto.createHash("sha256").update(serialized, "utf8").digest("hex");
    } catch {
        return "";
    }
}

/**
 * Tracks canonical config fingerprints across external hot-reloads and local self-writes.
 */
export class ConfigFingerprintTracker {
    private _lastKnownHash = "";
    private _selfWrittenHash = "";

    constructor(initialObjOrRaw?: unknown) {
        if (initialObjOrRaw !== undefined) {
            this._lastKnownHash = computeConfigFingerprint(initialObjOrRaw);
        }
    }

    public get lastHash(): string {
        return this._lastKnownHash;
    }

    public get selfHash(): string {
        return this._selfWrittenHash;
    }

    public setBaseline(objOrRaw: unknown): string {
        const hash = computeConfigFingerprint(objOrRaw);
        this._lastKnownHash = hash;
        this._selfWrittenHash = "";
        return hash;
    }

    public markSelfWrite(objOrRaw: unknown): string {
        const hash = computeConfigFingerprint(objOrRaw);
        if (hash) {
            this._selfWrittenHash = hash;
            this._lastKnownHash = hash;
        }
        return hash;
    }

    public checkAndUpdate(objOrRaw: unknown): { changed: boolean; hash: string; isSelfWrite: boolean } {
        const hash = computeConfigFingerprint(objOrRaw);
        if (!hash) {
            return { changed: false, hash: "", isSelfWrite: false };
        }
        if (this._selfWrittenHash && hash === this._selfWrittenHash) {
            this._selfWrittenHash = "";
            this._lastKnownHash = hash;
            return { changed: false, hash, isSelfWrite: true };
        }
        this._selfWrittenHash = "";
        if (hash === this._lastKnownHash) {
            return { changed: false, hash, isSelfWrite: false };
        }
        this._lastKnownHash = hash;
        return { changed: true, hash, isSelfWrite: false };
    }
}
