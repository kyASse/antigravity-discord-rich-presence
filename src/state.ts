import crypto from "node:crypto";
import path from "node:path";
import {
    PresenceStatus,
    DEFAULT_CONFIG,
    DEFAULT_SUBAGENT_TTL_MS,
    resolveEffectivePrivacyProfile,
    type BreakerHealthSummary,
    type CompletedTurnSummary,
    type HookPayload,
    type PresenceActivity,
    type PluginConfig,
    type PrivacyProfile,
    type StateStatusSnapshot,
    type WorkspaceSummaryItem
} from "./types.js";
import {
    getWorkspaceConfigPath,
    loadConfigFile,
    loadConfigFileStrict,
    parseConfigOverridesFromEnv,
    toPluginOverrides,
    toWorkspaceOverrides
} from "./config.js";
import {
    isSensitiveFilename,
    mapToolToAction,
    sanitizeHomeDirPaths,
    truncateRpcText,
    validateRpcButtonUrl
} from "./sanitizer.js";
import { buildBranchUrl, getGitInfoWithMeta, type GitInfo } from "./git.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import {
    detectTechStackFromFilePath,
    detectWorkspaceTechStack,
    extractToolFilePath,
    shouldUseTechStackIcons,
    type TechStackInfo
} from "./techstack.js";

export const DEFAULT_WORKSPACE_KEY = "__default__";

