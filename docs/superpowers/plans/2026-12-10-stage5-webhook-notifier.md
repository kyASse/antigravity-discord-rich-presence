# Stage 5: Long-Running Task Notifier & Discord Webhook Bridge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement per-workspace active turn duration & tool step tracking (`src/state.ts`), strict non-blocking Discord webhook delivery (`src/webhook.ts`, `src/daemon.ts`), secret-safe layered config (`src/types.ts`, `src/config.ts`), `README.md` documentation, and rebuilt production bundles for `v1.4.0`.

**Architecture:** `src/types.ts` and `src/config.ts` add `webhookUrl` (Env + Global Config only, excluded from workspace config) and `notifyMinSeconds` (default `180`, all layers). `src/webhook.ts` validates Discord webhook URLs, builds privacy-aware embeds (`stealth`/`balanced`/`showcase`), and sends fire-and-forget `fetch` requests with `AbortController` timeouts (`2500ms`). `PresenceStateMachine` (`src/state.ts`) tracks `turnStartedAt`, `turnToolCount`, and `turnPeakAgents` per `WorkspaceContext` and emits `CompletedTurnSummary` via `options.onTurnCompleted` upon active-to-`WAITING_REVIEW` transitions, which `RpcDaemon` (`src/daemon.ts`) dispatches without blocking IPC.

**Tech Stack:** Node.js 20+ ESM, TypeScript, built-in `fetch` + `AbortController`, `node:test`, `node:assert/strict`, `node:http`, `tsx`, `esbuild`.

**Spec:** `docs/superpowers/specs/2026-12-10-stage5-webhook-notifier-design.md`

## Global Constraints
- Zero new runtime dependencies (use Node.js built-in `fetch` and `AbortController`); Node 20+ ESM, bundled into `bin/daemon.js` and `bin/dispatch.js` via `npm run build`.
- Separate timers: `WorkspaceContext.startTimestamp` remains untouched for Discord RPC session timer; turn tracking uses `turnStartedAt`, `turnToolCount`, and `turnPeakAgents`.
- Secret safety: `webhookUrl` is strictly excluded from workspace config (`.agents/discord-rpc.json`) and must never be logged in stdout, stderr, or thrown errors.
- Non-blocking & zero-crash: webhook calls use `AbortController` (`2500ms` default, `.unref?.()`) and never block `handlePayload()` or fail state transitions on offline/HTTP/timeout errors.
- Notification trigger (Option A): emit only on active (`THINKING`/`EXECUTING_TOOL`) -> `WAITING_REVIEW` when `durationSeconds >= notifyMinSeconds`; explicit cancel `Stop`, `SessionEnd`, or reaper to `STOPPED` resets turn state without notifying.

## Review Focus
1. **Workspace config cannot inject or override `webhookUrl`:** `.agents/discord-rpc.json` containing `webhookUrl` must be silently ignored by `toWorkspaceOverrides()` while preserving Global/Env `webhookUrl` and Workspace `notifyMinSeconds`. (Pinned in Task 2).
2. **Webhook URL validation rejects unsafe or malformed URLs before `fetch`:** Must reject `http://`, non-Discord hosts (`evil.com`, `discord.com.evil.com`), embedded credentials, invalid paths, and URLs `> 512` chars without calling `fetch`. (Pinned in Task 3).
3. **Subagent TTL reaper recovery vs. stopped cleanup:** Reaper restoring a primary workspace to `WAITING_REVIEW` must emit `onTurnCompleted` once using the reap timestamp; pruning that leaves a workspace `STOPPED` must reset turn fields without notifying. (Pinned in Task 4).
4. **Concurrent multi-workspace isolation & background workspace `peakAgents`:** Workspace A and Workspace B must never mix `turnStartedAt`, `turnToolCount`, or `turnPeakAgents`, even when the completing workspace is not the RPC winning workspace. (Pinned in Task 4).
5. **Hanging or failing `webhookFetch` never blocks `RpcDaemon.handlePayload()`:** An unresolving or rejecting `webhookFetch` must not delay `handlePayload()` resolution or Discord RPC `setActivity()` updates. (Pinned in Task 5).

---

### Task 1: Stage 5 Config Types, Defaults & Env Loader (`src/types.ts`, `tests/types.test.ts`)

