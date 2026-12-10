# Design Document: Stage 5 — Long-Running Task Notifier & Discord Webhook Bridge (`v1.4.0`)

- **Date:** 2026-12-10
- **Branch:** `feat/stage5-webhook-notifier` (from `development`)
- **Target Version:** `1.4.0`
- **Status:** Draft — Pending Approval
- **Related Docs:**
  - [Edge Cases & Feature Options](../../2026-11-11-edge-cases-and-feature-options.md)
  - [Development Stages Roadmap](../../2026-11-11-development-stages.md)
  - [Stage 1 Stabilization Spec](./2026-11-11-stabilization-patch-v1.0.1-design.md)
  - [Stage 2 Multi-Workspace & Party Spec](./2026-11-27-stage2-multi-workspace-party-design.md)
  - [Stage 3 Privacy Profiles & Config Spec](./2026-11-27-stage3-privacy-profiles-config-design.md)
  - [Stage 4 Tech Stack & Dual Buttons Spec](./2026-12-10-stage4-techstack-dual-buttons-design.md)

---

## 1. Intent & The Why

Developers running long-lived autonomous workflows (such as `/goal`, large test suites, or multi-step refactors) often step away from their workstation and monitor progress from mobile Discord or another screen. Stage 5 (`v1.4.0`) adds an optional, asynchronous **Long-Running Task Notifier & Discord Webhook Bridge**:

1. **Per-Workspace Active Turn & Step Tracking (`src/state.ts`):** Track when each workspace enters an active execution turn (`PreInvocation` / `PreToolUse`), count `PreToolUse` steps, and record peak agent concurrency independently per `WorkspaceContext` without conflating it with the session-wide Discord RPC elapsed timer (`startTimestamp`).
2. **Non-Blocking Discord Webhook Bridge (`src/webhook.ts`, `src/daemon.ts`):** When a workspace transitions from active execution (`THINKING` / `EXECUTING_TOOL`) to `WAITING_REVIEW` after exceeding a configurable minimum duration threshold (default `180` seconds), dispatch a concise, privacy-aware Discord embed asynchronously via `fetch` with a short `AbortController` timeout (`2500ms`) so daemon IPC and RPC presence updates are never blocked or degraded.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Per-Workspace Turn Tracking (`src/state.ts`):**
  - Track `turnStartedAt`, `turnToolCount`, and `turnPeakAgents` per `WorkspaceContext` (Stage 2 isolation) so concurrent workspaces never mix turn durations or step counts.
  - Trigger completion evaluation only when a workspace transitions from active (`THINKING` / `EXECUTING_TOOL`) to `WAITING_REVIEW` (including when the last active subagent finishes or is pruned by the TTL reaper, restoring the primary session to `WAITING_REVIEW`).
  - Suppress notifications for short turns (`durationSeconds < notifyMinSeconds`).
- **Non-Blocking Discord Webhook Delivery (`src/webhook.ts`, `src/daemon.ts`):**
  - Strictly validate Discord Webhook URLs (`https:` scheme, valid Discord webhook hostname, `/api/(vN/)?webhooks/<id>/<token>` path, no credentials, `<= 512` chars).
  - Format concise Discord embeds respecting `resolveEffectivePrivacyProfile()` (`stealth`, `balanced`, `showcase`).
  - Send fire-and-forget HTTP `POST` requests via built-in Node.js `fetch` with a `2500ms` `AbortController` timeout (`timer.unref()`), ensuring `handlePayload()` and `reapStaleSubagents()` never block or throw on offline networks, HTTP errors, or timeouts.
- **Layered & Secret-Safe Configuration (`src/types.ts`, `src/config.ts`):**
  - Support `AGY_DISCORD_WEBHOOK_URL` (`webhookUrl`) and `AGY_DISCORD_NOTIFY_MIN_SECONDS` (`notifyMinSeconds`, default `180`).
  - Allow `webhookUrl` in **Env Vars** and **Global Config** (`~/.gemini/antigravity-discord-rpc.json`) only; explicitly ignore `webhookUrl` in **Workspace Config** (`<cwd>/.agents/discord-rpc.json`) to prevent accidental secret commits to Git.
  - Allow `notifyMinSeconds` across all layers (`Env Vars > Workspace Config > Global Config > DEFAULT_CONFIG`).
