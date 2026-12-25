export {
    DEFAULT_CONFIG,
    DEFAULT_SUBAGENT_TTL_MS,
    DEFAULT_WATCHDOG_TIMEOUT_MS,
    loadConfigFromEnv,
    loadSubagentTtlMsFromEnv,
    loadWatchdogTimeoutMsFromEnv,
    parsePrivacyProfile,
    parseTechStackIconSlot,
    parseTechStackIcons,
    resolveEffectivePrivacyProfile,
    type PluginConfig,
    type PrivacyProfile,
    type TechStackIconSlot,
    type TechStackIconsSetting
} from "./config-schema.js";

import type { PluginConfig, PrivacyProfile } from "./config-schema.js";

export interface HookPayload {
    event: string;
    conversationId?: string;
    isSubagent?: boolean;
    toolName?: string;
    toolArgs?: Record<string, unknown>;
    terminationReason?: string;
    cwd?: string;
}

export enum PresenceStatus {
    THINKING = "THINKING",
    EXECUTING_TOOL = "EXECUTING_TOOL",
    WAITING_REVIEW = "WAITING_REVIEW",
    IDLE = "IDLE",
    STOPPED = "STOPPED"
}

export interface PresenceActivity {
    details?: string;
    state?: string;
    startTimestamp?: number;
    largeImageKey?: string;
    largeImageText?: string;
    smallImageKey?: string;
    smallImageText?: string;
    buttons?: Array<{ label: string; url: string }>;
    party?: { id: string; size: [number, number] };
}

export interface CompletedTurnSummary {
    workspaceKey: string;
    privacyProfile: PrivacyProfile;
    durationSeconds: number;
    toolCalls: number;
    peakAgents: number;
    completedAt: number;
    repoName?: string;
    branch?: string;
    repoUrl?: string;
    webhookUrl?: string;
}

export interface IpcQueryPayload {
    __query: "status";
}

export interface IpcCommandPayload {
    __command: "yield_to_sidecar";
}

export type ConfigScopeTarget = "global" | "workspace";

export interface WebhookStatusSummary {
    configured: boolean;
    host?: string;
}

export interface BreakerHealthSummary {
    open: boolean;
    failCount: number;
    remainingMs: number;
}

export interface WorkspaceSummaryItem {
    key: string;
    name: string;
    displayPath: string;
    branch?: string;
    status: PresenceStatus;
    activeSubagents: number;
    effectivePrivacyProfile: PrivacyProfile;
    hasWorkspaceConfig: boolean;
    workspaceOverrides: Partial<PluginConfig>;
    gitBreaker: BreakerHealthSummary;
}

export interface StateStatusSnapshot {
    status: PresenceStatus;
    activeWorkspaces: number;
    activeSubagents: number;
    activeWorkspaceName?: string;
    effectivePrivacyProfile: PrivacyProfile;
    currentDetails?: string;
    currentState?: string;
}

export interface DaemonStatusSnapshot extends StateStatusSnapshot {
    version: string;
    pid: number;
    uptimeSeconds: number;
    sidecarMode: boolean;
    discordConnected: boolean;
    reconnectAttempt: number;
    ipcPath: string;
    logEnabled: boolean;
    webhookConfigured: boolean;
    connectedPipe?: string;
    webUiEnabled?: boolean;
}

export interface ControlCenterStateSnapshot {
    daemon: DaemonStatusSnapshot;
    preview: PresenceActivity | null;
    workspaces: WorkspaceSummaryItem[];
    globalConfig: Partial<PluginConfig>;
    effectiveConfig: Partial<PluginConfig>;
    envOverriddenKeys: string[];
    webhook: WebhookStatusSummary;
    webhookBreakers: Array<{ id: string; open: boolean; failCount: number; remainingMs: number }>;
}

export interface ConfigSaveRequest {
    scope: ConfigScopeTarget;
    workspaceKey?: string;
    updates: Record<string, unknown>;
    removeKeys?: string[];
}

/**
 * Encodes an initial HookPayload into a base64-encoded JSON string for safe transmission via env vars.
 */
export function encodeInitialPayload(payload: HookPayload): string {
    return Buffer.from(JSON.stringify(payload), "utf-8").toString("base64");
}

/**
 * Defensively decodes a base64-encoded initial HookPayload string.
 * Returns null if raw is undefined, invalid base64/JSON, or missing required 'event' string property.
 */
export function decodeInitialPayload(raw: string | undefined): HookPayload | null {
    if (!raw || typeof raw !== "string") {
        return null;
    }
    try {
        const decoded = Buffer.from(raw, "base64").toString("utf-8");
        const parsed = JSON.parse(decoded);
        if (parsed && typeof parsed === "object" && typeof parsed.event === "string") {
            return parsed as HookPayload;
        }
        return null;
    } catch {
        return null;
    }
}