**Files:**
- Modify: `src/types.ts:33-197`
- Modify: `tests/types.test.ts:33-183`

**Interfaces:**
- Consumes: `PluginConfig`, `DEFAULT_CONFIG`, `PrivacyProfile`, `loadConfigFromEnv` (`src/types.ts`)
- Produces:
  - Optional `PluginConfig` fields: `webhookUrl?: string`, `notifyMinSeconds?: number`
  - `DEFAULT_CONFIG.notifyMinSeconds = 180`
  - `export interface CompletedTurnSummary` (`workspaceKey`, `privacyProfile`, `durationSeconds`, `toolCalls`, `peakAgents`, `completedAt`, `repoName?`, `branch?`, `repoUrl?`, `webhookUrl?`)
  - `loadConfigFromEnv(env)` reads `AGY_DISCORD_WEBHOOK_URL` and `AGY_DISCORD_NOTIFY_MIN_SECONDS`

- [ ] **Step 1: Write failing tests in `tests/types.test.ts`**

Update the existing `custom` `assert.deepEqual` expectation in `tests/types.test.ts:42-51` to include `notifyMinSeconds: 180`, and add a new Stage 5 test block at the end of the `describe` suite:
```typescript
    it("loads Stage 5 webhookUrl and notifyMinSeconds from env vars with safe fallbacks", () => {
        assert.equal(DEFAULT_CONFIG.notifyMinSeconds, 180);
        assert.equal("webhookUrl" in DEFAULT_CONFIG, false);

        const loaded = loadConfigFromEnv({
            AGY_DISCORD_WEBHOOK_URL: "  https://discord.com/api/webhooks/123456789/token-abc  ",
            AGY_DISCORD_NOTIFY_MIN_SECONDS: "45"
        });
        assert.equal(loaded.webhookUrl, "https://discord.com/api/webhooks/123456789/token-abc");
        assert.equal(loaded.notifyMinSeconds, 45);

        const invalid = loadConfigFromEnv({
            AGY_DISCORD_WEBHOOK_URL: "   ",
            AGY_DISCORD_NOTIFY_MIN_SECONDS: "0"
        });
        assert.equal("webhookUrl" in invalid, false);
        assert.equal(invalid.notifyMinSeconds, 180);

        const nonNumeric = loadConfigFromEnv({
            AGY_DISCORD_NOTIFY_MIN_SECONDS: "12s"
        });
        assert.equal(nonNumeric.notifyMinSeconds, 180);
    });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/types.test.ts`
Expected: FAIL (`DEFAULT_CONFIG.notifyMinSeconds` is `undefined` and `AGY_DISCORD_WEBHOOK_URL` / `AGY_DISCORD_NOTIFY_MIN_SECONDS` are ignored).

- [ ] **Step 3: Implement Stage 5 types, defaults, and env loading in `src/types.ts`**

1. Add `webhookUrl?: string;` and `notifyMinSeconds?: number;` to `PluginConfig`.
2. Add `notifyMinSeconds: 180` to `DEFAULT_CONFIG` (leave `webhookUrl` unset on `DEFAULT_CONFIG`).
3. Export `CompletedTurnSummary`:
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
4. In `loadConfigFromEnv(env)`:
   - Parse `AGY_DISCORD_NOTIFY_MIN_SECONDS` strictly as a positive integer string (`/^\d+$/` and `> 0`, matching `parsePositiveSecondsMs`), defaulting to `DEFAULT_CONFIG.notifyMinSeconds`.
   - Parse `AGY_DISCORD_WEBHOOK_URL` via `parseNonEmptyString()`, attaching `config.webhookUrl` only when defined so `assert.deepEqual(loadConfigFromEnv({}), DEFAULT_CONFIG)` remains exact.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/types.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/types.ts tests/types.test.ts