- **Documentation & Verification (`README.md`, `tests/*`):**
  - Document env vars, JSON config fields (including the workspace exclusion note for `webhookUrl`), and privacy-profile embed behavior in `README.md`.
  - Add thorough unit and integration tests using stubbed `fetch` / local HTTP test servers (zero real network calls to Discord).

### Non-Goals
- Interactive Discord bot commands, two-way messaging, or Discord OAuth/bot tokens.
- Persistent notification queues or retry backlogs across daemon restarts.
- Sending webhook notifications on explicit user cancellations (`Stop` with `terminationReason !== "NO_TOOL_CALL"`), `SessionEnd`, or TTL reaper transitions that leave the workspace `STOPPED`.

### Anti-Goals
- Blocking `handlePayload()` or delaying Discord RPC `SET_ACTIVITY` updates while waiting on webhook HTTP responses.
- Crashing the daemon or failing state transitions when the network is offline, DNS fails, Discord returns HTTP 4xx/5xx, or the webhook request times out.
- Logging or exposing the webhook URL or embedded webhook token in error messages, stdout, or stderr.
- Reading `webhookUrl` from Git-tracked workspace config (`.agents/discord-rpc.json`).
- Leaking repo names, branches, URLs, filenames, or command arguments in `stealth` mode, or leaking sensitive filenames/command arguments in `balanced`/`showcase`.

---

## 3. Approaches Considered

### Architecture for Turn Completion Detection & Webhook Dispatch
- **Approach A (Selected — Callback `onTurnCompleted` on `PresenceStateMachineOptions`):**
  - Keep `PresenceStateMachine` completely free of network I/O. Add an optional `onTurnCompleted?: (summary: CompletedTurnSummary) => void` callback in `PresenceStateMachineOptions`.
  - Inside `syncWorkspaceLifecycle(ws, now)`, whenever a workspace has `turnStartedAt !== undefined` and reaches `WAITING_REVIEW`, reset `turnStartedAt`, `turnToolCount`, and `turnPeakAgents` immediately *before* checking the threshold and invoking `onTurnCompleted(summary)` inside `try/catch`.
  - `RpcDaemon` wires `onTurnCompleted` in its constructor to invoke `void sendTaskCompletedWebhook(summary, { fetchImpl: this.webhookFetch, timeoutMs: this.webhookTimeoutMs }).catch(() => {})`.
  - *Pros:* Single source of truth covering every lifecycle path (`handleHook` and `reapStaleSubagents`); impossible to forget draining an event queue; trivial to unit test by collecting callback summaries.
  - *Trade-off:* Adds a single optional callback parameter to `PresenceStateMachineOptions`.
- **Approach B (Rejected — Internal Queue + `consumeCompletedTurns()`):**
  - Buffer completed turn summaries inside `PresenceStateMachine` and require `RpcDaemon` to call `consumeCompletedTurns()` after every `handleHook()` and `reapStaleSubagents()` call.
  - *Cons:* Duplicates drain logic across multiple daemon call sites and risks missed notifications if future transition paths are added.
- **Approach C (Rejected — Direct `fetch` Inside `src/state.ts`):**
  - Call `sendTaskCompletedWebhook()` directly from `PresenceStateMachine`.
  - *Cons:* Couples pure state management to network I/O and complicates deterministic state-machine testing.

---

## 4. Constraints

- **Zero New Runtime Dependencies:** Use built-in Node.js global `fetch` and `AbortController` (Node.js `>= 18` / project target Node 20+ ESM).
- **Bundle Parity:** All new TypeScript modules must compile cleanly with `npx tsc --noEmit` and bundle into `bin/daemon.js` and `bin/dispatch.js` via `npm run build`.
- **Separate Timers:** `WorkspaceContext.startTimestamp` remains untouched for Discord RPC's session elapsed timer; active turn duration uses a separate `turnStartedAt` timestamp that resets on every `WAITING_REVIEW` / `STOPPED` transition.
- **Strict Non-Blocking Contract:** Webhook timeouts (`2500ms` default) and `timer.unref()` ensure background webhook calls neither block IPC nor keep the daemon process alive unnecessarily during shutdown.