export function normalizeWorkspaceKey(cwd: string): string {
    const resolved = path.resolve(cwd);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Converts an internal normalized workspace key into a stable, opaque public identifier
 * safe for HTTP Control Center snapshots. Keeps DEFAULT_WORKSPACE_KEY unchanged.
 */
export function toPublicWorkspaceId(internalKey: string): string {
    if (internalKey === DEFAULT_WORKSPACE_KEY) {
        return DEFAULT_WORKSPACE_KEY;
    }
    const digest = crypto.createHash("sha256").update(internalKey, "utf8").digest("hex");
    return `ws_${digest.slice(0, 16)}`;
}

export interface PresenceStateMachineOptions {
    subagentTtlMs?: number;
    now?: () => number;
    env?: NodeJS.ProcessEnv;
    globalConfig?: Partial<PluginConfig>;
    enableWorkspaceConfig?: boolean;
    configCacheTtlMs?: number;
    techStackCacheTtlMs?: number;
    gitProbe?: typeof getGitInfoWithMeta;
    onGitCircuitOpen?: (workspaceKey: string) => void;
    onTurnCompleted?: (summary: CompletedTurnSummary) => void;
}

interface SessionState {
    conversationId: string;
    workspaceKey: string;
    isSubagent: boolean;
    status: PresenceStatus;
    toolName?: string;
    toolArgs?: Record<string, unknown>;
    updatedAt: number;
}

interface WorkspaceContext {
    key: string;
    cwd: string;
    gitInfo?: GitInfo;
    gitBreaker: CircuitBreaker;
    lastGitFetchTime: number;
    workspaceOverrides?: Partial<PluginConfig>;
    lastConfigFetchTime: number;
    workspaceTechStack?: TechStackInfo;
    lastTechStackFetchTime: number;
    startTimestamp?: number;
    peakActiveAgents: number;
    turnStartedAt?: number;
    turnToolCount: number;
    turnPeakAgents: number;
    updatedAt: number;
}

const STATUS_PRIORITY: Record<PresenceStatus, number> = {
    [PresenceStatus.EXECUTING_TOOL]: 4,
    [PresenceStatus.THINKING]: 3,
    [PresenceStatus.WAITING_REVIEW]: 2,
    [PresenceStatus.IDLE]: 1,
    [PresenceStatus.STOPPED]: 0
};

/**
 * Manages agent lifecycle presence states, workspace isolation, subagent arbitration,
 * idle timeouts, and Discord Rich Presence formatting.
 */
export class PresenceStateMachine {
    public readonly config: PluginConfig;
    private baseConfig: PluginConfig;
    private globalOverrides: Partial<PluginConfig>;
    private readonly envOverrides: Partial<PluginConfig>;
    private readonly enableWorkspaceConfig: boolean;
    private readonly configCacheTtlMs: number;
    private readonly techStackCacheTtlMs: number;
    private readonly subagentTtlMs: number;
    private readonly now: () => number;
    private readonly gitProbe: typeof getGitInfoWithMeta;
    private readonly onGitCircuitOpen?: (workspaceKey: string) => void;
    private readonly onTurnCompleted?: (summary: CompletedTurnSummary) => void;
    private readonly sessions = new Map<string, SessionState>();
    private readonly workspaces = new Map<string, WorkspaceContext>();

    private readonly largeImageKey = "antigravity";
    private readonly largeImageText = "Antigravity";

    constructor(config: PluginConfig = DEFAULT_CONFIG, options: PresenceStateMachineOptions = {}) {
        this.globalOverrides = options.globalConfig
            ? { ...toPluginOverrides(options.globalConfig) }
            : {};
        this.baseConfig = options.globalConfig
            ? { ...DEFAULT_CONFIG, clientId: config.clientId, ...options.globalConfig }
            : { ...config };
        this.envOverrides = options.env
            ? toPluginOverrides(parseConfigOverridesFromEnv(options.env))
            : {};
        this.config = { ...this.baseConfig, ...this.envOverrides };
        this.enableWorkspaceConfig = options.enableWorkspaceConfig ?? true;
        this.configCacheTtlMs = options.configCacheTtlMs ?? 5000;
        this.techStackCacheTtlMs = options.techStackCacheTtlMs ?? 30_000;
        this.subagentTtlMs = options.subagentTtlMs ?? DEFAULT_SUBAGENT_TTL_MS;
        this.now = options.now ?? (() => Date.now());
        this.gitProbe = options.gitProbe ?? getGitInfoWithMeta;
        this.onGitCircuitOpen = options.onGitCircuitOpen;
        this.onTurnCompleted = options.onTurnCompleted;
    }

    /**
     * Hot-reloads global plugin configuration in-place while preserving startup `clientId`,
     * object reference stability on `this.config`, and precedence for env and workspace overrides.
     */
    public updateGlobalConfig(newGlobalConfig: Partial<PluginConfig>): PresenceActivity | null {
        const nextOverrides = toPluginOverrides(newGlobalConfig);
        if (nextOverrides.privacyProfile !== undefined) {
            nextOverrides.privacyMode = nextOverrides.privacyProfile === "stealth";
        } else if (nextOverrides.privacyMode !== undefined) {
            nextOverrides.privacyProfile = nextOverrides.privacyMode ? "stealth" : "balanced";
        }

        const startupClientId = this.baseConfig.clientId;
        this.globalOverrides = { ...nextOverrides };
        this.baseConfig = {
            ...DEFAULT_CONFIG,
            ...nextOverrides,
            clientId: startupClientId
        };

        const nextConfig: PluginConfig = {
            ...this.baseConfig,
            ...this.envOverrides
        };
        for (const key of Object.keys(this.config) as Array<keyof PluginConfig>) {
            if (!(key in nextConfig)) {
                delete this.config[key];
            }
        }
        Object.assign(this.config, nextConfig);

        this.pruneStaleSubagents(this.now());
        return this.buildActivity();
    }

    private getWorkspaceStatus(workspaceKey: string): PresenceStatus {
        let bestStatus = PresenceStatus.STOPPED;
        let bestPriority = STATUS_PRIORITY[PresenceStatus.STOPPED];

        for (const session of this.sessions.values()) {
            if (session.workspaceKey !== workspaceKey) continue;
            const priority = STATUS_PRIORITY[session.status];
            if (priority > bestPriority) {
                bestPriority = priority;
                bestStatus = session.status;
            }
        }

        return bestStatus;
    }

    private hasActiveNonSubagentSession(workspaceKey: string): boolean {
        for (const session of this.sessions.values()) {
            if (
                session.workspaceKey === workspaceKey &&
                !session.isSubagent &&
                session.status !== PresenceStatus.STOPPED
            ) {
                return true;
            }
        }
        return false;
    }

    /**
     * Selects the active workspace with highest status precedence,
     * tie-broken by most recent workspace update timestamp.
     * Skips DEFAULT_WORKSPACE_KEY when a non-default workspace is active and
     * DEFAULT_WORKSPACE_KEY has no active primary (non-subagent) session.
     */
    private getWinningWorkspace(): { workspace: WorkspaceContext; status: PresenceStatus } | null {
        let hasActiveNonDefault = false;
        for (const workspace of this.workspaces.values()) {
            if (
                workspace.key !== DEFAULT_WORKSPACE_KEY &&
                this.getWorkspaceStatus(workspace.key) !== PresenceStatus.STOPPED
            ) {
                hasActiveNonDefault = true;
                break;
            }
        }

        const skipDefaultWorkspace =
            hasActiveNonDefault && !this.hasActiveNonSubagentSession(DEFAULT_WORKSPACE_KEY);

        let bestWorkspace: WorkspaceContext | null = null;
        let bestStatus = PresenceStatus.STOPPED;
        let bestPriority = STATUS_PRIORITY[PresenceStatus.STOPPED];
        let bestUpdatedAt = -1;

        for (const workspace of this.workspaces.values()) {
            if (workspace.key === DEFAULT_WORKSPACE_KEY && skipDefaultWorkspace) continue;

            const status = this.getWorkspaceStatus(workspace.key);
            if (status === PresenceStatus.STOPPED) continue;

            const priority = STATUS_PRIORITY[status];
            if (
                priority > bestPriority ||
                (priority === bestPriority && workspace.updatedAt >= bestUpdatedAt)
            ) {
                bestWorkspace = workspace;
                bestStatus = status;
                bestPriority = priority;
                bestUpdatedAt = workspace.updatedAt;
            }
        }

        if (!bestWorkspace) {
            return null;
        }

        return { workspace: bestWorkspace, status: bestStatus };
    }

    /**
     * Prunes orphaned subagent sessions whose last activity exceeded subagentTtlMs.
     * Resets workspace timer/peak metrics if pruning leaves a workspace STOPPED.
     */
    public pruneStaleSubagents(now: number = this.now()): number {
        let prunedCount = 0;
        const affectedWorkspaces = new Set<string>();

        for (const [id, session] of this.sessions.entries()) {
            if (session.isSubagent && now - session.updatedAt >= this.subagentTtlMs) {
                this.sessions.delete(id);
                affectedWorkspaces.add(session.workspaceKey);
                prunedCount++;
            }
        }

        for (const workspaceKey of affectedWorkspaces) {
            const ws = this.workspaces.get(workspaceKey);
            if (ws) {
                this.syncWorkspaceLifecycle(ws, now);
            }
        }

        return prunedCount;
    }

    private resetTurnMetrics(ws: WorkspaceContext): void {
        ws.turnStartedAt = undefined;
        ws.turnToolCount = 0;
        ws.turnPeakAgents = 0;
    }

    private ensureTurnStarted(ws: WorkspaceContext, now: number): void {
        if (ws.turnStartedAt === undefined) {
            ws.turnStartedAt = now;
            ws.turnToolCount = 0;
            ws.turnPeakAgents = 0;
        }
    }

    private syncWorkspaceLifecycle(ws: WorkspaceContext, now: number = this.now()): void {
        const wsStatus = this.getWorkspaceStatus(ws.key);
        if (wsStatus === PresenceStatus.STOPPED) {
            ws.startTimestamp = undefined;
            ws.peakActiveAgents = 0;
            this.resetTurnMetrics(ws);
            return;
        }

        if (
            this.countActiveSubagents(ws.key) === 0 ||
            (wsStatus !== PresenceStatus.THINKING && wsStatus !== PresenceStatus.EXECUTING_TOOL)
        ) {
            ws.peakActiveAgents = 0;
        }

        if (wsStatus === PresenceStatus.WAITING_REVIEW && ws.turnStartedAt !== undefined) {
            const durationSeconds = Math.max(0, Math.floor((now - ws.turnStartedAt) / 1000));
            const toolCalls = ws.turnToolCount;
            const peakAgents = ws.turnPeakAgents;

            this.resetTurnMetrics(ws);

            if (!this.onTurnCompleted) {
                return;
            }

            const effectiveConfig = this.getEffectiveConfig(ws, now);
            const minSeconds = effectiveConfig.notifyMinSeconds ?? DEFAULT_CONFIG.notifyMinSeconds ?? 180;

            if (durationSeconds >= minSeconds) {
                const privacyProfile = resolveEffectivePrivacyProfile(effectiveConfig);
                const summary: CompletedTurnSummary = {
                    workspaceKey: ws.key,
                    privacyProfile,
                    durationSeconds,
                    toolCalls,
                    peakAgents,
                    completedAt: now,
                    webhookUrl: effectiveConfig.webhookUrl
                };

                if (privacyProfile !== "stealth") {
                    summary.repoName =
                        ws.gitInfo?.repoName || (ws.cwd ? path.basename(ws.cwd) : undefined);
                    summary.branch = ws.gitInfo?.branch;
                    summary.repoUrl = this.resolveRepoButtonUrl(ws, effectiveConfig)?.url;
                }

                try {
                    this.onTurnCompleted(summary);
                } catch {
                    // Ignore listener errors so state transitions and RPC updates remain resilient
                }
            }
        }
    }

    /**
     * Returns milliseconds until the next active subagent expires, or null if none exist.
     */
    public getNextSubagentExpiryMs(now: number = this.now()): number | null {
        let minRemaining: number | null = null;

        for (const session of this.sessions.values()) {
            if (!session.isSubagent) continue;
            const remaining = Math.max(1, this.subagentTtlMs - (now - session.updatedAt));
            if (minRemaining === null || remaining < minRemaining) {
                minRemaining = remaining;
            }
        }

        return minRemaining;
    }

    /**
     * Determines the overall presence status across all tracked workspaces based on precedence:
     * EXECUTING_TOOL > THINKING > WAITING_REVIEW > IDLE > STOPPED
     */
    public getCurrentStatus(): PresenceStatus {
        this.pruneStaleSubagents(this.now());
        return this.getWinningWorkspace()?.status ?? PresenceStatus.STOPPED;
    }

    private countActiveSubagents(workspaceKey?: string): number {
        let count = 0;
        for (const session of this.sessions.values()) {
            if (
                session.isSubagent &&
                (session.status === PresenceStatus.THINKING ||
                    session.status === PresenceStatus.EXECUTING_TOOL)
            ) {
                if (
                    workspaceKey === undefined ||
                    session.workspaceKey === workspaceKey ||
                    (workspaceKey !== DEFAULT_WORKSPACE_KEY &&
                        session.workspaceKey === DEFAULT_WORKSPACE_KEY)
                ) {
                    count++;
                }
            }
        }
        return count;
    }

    /**
     * Returns the count of currently active subagents (actively thinking or running tools).
     * When workspaceKey is provided, scopes to that workspace (plus unassigned default subagents).
     */
    public getActiveSubagentsCount(workspaceKey?: string): number {
        this.pruneStaleSubagents(this.now());
        return this.countActiveSubagents(workspaceKey);
    }

    /**
     * Handles incoming Antigravity lifecycle hooks, updates workspace and session registries,
     * performs workspace and subagent arbitration, and generates updated presence activity.
     */
    public async handleHook(payload: HookPayload): Promise<PresenceActivity | null> {
        const convId = payload.conversationId || "default";
        const now = this.now();
        this.pruneStaleSubagents(now);

        let session = this.sessions.get(convId);
        const trimmedCwd = payload.cwd?.trim();
        let resolvedCwd: string | undefined;
        let targetWorkspaceKey: string;

        if (trimmedCwd) {
            resolvedCwd = path.resolve(trimmedCwd);
            targetWorkspaceKey = normalizeWorkspaceKey(resolvedCwd);
        } else if (session) {
            targetWorkspaceKey = session.workspaceKey;
        } else {
            targetWorkspaceKey = DEFAULT_WORKSPACE_KEY;
        }

        let workspace = this.workspaces.get(targetWorkspaceKey);
        if (!workspace) {
            workspace = {
                key: targetWorkspaceKey,
                cwd: resolvedCwd ?? process.cwd(),
                gitBreaker: new CircuitBreaker({ now: this.now }),
                lastGitFetchTime: 0,
                lastConfigFetchTime: 0,
                lastTechStackFetchTime: 0,
                peakActiveAgents: 0,
                turnToolCount: 0,
                turnPeakAgents: 0,
                updatedAt: now
            };
            this.workspaces.set(targetWorkspaceKey, workspace);
        } else {
            if (resolvedCwd) {
                workspace.cwd = resolvedCwd;
            }
            workspace.updatedAt = now;
        }

        // Cache git metadata for 5 seconds per workspace independently, protected by per-workspace circuit breaker
        if (
            (!workspace.gitInfo || now - workspace.lastGitFetchTime > 5000) &&
            workspace.gitBreaker.canAttempt()
        ) {
            const wasOpen = workspace.gitBreaker.getSnapshot().open;
            try {
                const result = await this.gitProbe(workspace.cwd);
                if (result.timedOut) {
                    workspace.gitBreaker.recordFailure("git_timeout");
                } else {
                    workspace.gitBreaker.recordSuccess();
                    workspace.gitInfo = result.info;
                }
            } catch {
                if (!workspace.gitInfo) {
                    workspace.gitInfo = {};
                }
            }
            workspace.lastGitFetchTime = now;

            if (!wasOpen && workspace.gitBreaker.getSnapshot().open) {
                try {
                    this.onGitCircuitOpen?.(workspace.key);
                } catch {
                    // Ignore listener errors so hook processing remains resilient
                }
            }
        }

        session = this.sessions.get(convId);
        if (!trimmedCwd && session) {
            targetWorkspaceKey = session.workspaceKey;
            workspace = this.workspaces.get(targetWorkspaceKey) ?? workspace;
        }
        if (!session) {
            session = {
                conversationId: convId,
                workspaceKey: targetWorkspaceKey,
                isSubagent: payload.isSubagent ?? false,
                status: PresenceStatus.STOPPED,
                updatedAt: now
            };
            this.sessions.set(convId, session);
        } else {
            session.workspaceKey = targetWorkspaceKey;
            if (payload.isSubagent !== undefined) {
                session.isSubagent = payload.isSubagent;
            }
        }
        session.updatedAt = now;

        switch (payload.event) {
            case "SessionStart": {
                session.status = PresenceStatus.THINKING;
                session.toolName = undefined;
                session.toolArgs = undefined;
                if (!workspace.startTimestamp) {
                    workspace.startTimestamp = now;
                }
                break;
            }

            case "PreInvocation": {
                session.status = PresenceStatus.THINKING;
                session.toolName = undefined;
                session.toolArgs = undefined;
                if (!workspace.startTimestamp) {
                    workspace.startTimestamp = now;
                }
                this.ensureTurnStarted(workspace, now);
                break;
            }

            case "PreToolUse": {
                session.status = PresenceStatus.EXECUTING_TOOL;
                session.toolName = payload.toolName;
                session.toolArgs = payload.toolArgs;
                if (!workspace.startTimestamp) {
                    workspace.startTimestamp = now;
                }
                this.ensureTurnStarted(workspace, now);
                workspace.turnToolCount += 1;
                break;
            }

            case "PostToolUse": {
                session.status = PresenceStatus.THINKING;
                session.toolName = undefined;
                session.toolArgs = undefined;
                break;
            }

            case "PostInvocation": {
                if (session.status !== PresenceStatus.EXECUTING_TOOL) {
                    if (session.isSubagent) {
                        session.status = PresenceStatus.STOPPED;
                    } else {
                        session.status = PresenceStatus.WAITING_REVIEW;
                    }
                }
                break;
            }

            case "Stop": {
                if (payload.terminationReason === "NO_TOOL_CALL") {
                    if (session.isSubagent) {
                        // Subagent completes its autonomous turn
                        session.status = PresenceStatus.STOPPED;
                    } else {
                        // Normal primary agent turn end -> waiting for user review
                        session.status = PresenceStatus.WAITING_REVIEW;
                    }
                } else {
                    // Explicit cancellation or abnormal session termination scoped to workspace
                    if (!session.isSubagent) {
                        for (const s of this.sessions.values()) {
                            if (s.workspaceKey === targetWorkspaceKey) {
                                s.status = PresenceStatus.STOPPED;
                            }
                        }
                    } else {
                        session.status = PresenceStatus.STOPPED;
                    }
                }
                break;
            }

            case "SessionEnd": {
                for (const s of this.sessions.values()) {
                    if (s.workspaceKey === targetWorkspaceKey) {
                        s.status = PresenceStatus.STOPPED;
                    }
                }
                break;
            }

            default:
                break;
        }

        const isTerminated = payload.event === "SessionEnd" || session.status === PresenceStatus.STOPPED;
        if ((payload.isSubagent || session.isSubagent) && (payload.event === "Stop" || isTerminated)) {
            this.sessions.delete(convId);
        }

        if (
            payload.event === "SessionEnd" ||
            (payload.event === "Stop" && payload.terminationReason !== "NO_TOOL_CALL" && !session.isSubagent)
        ) {
            for (const [id, s] of this.sessions.entries()) {
                if (
                    s.workspaceKey === targetWorkspaceKey &&
                    s.isSubagent &&
                    s.status === PresenceStatus.STOPPED
                ) {
                    this.sessions.delete(id);
                }
            }
        }

        for (const ws of this.workspaces.values()) {
            const wsStatus = this.getWorkspaceStatus(ws.key);
            if (
                ws.turnStartedAt !== undefined &&
                (wsStatus === PresenceStatus.THINKING || wsStatus === PresenceStatus.EXECUTING_TOOL)
            ) {
                let activePrimaryCount = 0;
                for (const s of this.sessions.values()) {
                    if (
                        s.workspaceKey === ws.key &&
                        !s.isSubagent &&
                        (s.status === PresenceStatus.THINKING || s.status === PresenceStatus.EXECUTING_TOOL)
                    ) {
                        activePrimaryCount++;
                        break;
                    }
                }
                const activeAgentsInWs = (activePrimaryCount > 0 ? 1 : 0) + this.countActiveSubagents(ws.key);
                ws.turnPeakAgents = Math.max(ws.turnPeakAgents, activeAgentsInWs);
            }
            this.syncWorkspaceLifecycle(ws, now);
        }

        return this.buildActivity();
    }

    /**
     * Handles 5-minute inactivity timeout, transitioning WAITING_REVIEW sessions to IDLE.
     */
    public handleIdleTimeout(): PresenceActivity | null {
        const now = this.now();
        this.pruneStaleSubagents(now);
        const current = this.getCurrentStatus();
        if (current === PresenceStatus.WAITING_REVIEW) {
            for (const session of this.sessions.values()) {
                if (session.status === PresenceStatus.WAITING_REVIEW) {
                    session.status = PresenceStatus.IDLE;
                }
            }
            return this.buildActivity();
        }

        if (current === PresenceStatus.IDLE) {
            return this.buildActivity();
        }

        if (current === PresenceStatus.STOPPED) {
            return null;
        }

        // Active tool execution or thinking does not transition to IDLE
        return this.buildActivity();
    }

    /**
     * Finds the session currently executing a tool in the given workspace, preferring the most recent.
     */
    private getExecutingSession(workspaceKey: string): SessionState | undefined {
        let latest: SessionState | undefined;
        for (const session of this.sessions.values()) {
            if (
                session.workspaceKey === workspaceKey &&
                session.status === PresenceStatus.EXECUTING_TOOL
            ) {
                if (!latest || session.updatedAt >= latest.updatedAt) {
                    latest = session;
                }
            }
        }
        return latest;
    }

    /**
     * Prunes stale subagents once and returns the prune count along with the resulting status and activity.
     */
    public reapStaleSubagents(): {
        prunedCount: number;
        status: PresenceStatus;
        activity: PresenceActivity | null;
    } {
        const prunedCount = this.pruneStaleSubagents(this.now());
        const winning = this.getWinningWorkspace();
        if (!winning) {
            return { prunedCount, status: PresenceStatus.STOPPED, activity: null };
        }
        return {
            prunedCount,
            status: winning.status,
            activity: this.buildActivity(winning)
        };
    }

    /**
     * Returns the currently active PresenceActivity payload, or null if stopped.
     */
    public getCurrentActivity(): PresenceActivity | null {
        this.pruneStaleSubagents(this.now());
        return this.buildActivity();
    }

    private getEffectiveConfig(workspace: WorkspaceContext, now: number = this.now()): PluginConfig {
        if (
            this.enableWorkspaceConfig &&
            workspace.key !== DEFAULT_WORKSPACE_KEY &&
            (workspace.workspaceOverrides === undefined ||
                now - workspace.lastConfigFetchTime > this.configCacheTtlMs)
        ) {
            workspace.workspaceOverrides = toWorkspaceOverrides(
                loadConfigFile(getWorkspaceConfigPath(workspace.cwd))
            );
            workspace.lastConfigFetchTime = now;
        }

        return {
            ...this.baseConfig,
            ...(workspace.workspaceOverrides ?? {}),
            ...this.envOverrides
        };
    }

    /**
     * Returns the effective global/env webhook URL while strictly ignoring workspace overrides.
     */
    public getEffectiveWebhookUrl(): string | undefined {
        return (this.envOverrides.webhookUrl ?? this.baseConfig.webhookUrl)?.trim() || undefined;
    }

    /**
     * Returns sorted configuration keys currently overridden by environment variables (never values).
     */
    public getEnvOverriddenKeys(): string[] {
        return Object.keys(this.envOverrides).sort();
    }

    /**
     * Returns a shallow copy of tracked global config overrides with `webhookUrl` omitted.
     */
    public getGlobalConfigSnapshot(): Partial<PluginConfig> {
        const snapshot: Partial<PluginConfig> = { ...this.globalOverrides };
        delete snapshot.webhookUrl;
        return snapshot;
    }

    private findWorkspaceByPublicId(publicId: string): WorkspaceContext | undefined {
        for (const workspace of this.workspaces.values()) {
            if (toPublicWorkspaceId(workspace.key) === publicId) {
                return workspace;
            }
        }
        return undefined;
    }

    /**
     * Returns the filesystem cwd for a tracked non-default public workspace ID; undefined otherwise.
     * Rejects raw filesystem paths and DEFAULT_WORKSPACE_KEY to avoid path-existence oracles.
     */
    public getWorkspaceCwd(workspaceKey: string): string | undefined {
        if (!workspaceKey || workspaceKey === DEFAULT_WORKSPACE_KEY) {
            return undefined;
        }
        const workspace = this.findWorkspaceByPublicId(workspaceKey);
        if (!workspace || workspace.key === DEFAULT_WORKSPACE_KEY) {
            return undefined;
        }
        return workspace.cwd;
    }

    /**
     * Invalidates cached `.agents/discord-rpc.json` overrides for one workspace (by opaque public ID
     * or internal normalized key) or all workspaces.
     */
    public invalidateWorkspaceConfigCache(workspaceKey?: string): void {
        if (workspaceKey !== undefined) {
            const workspace =
                this.workspaces.get(workspaceKey) ?? this.findWorkspaceByPublicId(workspaceKey);
            if (workspace) {
                workspace.lastConfigFetchTime = 0;
                workspace.workspaceOverrides = undefined;
            }
            return;
        }

        for (const workspace of this.workspaces.values()) {
            workspace.lastConfigFetchTime = 0;
            workspace.workspaceOverrides = undefined;
        }
    }

    /**
     * Returns redacted, winning-first workspace summaries for Control Center snapshots.
     * Excludes DEFAULT_WORKSPACE_KEY unless it has active non-STOPPED sessions.
     */
    public getControlCenterWorkspaceSnapshots(homeDir?: string): WorkspaceSummaryItem[] {
        const now = this.now();
        this.pruneStaleSubagents(now);
        const winningKey = this.getWinningWorkspace()?.workspace.key;
        const publicWinningKey =
            winningKey !== undefined ? toPublicWorkspaceId(winningKey) : undefined;

        const entries: Array<{ item: WorkspaceSummaryItem; updatedAt: number }> = [];
        for (const workspace of this.workspaces.values()) {
            const status = this.getWorkspaceStatus(workspace.key);
            const isDefault = workspace.key === DEFAULT_WORKSPACE_KEY;
            if (isDefault && status === PresenceStatus.STOPPED) {
                continue;
            }

            const effectiveConfig = this.getEffectiveConfig(workspace, now);
            const effectivePrivacyProfile = resolveEffectivePrivacyProfile(effectiveConfig);

            let hasWorkspaceConfig = false;
            let workspaceOverrides: Partial<PluginConfig> = {};
            if (!isDefault) {
                const strictConfig = loadConfigFileStrict(getWorkspaceConfigPath(workspace.cwd));
                hasWorkspaceConfig = strictConfig.ok;
                if (strictConfig.ok) {
                    workspaceOverrides = toWorkspaceOverrides(strictConfig.overrides);
                }
            }

            const rawBreaker = workspace.gitBreaker.getSnapshot();
            const gitBreaker: BreakerHealthSummary = {
                open: rawBreaker.open,
                failCount: rawBreaker.failCount,
                remainingMs: rawBreaker.remainingMs
            };

            const publicKey = toPublicWorkspaceId(workspace.key);
            const item: WorkspaceSummaryItem = {
                key: publicKey,
                name: isDefault
                    ? "Default Workspace"
                    : workspace.gitInfo?.repoName ||
                      (workspace.cwd ? path.basename(workspace.cwd) : publicKey),
                displayPath: isDefault ? "(default)" : sanitizeHomeDirPaths(workspace.cwd, homeDir),
                status,
                activeSubagents: this.countActiveSubagents(workspace.key),
                effectivePrivacyProfile,
                hasWorkspaceConfig,
                workspaceOverrides,
                gitBreaker
            };

            if (workspace.gitInfo?.branch) {
                item.branch = workspace.gitInfo.branch;
            }

            entries.push({ item, updatedAt: workspace.updatedAt });
        }

        entries.sort((a, b) => {
            const aWin = a.item.key === publicWinningKey ? 1 : 0;
            const bWin = b.item.key === publicWinningKey ? 1 : 0;
            if (aWin !== bWin) {
                return bWin - aWin;
            }
            if (b.updatedAt !== a.updatedAt) {
                return b.updatedAt - a.updatedAt;
            }
            return a.item.key.localeCompare(b.item.key);
        });

        return entries.map((entry) => entry.item);
    }

    /**
     * Returns a sanitized snapshot of current presence state for IPC status queries.
     * Never exposes raw filesystem paths or webhook URLs, and omits activeWorkspaceName under stealth.
     */
    public getStatusSnapshot(): StateStatusSnapshot {
        const now = this.now();
        this.pruneStaleSubagents(now);

        let activeWorkspaces = 0;
        for (const workspace of this.workspaces.values()) {
            if (this.getWorkspaceStatus(workspace.key) !== PresenceStatus.STOPPED) {
                activeWorkspaces++;
            }
        }
        const activeSubagents = this.countActiveSubagents();
        const winning = this.getWinningWorkspace();

        if (!winning) {
            return {
                status: PresenceStatus.STOPPED,
                activeWorkspaces,
                activeSubagents,
                effectivePrivacyProfile: resolveEffectivePrivacyProfile(this.config)
            };
        }

        const effectiveConfig = this.getEffectiveConfig(winning.workspace, now);
        const effectivePrivacyProfile = resolveEffectivePrivacyProfile(effectiveConfig);
        const activity = this.buildActivity(winning);

        const snapshot: StateStatusSnapshot = {
            status: winning.status,
            activeWorkspaces,
            activeSubagents,
            effectivePrivacyProfile
        };

        if (effectivePrivacyProfile !== "stealth" && winning.workspace.key !== DEFAULT_WORKSPACE_KEY) {
            const rawName =
                winning.workspace.gitInfo?.repoName ||
                (winning.workspace.cwd ? path.basename(winning.workspace.cwd) : undefined);
            const sanitizedName = rawName ? truncateRpcText(rawName, 128) : undefined;
            if (sanitizedName) {
                snapshot.activeWorkspaceName = sanitizedName;
            }
        }

        if (activity?.details) {
            snapshot.currentDetails = activity.details;
        }
        if (activity?.state) {
            snapshot.currentState = activity.state;
        }

        return snapshot;
    }

    /**
     * Returns the effective idleTimeoutSeconds for the currently winning workspace,
     * falling back to the daemon/base config idleTimeoutSeconds.
     */
    public getActiveIdleTimeoutSeconds(): number {
        const winning = this.getWinningWorkspace();
        if (!winning) {
            return this.config.idleTimeoutSeconds;
        }
        return this.getEffectiveConfig(winning.workspace).idleTimeoutSeconds;
    }

    /**
     * Resolves and caches the workspace manifest tech stack with techStackCacheTtlMs.
     * Strictly skips DEFAULT_WORKSPACE_KEY so omitted cwd never scans process.cwd().
     */
    private getWorkspaceTechStack(
        workspace: WorkspaceContext,
        now: number = this.now()
    ): TechStackInfo | undefined {
        if (workspace.key === DEFAULT_WORKSPACE_KEY) {
            return undefined;
        }

        if (
            workspace.lastTechStackFetchTime === 0 ||
            now - workspace.lastTechStackFetchTime > this.techStackCacheTtlMs
        ) {
            workspace.workspaceTechStack = detectWorkspaceTechStack(workspace.cwd);
            workspace.lastTechStackFetchTime = now;
        }

        return workspace.workspaceTechStack;
    }

    /**
     * Resolves the contextual tech stack icon for the current activity while suppressing
     * both file-level and workspace-manifest detection on sensitive file operations.
     */
    private resolveActiveTechStack(
        workspace: WorkspaceContext,
        status: PresenceStatus,
        effectiveConfig: PluginConfig,
        profile: PrivacyProfile,
        activeSession: SessionState | undefined,
        now: number
    ): { stack?: TechStackInfo; isSensitiveTarget: boolean } {
        if (profile === "stealth" || !shouldUseTechStackIcons(effectiveConfig, profile)) {
            return { isSensitiveTarget: false };
        }

        const slot = effectiveConfig.techStackIconSlot ?? "small";

        if (status === PresenceStatus.EXECUTING_TOOL) {
            const rawPath = extractToolFilePath(activeSession?.toolArgs);
            if (rawPath && isSensitiveFilename(rawPath)) {
                return { isSensitiveTarget: true };
            }
            return {
                stack: detectTechStackFromFilePath(rawPath) ?? this.getWorkspaceTechStack(workspace, now),
                isSensitiveTarget: false
            };
        }

        if (
            slot === "large" &&
            (status === PresenceStatus.THINKING || status === PresenceStatus.WAITING_REVIEW)
        ) {
            return {
                stack: this.getWorkspaceTechStack(workspace, now),
                isSensitiveTarget: false
            };
        }

        return { isSensitiveTarget: false };
    }

    /**
     * Resolves the repository or branch button target for a workspace according to config.
     */
    private resolveRepoButtonUrl(
        workspace: WorkspaceContext,
        effectiveConfig: PluginConfig
    ): { label: string; url: string } | undefined {
        if (!effectiveConfig.showRepoButton || !workspace.gitInfo?.remoteUrl) {
            return undefined;
        }

        const showBranchUrl = effectiveConfig.showBranchUrl ?? true;
        const branchUrl = showBranchUrl
            ? buildBranchUrl(
                  workspace.gitInfo.remoteUrl,
                  workspace.gitInfo.branch,
                  workspace.gitInfo.hasUpstream
              )
            : undefined;

        if (branchUrl) {
            return { label: "View Branch", url: branchUrl };
        }

        const rootUrl = validateRpcButtonUrl(workspace.gitInfo.remoteUrl);
        if (rootUrl) {
            return { label: "View Repository", url: rootUrl };
        }

        return undefined;
    }

    /**
     * Formats repository/branch and optional companion action buttons for Discord Rich Presence.
     * Enforces valid HTTP/HTTPS URL, max 512 URL length, 2-32 label length, max 2 buttons.
     */
    private getButtons(
        workspace: WorkspaceContext,
        effectiveConfig: PluginConfig,
        profile: PrivacyProfile
    ): Array<{ label: string; url: string }> | undefined {
        if (profile === "stealth") {
            return undefined;
        }

        const buttons: Array<{ label: string; url: string }> = [];

        const repoButton = this.resolveRepoButtonUrl(workspace, effectiveConfig);
        if (repoButton) {
            buttons.push(repoButton);
        }

        const customLabel = truncateRpcText(effectiveConfig.customButtonLabel, 32);
        const trimmedCustomUrl = effectiveConfig.customButtonUrl?.trim();
        const customUrl = trimmedCustomUrl ? validateRpcButtonUrl(trimmedCustomUrl) : undefined;
        if (customLabel && customUrl) {
            buttons.push({ label: customLabel, url: customUrl });
        }

        return buttons.length > 0 ? buttons.slice(0, 2) : undefined;
    }

    /**
     * Formats the Discord state string showing project and branch info for the winning workspace.
     * Truncates output to Discord's 128 character limit.
     */
    private formatState(workspace: WorkspaceContext, status: PresenceStatus): string | undefined {
        const repoName = workspace.gitInfo?.repoName || (workspace.cwd ? path.basename(workspace.cwd) : undefined);
        const branch = workspace.gitInfo?.branch;

        let rawState: string | undefined;

        if (status === PresenceStatus.IDLE) {
            if (repoName) {
                rawState = `Project: ${repoName}`;
            }
        } else if (repoName && branch) {
            rawState = `Project: ${repoName} (${branch})`;
        } else if (repoName) {
            rawState = `Project: ${repoName}`;
        } else if (branch) {
            rawState = `Branch: ${branch}`;
        }

        return truncateRpcText(rawState, 128);
    }

    /**
     * Computes Discord RPC party metrics for an active subagent swarm in the winning workspace.
     * Resets peakActiveAgents when no subagents are active or the workspace is not actively working.
     */
    private buildPartyMetrics(
        workspace: WorkspaceContext,
        status: PresenceStatus,
        subCount: number
    ): PresenceActivity["party"] {
        if ((status !== PresenceStatus.THINKING && status !== PresenceStatus.EXECUTING_TOOL) || subCount <= 0) {
            workspace.peakActiveAgents = 0;
            return undefined;
        }

        let activePrimary: SessionState | undefined;
        let fallbackPrimary: SessionState | undefined;

        for (const session of this.sessions.values()) {
            if (session.workspaceKey !== workspace.key || session.isSubagent) continue;

            const isActive =
                session.status === PresenceStatus.THINKING ||
                session.status === PresenceStatus.EXECUTING_TOOL;

            if (isActive && (!activePrimary || session.updatedAt >= activePrimary.updatedAt)) {
                activePrimary = session;
            }
            if (!fallbackPrimary || session.updatedAt >= fallbackPrimary.updatedAt) {
                fallbackPrimary = session;
            }
        }

        const activeAgents = (activePrimary ? 1 : 0) + subCount;
        workspace.peakActiveAgents = Math.max(workspace.peakActiveAgents, activeAgents);

        const rawPartyId = activePrimary?.conversationId ?? fallbackPrimary?.conversationId ?? "antigravity-swarm";
        const partyId = truncateRpcText(rawPartyId, 128) || "antigravity-swarm";

        return {
            id: partyId,
            size: [activeAgents, workspace.peakActiveAgents]
        };
    }

    /**
     * Constructs the full PresenceActivity payload for the winning workspace.
     */
    private buildActivity(
        winning: { workspace: WorkspaceContext; status: PresenceStatus } | null = this.getWinningWorkspace()
    ): PresenceActivity | null {
        if (!winning) {
            return null;
        }

        const { workspace, status } = winning;
        const now = this.now();
        if (!workspace.startTimestamp) {
            workspace.startTimestamp = now;
        }

        const effectiveConfig = this.getEffectiveConfig(workspace, now);
        const profile = resolveEffectivePrivacyProfile(effectiveConfig);

        if (profile === "stealth") {
            if (status === PresenceStatus.STOPPED) {
                return null;
            }
            workspace.peakActiveAgents = 0;
            return {
                details: "Working in Antigravity",
                startTimestamp: workspace.startTimestamp,
                largeImageKey: this.largeImageKey,
                largeImageText: truncateRpcText(this.largeImageText, 128)
            };
        }

        let details: string | undefined;
        let smallImageKey: string;
        let smallImageText: string;
        let activeSession: SessionState | undefined;

        const subCount = this.countActiveSubagents(workspace.key);

        switch (status) {
            case PresenceStatus.THINKING: {
                const subSuffix = subCount > 0 ? ` (${subCount} subagent${subCount > 1 ? "s" : ""} active)` : "";
                details = `Agent is thinking...${subSuffix}`;
                smallImageKey = "brain";
                smallImageText = "Thinking";
                break;
            }

            case PresenceStatus.EXECUTING_TOOL: {
                activeSession = this.getExecutingSession(workspace.key);
                const action = mapToolToAction(
                    activeSession?.toolName || "",
                    activeSession?.toolArgs,
                    profile
                );
                const isExecutingSubagent = activeSession?.isSubagent ?? false;
                const subSuffix =
                    (!isExecutingSubagent && subCount > 0) || (isExecutingSubagent && subCount > 1)
                        ? ` (${subCount} subagent${subCount > 1 ? "s" : ""} active)`
                        : "";
                const maxActionLen = Math.max(2, 128 - subSuffix.length);
                const truncatedAction = truncateRpcText(action, maxActionLen) || action;
                details = truncateRpcText(`${truncatedAction}${subSuffix}`, 128);
                smallImageKey = "gear";
                smallImageText = "Executing tool";
                break;
            }

            case PresenceStatus.WAITING_REVIEW: {
                details = "Waiting for user review";
                smallImageKey = "hourglass";
                smallImageText = "Waiting for review";
                break;
            }

            case PresenceStatus.IDLE: {
                details = "Idling in workspace";
                smallImageKey = "zzz";
                smallImageText = "Idle";
                break;
            }

            default:
                return null;
        }

        let largeImageKey = this.largeImageKey;
        let largeImageText = this.largeImageText;

        const slot = effectiveConfig.techStackIconSlot ?? "small";
        const { stack: activeStack, isSensitiveTarget } = this.resolveActiveTechStack(
            workspace,
            status,
            effectiveConfig,
            profile,
            activeSession,
            now
        );

        if (activeStack && !isSensitiveTarget) {
            if (slot === "large") {
                largeImageKey = truncateRpcText(activeStack.assetKey, 32) ?? this.largeImageKey;
                largeImageText =
                    truncateRpcText(`${activeStack.label} — ${this.largeImageText}`, 128) ??
                    this.largeImageText;
            } else if (status === PresenceStatus.EXECUTING_TOOL) {
                smallImageKey = truncateRpcText(activeStack.assetKey, 32) ?? "gear";
                smallImageText = truncateRpcText(activeStack.label, 128) ?? "Executing tool";
            }
        }

        const party = this.buildPartyMetrics(workspace, status, subCount);
        const activity: PresenceActivity = {
            details: truncateRpcText(details, 128),
            state: this.formatState(workspace, status),
            startTimestamp: workspace.startTimestamp,
            largeImageKey,
            largeImageText: truncateRpcText(largeImageText, 128),
            smallImageKey,
            smallImageText: truncateRpcText(smallImageText, 128),
            buttons: this.getButtons(workspace, effectiveConfig, profile)
        };

        if (party) {
            activity.party = party;
        }

        return activity;
    }
}