git commit -m "feat(types): add Stage 5 webhook config fields and CompletedTurnSummary"
```

---

### Task 2: Layered Persistent Config Support (`src/config.ts`, `tests/config.test.ts`)

**Files:**
- Modify: `src/config.ts:100-275`
- Modify: `tests/config.test.ts:232-285`

**Interfaces:**
- Consumes: `PluginConfig`, `DEFAULT_CONFIG` (`src/types.ts`); `loadConfigFile`, `parseConfigOverridesFromEnv`, `toWorkspaceOverrides`, `toPluginOverrides`, `loadDaemonConfig`, `resolveWorkspaceConfig` (`src/config.ts`)
- Produces:
  - `loadConfigFile()` & `parseConfigOverridesFromEnv()` populate `webhookUrl` and `notifyMinSeconds`
  - `WORKSPACE_OVERRIDE_KEYS` includes `"notifyMinSeconds"` and strictly excludes `"webhookUrl"`
  - `toPluginOverrides()` includes `"webhookUrl"` alongside `"clientId"`

- [ ] **Step 1: Write failing tests in `tests/config.test.ts`**

Add two tests at the end of `tests/config.test.ts` covering JSON parsing, invalid sibling preservation, layered precedence for `notifyMinSeconds`, and Review Focus #1 (workspace `webhookUrl` exclusion):
```typescript
    it("parses Stage 5 webhookUrl and notifyMinSeconds in JSON config without dropping valid siblings", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-stage5-json-"));
        try {
            const validPath = path.join(tmpDir, "valid.json");
            fs.writeFileSync(
                validPath,
                JSON.stringify({
                    webhookUrl: "  https://discord.com/api/webhooks/111/secret  ",
                    notifyMinSeconds: 240
                }),
                "utf-8"
            );
            assert.deepEqual(loadConfigFile(validPath), {
                webhookUrl: "https://discord.com/api/webhooks/111/secret",
                notifyMinSeconds: 240
            });

            const partialPath = path.join(tmpDir, "partial.json");
            fs.writeFileSync(
                partialPath,
                JSON.stringify({
                    webhookUrl: "   ",
                    notifyMinSeconds: -10,
                    idleTimeoutSeconds: 120
                }),
                "utf-8"
            );
            assert.deepEqual(loadConfigFile(partialPath), {
                idleTimeoutSeconds: 120
            });
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("enforces Env > Workspace > Global > Default for notifyMinSeconds and strips webhookUrl from workspace config", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-stage5-prec-"));
        try {
            const globalPath = path.join(tmpDir, "global.json");
            const workspaceDir = path.join(tmpDir, "workspace");
            const workspaceConfigPath = getWorkspaceConfigPath(workspaceDir);
            fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });

            fs.writeFileSync(
                globalPath,
                JSON.stringify({
                    webhookUrl: "https://discord.com/api/webhooks/111/global-token",
                    notifyMinSeconds: 300
                }),
                "utf-8"
            );
            fs.writeFileSync(
                workspaceConfigPath,
                JSON.stringify({
                    webhookUrl: "https://discord.com/api/webhooks/999/injected-workspace-token",
                    notifyMinSeconds: 60
                }),
                "utf-8"
            );

            const fromGlobalAndWorkspace = loadDaemonConfig({
                globalConfigPath: globalPath,
                env: {}
            });
            const resolvedWs = resolveWorkspaceConfig({
                baseConfig: fromGlobalAndWorkspace.config,
                cwd: workspaceDir,
                envOverrides: fromGlobalAndWorkspace.envOverrides
            });
            assert.equal(resolvedWs.webhookUrl, "https://discord.com/api/webhooks/111/global-token");
            assert.equal(resolvedWs.notifyMinSeconds, 60);

            const envOverridesAll = loadDaemonConfig({
                globalConfigPath: globalPath,
                env: {
                    AGY_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/222/env-token",
                    AGY_DISCORD_NOTIFY_MIN_SECONDS: "90"
                }
            });
            const resolvedEnv = resolveWorkspaceConfig({
                baseConfig: envOverridesAll.config,
                cwd: workspaceDir,
                envOverrides: envOverridesAll.envOverrides
            });
            assert.equal(resolvedEnv.webhookUrl, "https://discord.com/api/webhooks/222/env-token");
            assert.equal(resolvedEnv.notifyMinSeconds, 90);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/config.test.ts`
Expected: FAIL (`webhookUrl` and `notifyMinSeconds` are not parsed or mapped).

- [ ] **Step 3: Implement Stage 5 config parsing and workspace exclusion in `src/config.ts`**

1. In `RawPluginOverrideFields` / `assignCommonPluginOverrides`: parse `webhookUrl` using `parseOptionalNonEmptyString(raw.webhookUrl)`.
2. In `loadConfigFile()`: parse `data.notifyMinSeconds` when `typeof data.notifyMinSeconds === "number" && Number.isInteger(data.notifyMinSeconds) && data.notifyMinSeconds > 0`.
3. In `parseConfigOverridesFromEnv()`: pass `webhookUrl: env.AGY_DISCORD_WEBHOOK_URL` to `assignCommonPluginOverrides` and parse `AGY_DISCORD_NOTIFY_MIN_SECONDS` via `parseOptionalPositiveInt()`.
4. Add `"notifyMinSeconds"` to `WORKSPACE_OVERRIDE_KEYS` (do **not** add `"webhookUrl"`).
5. In `toPluginOverrides(overrides)`: copy `overrides.webhookUrl` when defined (alongside `overrides.clientId`).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/config.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/config.ts tests/config.test.ts
git commit -m "feat(config): support Stage 5 webhookUrl and notifyMinSeconds with workspace secret exclusion"
```

---

### Task 3: Non-Blocking Discord Webhook Module (`src/webhook.ts`, `tests/webhook.test.ts`)

**Files:**
- Create: `src/webhook.ts`
- Create: `tests/webhook.test.ts`

**Interfaces:**
- Consumes: `CompletedTurnSummary` (`src/types.ts`), `validateRpcButtonUrl` (`src/sanitizer.ts`)
- Produces:
  - `export const DEFAULT_WEBHOOK_TIMEOUT_MS = 2500`
  - `export interface DiscordWebhookEmbedField { name: string; value: string; inline?: boolean }`
  - `export interface DiscordWebhookEmbed { title: string; url?: string; color: number; fields: DiscordWebhookEmbedField[]; footer: { text: string }; timestamp: string }`
  - `export interface DiscordWebhookPayload { embeds: DiscordWebhookEmbed[] }`
  - `export interface SendWebhookOptions { fetchImpl?: typeof fetch; timeoutMs?: number }`
  - `export function validateDiscordWebhookUrl(raw: string | undefined): string | undefined`
  - `export function formatDuration(seconds: number): string`
  - `export function buildWebhookPayload(summary: CompletedTurnSummary): DiscordWebhookPayload`
  - `export async function sendTaskCompletedWebhook(summary: CompletedTurnSummary, options?: SendWebhookOptions): Promise<boolean>`

- [ ] **Step 1: Write failing tests in `tests/webhook.test.ts`**

Create `tests/webhook.test.ts` testing:
1. `validateDiscordWebhookUrl` (Review Focus #2):
   - Accepts `https://discord.com/api/webhooks/123456/tok_en-1.2`, `ptb.discord.com`, `canary.discord.com`, `discordapp.com`, `ptb.discordapp.com`, `canary.discordapp.com`, and `/api/v10/webhooks/123456/tok_en`.
   - Rejects `http://discord.com/api/webhooks/1/a`, `https://evil.com/api/webhooks/1/a`, `https://discord.com.evil.com/api/webhooks/1/a`, `https://user:pass@discord.com/api/webhooks/1/a`, `https://discord.com/channels/1/2`, empty string, and `> 512` char URLs.
2. `formatDuration`:
   - `0` -> `"0s"`, `-5` -> `"0s"`, `45` -> `"45s"`, `192` -> `"3m 12s"`, `3902` -> `"1h 5m 2s"`.
3. `buildWebhookPayload` for all 3 privacy profiles:
   - `stealth`: `title === "Antigravity Task Ready for Review"`, `url === undefined`, fields contain only `Duration` and `Status` (`"Waiting for review"`) — no `Project`, `Branch`, `Steps`, or `Agents`.
   - `balanced`: `title === "Task Ready for Review"`, `url === undefined`, fields contain `Project`, `Branch`, `Duration`, `Steps` (`"1 tool call"` / `"24 tool calls"`), and no `Agents` field.
   - `showcase`: `title === "Task Ready for Review"`, `url === "https://github.com/org/repo/tree/main"`, includes `Agents` (`"3 peak agents"`) when `peakAgents > 1` (and omits `Agents` when `peakAgents <= 1`).
4. `sendTaskCompletedWebhook`:
   - Invalid/missing URL returns `false` without invoking `fetchImpl`.
   - HTTP 204/200 returns `true`; HTTP 500/404 returns `false` without throwing.
   - Network rejection (`Promise.reject(new Error("ECONNREFUSED"))`) returns `false` without throwing.
   - Hanging `fetchImpl` respecting `AbortSignal` is aborted after `timeoutMs` (e.g. `30ms`) and resolves `false` quickly (`< 250ms`) without throwing.
   - Real local `http.createServer` test using a `fetchImpl` wrapper that forwards a valid `https://discord.com/api/webhooks/...` call to `http://127.0.0.1:<port>/...` and verifies `POST`, `Content-Type: application/json`, and parsed embed payload.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/webhook.test.ts`
Expected: FAIL (`Cannot find module '../src/webhook'`).

- [ ] **Step 3: Implement `src/webhook.ts`**

Implement `validateDiscordWebhookUrl`, `formatDuration`, `buildWebhookPayload`, and `sendTaskCompletedWebhook` in `src/webhook.ts`:
- Allowed hosts set: `discord.com`, `ptb.discord.com`, `canary.discord.com`, `discordapp.com`, `ptb.discordapp.com`, `canary.discordapp.com`.
- Path regex: `/^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+\/?$/`.
- `buildWebhookPayload`: `color: 0x22c55e`, `footer: { text: "Antigravity Discord RPC" }`, `timestamp: new Date(summary.completedAt).toISOString()`. Validate `summary.repoUrl` in `showcase` via `validateRpcButtonUrl()`.
- `sendTaskCompletedWebhook`: validate URL first, guard `fetchFn`, use `AbortController` with `setTimeout` (`timeoutMs` default `2500`, `timer.unref?.()`), wrap `fetchFn` in `try/catch/finally` clearing the timer, and never log `summary.webhookUrl` or thrown errors containing the URL.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/webhook.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/webhook.ts tests/webhook.test.ts
git commit -m "feat(webhook): add validated non-blocking Discord webhook notifier"
```

---

### Task 4: Per-Workspace Active Turn Tracking & `onTurnCompleted` (`src/state.ts`, `tests/state.test.ts`)

**Files:**
- Modify: `src/state.ts:28-686`
- Modify: `tests/state.test.ts:1100-1145`

**Interfaces:**
- Consumes: `CompletedTurnSummary` (`src/types.ts`), `buildBranchUrl` (`src/git.ts`), `validateRpcButtonUrl` (`src/sanitizer.ts`)
- Produces:
  - `PresenceStateMachineOptions.onTurnCompleted?: (summary: CompletedTurnSummary) => void`
  - Per-workspace `turnStartedAt`, `turnToolCount`, `turnPeakAgents` tracking and `onTurnCompleted` emission on active-to-`WAITING_REVIEW` transitions when `durationSeconds >= notifyMinSeconds`

- [ ] **Step 1: Write failing tests in `tests/state.test.ts`**

Append tests in `tests/state.test.ts` covering:
1. Short turn (`durationSeconds < notifyMinSeconds`) does not call `onTurnCompleted`.
2. Long turn (`durationSeconds >= notifyMinSeconds`) calls `onTurnCompleted` once on `WAITING_REVIEW` with accurate `durationSeconds`, `toolCalls` (counted per `PreToolUse`), `peakAgents`, `completedAt`, `repoName`, `branch`, `repoUrl` (respecting `showRepoButton`/`showBranchUrl`), and `webhookUrl`.
3. `SessionStart` does not start turn duration until `PreInvocation` / `PreToolUse` arrives.
4. Multi-workspace isolation + background workspace completion (Review Focus #4): Workspace A and Workspace B run overlapping turns with different tool counts and subagent counts; Workspace A completing while Workspace B is the active RPC winner still emits Workspace A's exact `durationSeconds`, `toolCalls`, and `peakAgents` without affecting Workspace B's counters.
5. Explicit cancel (`Stop` non-`NO_TOOL_CALL`) and `SessionEnd` reset `turnStartedAt`/`turnToolCount`/`turnPeakAgents` without firing `onTurnCompleted` (a subsequent short turn starts fresh from `0`).
6. Subagent TTL reaper (Review Focus #3):
   - Primary in `WAITING_REVIEW` (after `Stop` `NO_TOOL_CALL`) while subagent is active -> `reapStaleSubagents()` restores workspace to `WAITING_REVIEW` and fires `onTurnCompleted` once using the reap timestamp; calling `reapStaleSubagents()` or `handleHook()` again does not double-fire.
   - Subagent-only workspace pruned to `STOPPED` resets turn fields without firing `onTurnCompleted`.
7. `stealth` privacy profile omits `repoName`, `branch`, and `repoUrl` from `CompletedTurnSummary` while still delivering `durationSeconds`, `toolCalls`, `peakAgents`, and `webhookUrl`.
8. Listener exception safety: throwing inside `onTurnCompleted` does not break `handleHook()` or `reapStaleSubagents()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/state.test.ts`
Expected: FAIL (`onTurnCompleted` is never invoked).

- [ ] **Step 3: Implement per-workspace turn tracking and `onTurnCompleted` in `src/state.ts`**

1. Import `CompletedTurnSummary` from `./types.js`.
2. Add `onTurnCompleted?: (summary: CompletedTurnSummary) => void;` to `PresenceStateMachineOptions` and store `private readonly onTurnCompleted?: (summary: CompletedTurnSummary) => void;` on `PresenceStateMachine`.
3. Extend `WorkspaceContext` with `turnStartedAt?: number;`, `turnToolCount: number;`, `turnPeakAgents: number;` (initialized to `0` on creation).
4. In `handleHook()`:
   - On `PreInvocation`: if `workspace.turnStartedAt === undefined`, set `workspace.turnStartedAt = now`, `workspace.turnToolCount = 0`, `workspace.turnPeakAgents = 0`. (Do **not** set `turnStartedAt` on `SessionStart`.)
   - On `PreToolUse`: if `workspace.turnStartedAt === undefined`, set `workspace.turnStartedAt = now`, `workspace.turnToolCount = 0`, `workspace.turnPeakAgents = 0`; then increment `workspace.turnToolCount += 1`.
   - Before calling `syncWorkspaceLifecycle(ws, now)` for each workspace: if workspace status is `THINKING` or `EXECUTING_TOOL`, compute active agents in that workspace (`(activePrimaryCount > 0 ? 1 : 0) + countActiveSubagents(ws.key)`) and update `ws.turnPeakAgents = Math.max(ws.turnPeakAgents, activeAgentsInWs)`.
5. Extract `resolveRepoButtonUrl(workspace, effectiveConfig)` helper shared by `getButtons()` and `CompletedTurnSummary` creation so `showRepoButton`, `showBranchUrl`, `buildBranchUrl()`, and `validateRpcButtonUrl()` logic is not duplicated.
6. Update `syncWorkspaceLifecycle(ws: WorkspaceContext, now: number = this.now())`:
   - Pass `now` from both `pruneStaleSubagents(now)` and `handleHook()`.
   - When `wsStatus === PresenceStatus.WAITING_REVIEW` and `ws.turnStartedAt !== undefined`:
     - Compute `durationSeconds = Math.max(0, Math.floor((now - ws.turnStartedAt) / 1000))`, capture `toolCalls = ws.turnToolCount`, `peakAgents = ws.turnPeakAgents`.
     - Reset `ws.turnStartedAt = undefined`, `ws.turnToolCount = 0`, `ws.turnPeakAgents = 0` immediately before threshold/callback.
     - Resolve `effectiveConfig = this.getEffectiveConfig(ws, now)` and `minSeconds = effectiveConfig.notifyMinSeconds ?? DEFAULT_CONFIG.notifyMinSeconds ?? 180`.
     - If `durationSeconds >= minSeconds`: build `CompletedTurnSummary` (redacting `repoName`, `branch`, `repoUrl` when `privacyProfile === "stealth"`) and invoke `this.onTurnCompleted?.(summary)` inside `try { ... } catch {}`.
   - When `wsStatus === PresenceStatus.STOPPED`: reset `ws.turnStartedAt = undefined`, `ws.turnToolCount = 0`, `ws.turnPeakAgents = 0` without emitting.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/state.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/state.ts tests/state.test.ts
git commit -m "feat(state): track per-workspace active turn duration, tool steps, and completion callback"
```

---

### Task 5: Non-Blocking Webhook Integration in `RpcDaemon` (`src/daemon.ts`, `tests/ipc.test.ts`)

**Files:**
- Modify: `src/daemon.ts:1-95`
- Modify: `tests/ipc.test.ts:610-672`

**Interfaces:**
- Consumes: `sendTaskCompletedWebhook` (`src/webhook.ts`), `PresenceStateMachineOptions.onTurnCompleted` (`src/state.ts`)
- Produces:
  - `DaemonOptions.webhookFetch?: typeof fetch`
  - `DaemonOptions.webhookTimeoutMs?: number`
  - Non-blocking webhook dispatch from `RpcDaemon` on long turn completion (via both `handlePayload()` and `reapStaleSubagents()`)

- [ ] **Step 1: Write failing integration tests in `tests/ipc.test.ts`**

Append two tests in `tests/ipc.test.ts`:
1. Long turn completed via `RpcDaemon` triggers `webhookFetch` once with valid Discord webhook payload (using `notifyMinSeconds: 1` or workspace/global config + brief real-clock wait or `now` / fast `notifyMinSeconds: 1` — note `RpcDaemon` uses `Date.now()`, so configure `notifyMinSeconds: 1` and wait `1050ms` between `PreToolUse` and `Stop` `NO_TOOL_CALL`).
2. Review Focus #5: With a hanging `webhookFetch` (never resolves until `AbortSignal` fires at `webhookTimeoutMs: 200`), `daemon.handlePayload({ event: "Stop", ... })` resolves in `< 80ms` and Discord RPC `setActivity` still updates to `"Waiting for user review"`, while `webhookFetch` receives the `POST` and aborts cleanly in the background.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/ipc.test.ts`
Expected: FAIL (`webhookFetch` is not invoked by `RpcDaemon`).

- [ ] **Step 3: Wire `sendTaskCompletedWebhook` into `RpcDaemon` in `src/daemon.ts`**

1. Import `sendTaskCompletedWebhook` from `./webhook.js`.
2. Add `webhookFetch?: typeof fetch;` and `webhookTimeoutMs?: number;` to `DaemonOptions` and store them as `private readonly` fields on `RpcDaemon`.
3. Pass `onTurnCompleted` to `new PresenceStateMachine(this.config, { ... })`:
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

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/ipc.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/daemon.ts tests/ipc.test.ts
git commit -m "feat(daemon): wire non-blocking webhook notifications on long turn completion"
```

---

### Task 6: Documentation, Bundle Rebuild & Full Verification (`README.md`, `bin/daemon.js`, `bin/dispatch.js`)

**Files:**
- Modify: `README.md:9-197`
- Rebuild: `bin/daemon.js`, `bin/dispatch.js`

**Interfaces:**
- Consumes: All Stage 5 exports and configuration options (`AGY_DISCORD_WEBHOOK_URL`, `AGY_DISCORD_NOTIFY_MIN_SECONDS`, `webhookUrl`, `notifyMinSeconds`)
- Produces: Updated `README.md`, clean `npx tsc --noEmit`, rebuilt `bin/daemon.js` & `bin/dispatch.js`, 100% passing `npm test`.

- [ ] **Step 1: Update `README.md`**

1. Add a concise bullet under **Features** for **Long-Running Task Notifier (`/goal` Companion)**.
2. Add `AGY_DISCORD_WEBHOOK_URL` and `AGY_DISCORD_NOTIFY_MIN_SECONDS` (default `180`) to the **Environment Variables** table.
3. Update the **Persistent JSON Configuration** example and note to include `"webhookUrl"` (Global Config & Env Var only — ignored in `.agents/discord-rpc.json` so secrets are never committed) and `"notifyMinSeconds"` (supported in both Global and Workspace Config).
4. Add a **Long-Running Task Notifications (`/goal` Companion)** subsection explaining how active turn duration & tool steps are tracked per workspace, how notifications fire on `WAITING_REVIEW` when `duration >= notifyMinSeconds`, how `stealth`/`balanced`/`showcase` control embed contents, and that delivery is strictly non-blocking with a short timeout.

- [ ] **Step 2: Run TypeScript check, build production bundles, and run full test suite**

Run:
```bash
npx tsc --noEmit && npm run build && npm test
```
Expected:
- `npx tsc --noEmit` exits 0 with zero errors.
- `npm run build` rebuilds `bin/daemon.js` and `bin/dispatch.js` cleanly.
- `npm test` passes 100% of test suites with zero failures or skipped assertions.

- [ ] **Step 3: Commit documentation and rebuilt bundles**

```bash
git add README.md bin/daemon.js bin/dispatch.js
git commit -m "docs(readme): document Stage 5 webhook notifier and rebuild bundles"
```