---

## 5. Detailed Design

### 5.1 Types & Configuration (`src/types.ts`, `src/config.ts`)

- Extend `PluginConfig` in `src/types.ts` with optional Stage 5 fields and set `DEFAULT_CONFIG.notifyMinSeconds`:
  ```ts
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
  }

  export const DEFAULT_CONFIG: PluginConfig = {
      clientId: "1441771215290372156",
      privacyMode: false,
      privacyProfile: "balanced",
      idleTimeoutSeconds: 300,
      showRepoButton: true,
      techStackIcons: "auto",
      techStackIconSlot: "small",
      showBranchUrl: true,
      notifyMinSeconds: 180
  };
  ```
- Define and export `CompletedTurnSummary` in `src/types.ts`:
  ```ts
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
  ```
- Update `loadConfigFromEnv(env = process.env)` in `src/types.ts`:
  - `AGY_DISCORD_WEBHOOK_URL` -> `webhookUrl` (non-empty trimmed string, or omitted).
  - `AGY_DISCORD_NOTIFY_MIN_SECONDS` -> `notifyMinSeconds` (positive integer seconds via `/^\d+$/` + `> 0`, fallback `DEFAULT_CONFIG.notifyMinSeconds` = `180`).
- Update `src/config.ts`:
  - `loadConfigFile(filePath)`:
    - Parse `webhookUrl` (non-empty trimmed string) into `overrides.webhookUrl`.
    - Parse `notifyMinSeconds` (integer `> 0`) into `overrides.notifyMinSeconds`.
  - `parseConfigOverridesFromEnv(env)`:
    - Extract `AGY_DISCORD_WEBHOOK_URL` -> `overrides.webhookUrl` (non-empty trimmed string).
    - Extract `AGY_DISCORD_NOTIFY_MIN_SECONDS` -> `overrides.notifyMinSeconds` (positive integer).
  - `WORKSPACE_OVERRIDE_KEYS` / `toWorkspaceOverrides(overrides)`:
    - **Include** `notifyMinSeconds` so projects can tune notification thresholds in `.agents/discord-rpc.json`.
    - **Exclude** `webhookUrl` (matching `clientId`) so secrets cannot be injected or accidentally committed in workspace configs.
  - `toPluginOverrides(overrides)`:
    - Include `clientId` and `webhookUrl` on top of `toWorkspaceOverrides(overrides)`, making `webhookUrl` configurable via **Env Vars > Global Config** only.

### 5.2 Per-Workspace Active Turn Tracking (`src/state.ts`)

- Extend `PresenceStateMachineOptions`:
  ```ts
  export interface PresenceStateMachineOptions {
      subagentTtlMs?: number;
      now?: () => number;
      env?: NodeJS.ProcessEnv;
      globalConfig?: Partial<PluginConfig>;
      enableWorkspaceConfig?: boolean;
      configCacheTtlMs?: number;
      techStackCacheTtlMs?: number;
      onTurnCompleted?: (summary: CompletedTurnSummary) => void;
  }
  ```
- Extend `WorkspaceContext`:
  - `turnStartedAt?: number;`
  - `turnToolCount: number;` (initialized to `0`)
  - `turnPeakAgents: number;` (initialized to `0`)
- Turn lifecycle rules per `WorkspaceContext`:
  - **Turn Start:** On `PreInvocation` or `PreToolUse`, if `workspace.turnStartedAt === undefined`, set `workspace.turnStartedAt = now`, `workspace.turnToolCount = 0`, and `workspace.turnPeakAgents = 0`. `SessionStart` does **not** start `turnStartedAt` so idle open sessions do not inflate turn duration before actual work starts.
  - **Step Counter:** On `PreToolUse`, increment `workspace.turnToolCount += 1` (covering both primary and subagent tool invocations in that workspace).
  - **Peak Agents Tracking:** During `handleHook()` (before `syncWorkspaceLifecycle()`), if the workspace status is `THINKING` or `EXECUTING_TOOL`, compute the active agents in that workspace (active primary `1` if `THINKING`/`EXECUTING_TOOL`, plus active subagents assigned to that workspace) and update `workspace.turnPeakAgents = Math.max(workspace.turnPeakAgents, activeAgentsInWorkspace)`.
  - **Completion vs. Reset in `syncWorkspaceLifecycle(ws, now)`:**
    - When `wsStatus === PresenceStatus.WAITING_REVIEW` and `ws.turnStartedAt !== undefined`:
      1. Compute `durationSeconds = Math.max(0, Math.floor((now - ws.turnStartedAt) / 1000))`.
      2. Capture `toolCalls = ws.turnToolCount` and `peakAgents = ws.turnPeakAgents`.
      3. Reset `ws.turnStartedAt = undefined`, `ws.turnToolCount = 0`, and `ws.turnPeakAgents = 0` **immediately** before evaluating or emitting (guarantees idempotency so subsequent hooks or reaps cannot re-fire for the same turn).
      4. Resolve `effectiveConfig = this.getEffectiveConfig(ws, now)` and `minSeconds = effectiveConfig.notifyMinSeconds ?? DEFAULT_CONFIG.notifyMinSeconds ?? 180`.
      5. If `durationSeconds >= minSeconds`:
         - Resolve `privacyProfile = resolveEffectivePrivacyProfile(effectiveConfig)`.
         - Build `CompletedTurnSummary`:
           - If `privacyProfile === "stealth"`: omit `repoName`, `branch`, and `repoUrl`.
           - Otherwise (`balanced` / `showcase`): populate `repoName` (`ws.gitInfo?.repoName || (ws.cwd ? path.basename(ws.cwd) : undefined)`), `branch` (`ws.gitInfo?.branch`), and `repoUrl` (only when `effectiveConfig.showRepoButton` and `ws.gitInfo?.remoteUrl` exist, preferring `buildBranchUrl(...)` when `showBranchUrl !== false` and falling back to `validateRpcButtonUrl(ws.gitInfo.remoteUrl)`).
           - Always attach `workspaceKey: ws.key`, `privacyProfile`, `durationSeconds`, `toolCalls`, `peakAgents`, `completedAt: now`, and `webhookUrl: effectiveConfig.webhookUrl`.
         - Invoke `this.onTurnCompleted?.(summary)` wrapped in `try { ... } catch {}` so listener exceptions never affect state transitions.
    - When `wsStatus === PresenceStatus.STOPPED` (from explicit cancellation `Stop`, `SessionEnd`, or subagent TTL reaper pruning leaving no active primary session):
      - Reset `ws.turnStartedAt = undefined`, `ws.turnToolCount = 0`, and `ws.turnPeakAgents = 0` **without** emitting `onTurnCompleted` (Option A).
    - Ensure `pruneStaleSubagents(now)` passes `now` into `syncWorkspaceLifecycle(ws, now)` so subagent TTL recovery to `WAITING_REVIEW` uses the exact reap timestamp for duration calculation.

### 5.3 Non-Blocking Discord Webhook Bridge (`src/webhook.ts`)

- **Strict URL Validator (`validateDiscordWebhookUrl(raw?: string): string | undefined`):**
  - Trims input; rejects empty strings or lengths `> 512`.
  - Parses with `new URL(trimmed)` inside `try/catch`.
  - Requires `parsed.protocol === "https:"` and empty `parsed.username` / `parsed.password`.
  - Requires lowercased `parsed.hostname` to be one of:
    - `discord.com`, `ptb.discord.com`, `canary.discord.com`
    - `discordapp.com`, `ptb.discordapp.com`, `canary.discordapp.com`
  - Requires `parsed.pathname` to match `/^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+\/?$/`.
  - Returns the validated trimmed URL string, or `undefined` if any check fails.
- **Duration Formatter (`formatDuration(seconds: number): string`):**
  - Normalizes negative/non-finite inputs to `0s`.
  - Formats concisely: e.g., `45s`, `3m 12s`, `1h 5m 2s`.
- **Privacy-Aware Embed Builder (`buildWebhookPayload(summary: CompletedTurnSummary)`):**
  - Produces `{ embeds: [embed] }` with `color: 0x22c55e`, `timestamp: new Date(summary.completedAt).toISOString()`, and `footer: { text: "Antigravity Discord RPC" }`:
    - **`stealth`:**
      - `title`: `"Antigravity Task Ready for Review"`
      - `fields`: `Duration` (`formatDuration(summary.durationSeconds)`), `Status` (`"Waiting for review"`)
      - Omits repo, branch, URL, tool call count, and agent count.
    - **`balanced`:**
      - `title`: `"Task Ready for Review"`
      - `fields`:
        - `Project` (`summary.repoName`, if present)
        - `Branch` (`summary.branch`, if present)
        - `Duration` (`formatDuration(summary.durationSeconds)`)
        - `Steps` (`"${summary.toolCalls} tool call${summary.toolCalls === 1 ? "" : "s"}"`)
      - Omits clickable `url`, filenames, secrets, and command arguments.
    - **`showcase`:**
      - `title`: `"Task Ready for Review"`
      - `url`: `validateRpcButtonUrl(summary.repoUrl)` (if `summary.repoUrl` is present and valid)
      - `fields`: same as `balanced`, plus `Agents` (`"${summary.peakAgents} peak agents"`) when `summary.peakAgents > 1`.
      - Still never includes filenames, secrets, or command arguments.
- **Fire-and-Forget Sender (`sendTaskCompletedWebhook`):**
  ```ts
  export interface SendWebhookOptions {
      fetchImpl?: typeof fetch;
      timeoutMs?: number;
  }

  export async function sendTaskCompletedWebhook(
      summary: CompletedTurnSummary,
      options: SendWebhookOptions = {}
  ): Promise<boolean>
  ```
  - Validates `summary.webhookUrl` with `validateDiscordWebhookUrl()`; returns `false` immediately without invoking `fetchImpl` if missing or invalid.
  - Resolves `fetchFn = options.fetchImpl ?? globalThis.fetch`; returns `false` if unavailable.
  - Creates an `AbortController` and schedules `setTimeout(() => controller.abort(), timeoutMs)` (default `2500` ms, calling `.unref?.()` when available).
  - Sends `POST` with `headers: { "Content-Type": "application/json" }`, `body: JSON.stringify(buildWebhookPayload(summary))`, and `signal: controller.signal`.
  - Returns `response.ok` (`true` on 2xx, `false` on non-2xx); catches all thrown/aborted errors silently and returns `false` (never throws, never logs the webhook URL or token); clears timeout in `finally`.

### 5.4 Daemon Integration (`src/daemon.ts`)

- Extend `DaemonOptions` with optional test/injection hooks:
  - `webhookFetch?: typeof fetch;`
  - `webhookTimeoutMs?: number;`
- Store `webhookFetch` and `webhookTimeoutMs` on `RpcDaemon`, and pass `onTurnCompleted` when constructing `PresenceStateMachine`:
  ```ts
  onTurnCompleted: (summary) => {
      if (this.isStopping || !summary.webhookUrl) {
          return;
      }
      void sendTaskCompletedWebhook(summary, {
          fetchImpl: this.webhookFetch,
          timeoutMs: this.webhookTimeoutMs
      }).catch(() => {});
  }
  ```
- Because `PresenceStateMachine` emits `onTurnCompleted` inside `syncWorkspaceLifecycle()`, both `handlePayload()` and `reapStaleSubagents()` automatically trigger non-blocking notifications when a long turn completes to `WAITING_REVIEW`, without delaying IPC responses or Discord RPC updates.

### 5.5 Documentation (`README.md`)

- Add `AGY_DISCORD_WEBHOOK_URL` and `AGY_DISCORD_NOTIFY_MIN_SECONDS` (default `180`) to the **Environment Variables** table.
- Document `webhookUrl` (Global Config `~/.gemini/antigravity-discord-rpc.json` + Env Var only, noting that workspace config `.agents/discord-rpc.json` ignores `webhookUrl` for secret safety) and `notifyMinSeconds` (supported in both Global and Workspace Config) in the **Persistent JSON Configuration** section.
- Add a concise **Long-Running Task Notifications (`/goal` Companion)** subsection explaining:
  - How active turn duration and tool steps are tracked per workspace and triggered when transitioning to `WAITING_REVIEW`.
  - Privacy behavior across `stealth`, `balanced`, and `showcase`.
  - Non-blocking timeout/failure behavior.

### 5.6 Verification & Test Plan

- `tests/webhook.test.ts`:
  - `validateDiscordWebhookUrl`: accepts `discord.com`, `ptb.discord.com`, `canary.discord.com`, `discordapp.com`, optional `/api/v10/webhooks/...`; rejects `http://`, non-Discord hosts, arbitrary paths, embedded credentials, and URLs `> 512` chars.
  - `formatDuration`: seconds, minutes + seconds, hours + minutes + seconds, and `0`/negative values.
  - `buildWebhookPayload`: verifies `stealth` redaction, `balanced` repo/branch/duration/steps without URL or filenames, and `showcase` clickable URL + `Agents` field when `peakAgents > 1`.
  - `sendTaskCompletedWebhook`: tests invalid URL short-circuit, successful `POST` against a stubbed `fetch` and a real local `http.createServer` test server, HTTP 4xx/5xx returning `false`, network rejection returning `false`, and hanging server aborted by `timeoutMs` returning `false` without throwing.
- `tests/state.test.ts`:
  - Short turn (`< notifyMinSeconds`) does not invoke `onTurnCompleted`.
  - Long turn (`>= notifyMinSeconds`) invokes `onTurnCompleted` on `WAITING_REVIEW` with accurate `durationSeconds`, `toolCalls`, and `peakAgents`.
  - `SessionStart` does not start turn duration until `PreInvocation` / `PreToolUse`.
  - Multi-workspace isolation: Workspace A and Workspace B maintain independent `turnStartedAt` and `turnToolCount` values.
  - `Stop` cancel (non-`NO_TOOL_CALL`) and `SessionEnd` reset turn state without firing `onTurnCompleted`.
  - Subagent completion and `reapStaleSubagents()` restoring primary workspace to `WAITING_REVIEW` triggers `onTurnCompleted`; reaper leaving workspace `STOPPED` resets without firing.
  - Idempotency: repeated `Stop` / `PostInvocation` / `reapStaleSubagents()` after completion does not double-fire.
  - `stealth` profile omits `repoName`, `branch`, and `repoUrl` in `CompletedTurnSummary`.
- `tests/config.test.ts` & `tests/types.test.ts`:
  - `AGY_DISCORD_WEBHOOK_URL` and `AGY_DISCORD_NOTIFY_MIN_SECONDS` parsing and invalid fallback (`180`).
  - `webhookUrl` accepted from Global Config & Env Vars, stripped from Workspace Config (`.agents/discord-rpc.json`).
  - `notifyMinSeconds` layered precedence (`Env > Workspace > Global > Default`).
- `tests/ipc.test.ts`:
  - Integration test with `RpcDaemon` using a hanging/failing `webhookFetch` verifying `handlePayload()` returns immediately without blocking and triggers webhook once when a long turn completes.
- Build & Verification Gate:
  - `npx tsc --noEmit`
  - `npm run build` (rebuilding `bin/daemon.js` & `bin/dispatch.js`)
  - `npm test` (100% pass, zero real Discord network calls)

---

## 6. What's Left to the Builder

- Internal helper decomposition inside `src/webhook.ts` (e.g. embed field builders and inline formatting flags).
- Test fixture setup and local `http.createServer` lifecycle helpers inside `tests/webhook.test.ts` and `tests/ipc.test.ts`.
- Exact table layout and wording in `README.md`.
