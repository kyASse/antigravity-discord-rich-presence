# Phase B — Native Antigravity Plugin Experience & Engineering Governance (`v1.6.0`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Elevate `antigravity-discord-rich-presence` to `v1.6.0` with a native Antigravity sidecar and read-only host toggle awareness, Marketplace-ready manifest/logo/bundled skill, dedicated CLI diagnostics (`bin/cli.js`), a 4-phase atomic plugin installer, version SSOT, governance docs/ADRs, and 4 automated fitness gate suites.

**Architecture:** Keep the `L0` → `L3` acyclic module DAG intact while adding `src/host-config.ts` (`L1`), IPC `__query: "status"` request-response support, `src/cli.ts` (`L3`, bundled separately to `bin/cli.js` with zero `@xhayper/discord-rpc` coupling), and a thin `sidecars/daemon/` wrapper invoking `runStandaloneDaemon({ sidecarMode: true })`. Ship zero-dependency standalone Node tooling (`tools/install-manifest.cjs`, `tools/install-plugin.cjs`, `scripts/bump-version.mjs`) and enforce every invariant via `tests/gates/*.test.ts`.

**Tech Stack:** TypeScript 5.7 (`ES2022`/`ESNext` ESM), Node.js `>= 20.0.0` built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:net`, `node:child_process`, `node:test`, `node:assert/strict`), `tsx`, `esbuild`, `@resvg/resvg-js` (dev-only), `@xhayper/discord-rpc` (sole runtime dependency).

**Spec:** [Phase B Design Spec](../specs/2026-12-21-phase-b-native-plugin-governance-design.md)

## Global Constraints
- Target runtime: Node.js `>= 20.0.0`, TypeScript `ES2022` / `ESNext` ESM (`tsconfig.json`), bundled via `scripts/build.mjs` (`esbuild`) into `bin/daemon.js`, `bin/dispatch.js`, and `bin/cli.js`.
- Zero new runtime npm dependencies (`package.json#dependencies` stays solely `@xhayper/discord-rpc`).
- Strict acyclic `L0` → `L3` DAG:
  - `L0` (`config-schema`, `sanitizer`, `fs-atomic`, `circuit-breaker`): Node built-ins only at runtime; zero imports (runtime or type) from `L1`–`L3`; `import type` between `L0` modules permitted.
  - `L1` (`types`, `logger`, `pid-lock`, `host-config`, `git`, `techstack`, `webhook`, `ipc`): `L0` + `types.ts` only.
  - `L2` (`config`, `state`): `L0` + `L1`.
  - `L3` (`dispatch`, `daemon`, `cli`): `dispatch.ts` imports ONLY `node:*`, `./ipc.js`, `./types.js`; `cli.ts` NEVER imports `daemon.ts`, `dispatch.ts`, or `@xhayper/discord-rpc`.
- Bundle ceilings & isolation: `bin/dispatch.js <= 25,600` bytes (`25 KB`), `bin/cli.js <= 122,880` bytes (`120 KB`), `bin/daemon.js <= 1,750,000` bytes (`1.75 MB`).
- Zero writes or mutations to `~/.gemini/config/config.json` anywhere (strictly read-only in `src/host-config.ts`).
- Zero host DB/ASAR reads (`app.asar`, `state.vscdb`, `conversations/*.db`) and zero AV redlines (`-WindowStyle Hidden`, `-EncodedCommand`, `Win32_Process`, `Get-CimInstance`, `Add-Type`, `WScript.Shell`).
- Zero unredacted webhook URLs/tokens or raw `os.homedir()` paths in CLI output (`--status`, `--doctor`, `--test-webhook`).
- Zero changes to Discord Rich Presence card visuals/copy or Stage 5 webhook trigger rules (`WAITING_REVIEW` only).
- Zero mutation of real `~/.gemini/` during `npm test`; `tests/e2e.test.ts` sets `AGY_DISABLE_HOST_CONFIG_CHECK: "1"` and does not overwrite `bin/` in place.
- Strict LF (zero `\r\n`) on `bin/*.js`, `scripts/*.mjs`, `tools/*.cjs`, `sidecars/**/*.mjs`; zero UTF-8 BOM across all text files.

## Review Focus
1. **Dynamic install directory priority & fail-open host config reading (Marketplace numeric IDs, BOM, corrupt JSON, >2 MB files):** `inferInstalledPluginDirName()` must extract `<dir>` from `.../plugins/<dir>/...` (case-insensitive `plugins` on `win32`) ahead of fallback names; missing, non-file, BOM-prefixed, malformed, or `> 2 MB` `config.json` must behave safely (BOM stripped, others fail open `true`), and `mtimeMs`/`size` changes must invalidate the cache. *(Pinned in Task 1 — `tests/host-config.test.ts`)*
2. **IPC backward compatibility & stealth privacy in status snapshots:** Standard hook payloads must keep returning `{ ok: true }`, unknown `__query` must return `{ ok: false, error: "unsupported_query" }`, `getStatusSnapshot()` must omit `activeWorkspaceName` under `stealth` and never include raw filesystem paths or `webhookUrl`. *(Pinned in Task 2 — `tests/ipc.test.ts` & `tests/state.test.ts`)*
3. **Sidecar idle watchdog clears presence without exiting while host disable shuts down cleanly:** Under `sidecarMode: true`, the idle watchdog must call `clearActivity()` without stopping the daemon or closing IPC; when host `config.json` sets `enabled: false` at startup, `start()` must throw `PluginDisabledError` before binding IPC, and at runtime must call `clearActivity()`, `stop()`, and `onHostDisabledExit()`. *(Pinned in Task 3 — `tests/ipc.test.ts`)*
4. **Secret redaction & global-only webhook isolation in CLI diagnostics:** `--status`, `--doctor`, and `--test-webhook` must never echo raw webhook URLs/tokens or raw `os.homedir()`, and `--test-webhook` must strictly ignore any `webhookUrl` declared in `<cwd>/.agents/discord-rpc.json`. *(Pinned in Task 4 — `tests/cli.test.ts`)*
5. **Mid-swap installer rollback & symlink/traversal/protected-path defense:** An injected swap failure in Phase 3 must restore every replaced file byte-for-byte, delete newly added files, and remove `.staging-*`/`.rollback-*`; symlinked targets or `..` traversal paths must throw; `PROTECTED_USER_PATHS` must survive upgrade, obsolete cleanup, and `--uninstall`; installer must never touch `~/.gemini/config/config.json`. *(Pinned in Task 5 — `tests/installer.test.ts`)*

## File Structure

### New Files
- `src/host-config.ts` (`L1`): Read-only host `config.json` toggle checker with dynamic `<dir>` inference and bounded `statSync` cache.
- `src/cli.ts` (`L3`): Standalone diagnostics CLI (`--status`, `--doctor`, `--test-webhook`, `--json`, `--cwd`, `--help`).
- `sidecars/daemon/sidecar.json` & `sidecars/daemon/main.mjs`: Native Antigravity sidecar manifest and thin ESM launcher.
- `tools/install-manifest.cjs` & `tools/install-plugin.cjs`: Zero-dep 4-phase atomic plugin installer, manifest engine, and CLI wrapper.
- `scripts/bump-version.mjs`: Zero-dep SemVer SSOT validator/synchronizer (`package.json` → `plugin.json`) + `CHANGELOG.md` hygiene check.
- `assets/logo.svg`: Square `256x256` transparent high-contrast vector logo with ~10% outer margin.
- `skills/discord-rpc/SKILL.md`: Bundled agent skill documenting CLI diagnostics, privacy config rules, and `customization://<dir>` links.
- `AGENTS.md`: Concise repository engineering contract (`L0`–`L3` DAG, commands, security redlines, release discipline).
- `docs/adr/ADR-001-hybrid-dispatcher-daemon-ipc.md`, `ADR-002-zero-host-db-and-readonly-config.md`, `ADR-003-anti-av-and-security-hygiene.md`, `ADR-004-discord-rpc-dependency-and-roadmap.md`.
- `.gitattributes`: Enforces LF endings on `bin/*.js`, `scripts/*.mjs`, `tools/*.cjs`, `sidecars/**/*.mjs`.
- `tests/host-config.test.ts`, `tests/cli.test.ts`, `tests/installer.test.ts`, `tests/bump-version.test.ts`.
- `tests/gates/architecture-fitness.test.ts`, `tests/gates/bundle-budget.test.ts`, `tests/gates/security-redteam.test.ts`, `tests/gates/repo-hygiene.test.ts`.

### Modified Files
- `src/sanitizer.ts`: Switch line 3 `import type { PrivacyProfile }` from `./types.js` to `./config-schema.js` (`L0` purity).
- `src/types.ts`: Export `IpcQueryPayload`, `StateStatusSnapshot`, `DaemonStatusSnapshot`.
- `src/ipc.ts`: Add `IpcResponseEnvelope`, `IpcServer.onQuery`, and `sendIpcRequest()`.
- `src/state.ts`: Add `getEffectiveWebhookUrl()` and `getStatusSnapshot()`.
- `src/webhook.ts`: Extract shared `postDiscordWebhookPayload()` helper and add `sendTestWebhook()`.
- `src/daemon.ts`: Export `PluginDisabledError`, `resolvePackageVersion`, `runStandaloneDaemon`; extend `DaemonOptions`; wire startup/runtime host toggle checks, sidecar watchdog behavior, `getStatusSnapshot()`, and `ipcServer.onQuery`.
- `scripts/build.mjs`: Add `src/cli.ts` → `bin/cli.js` bundle target.
- `plugin.json`: Add `logo`, `homepage`, `suggestedPrompts`, updated description (version synced to `1.6.0` in Task 8).
- `package.json`: Add `bin`, scripts (`status`, `doctor`, `test-webhook`, `install:plugin`, `version:check`, `version:bump`, `test:gates`), update `test` script, bump to `1.6.0` in Task 8.
- `tests/ipc.test.ts`, `tests/state.test.ts`, `tests/webhook.test.ts`, `tests/e2e.test.ts`.
- `README.md`: Document native sidecar, CLI diagnostics, atomic installer, bundled skill, and governance scripts.

---

### Task 1: Read-Only Host Toggle Detection (`src/host-config.ts`) & `L0` Type Hygiene (`src/sanitizer.ts`)

**Files:**
- Modify: `src/sanitizer.ts:1-5`
- Create: `src/host-config.ts`
- Test: `tests/host-config.test.ts`

**Interfaces:**
- Consumes: Node built-ins (`node:fs`, `node:os`, `node:path`, `node:url`); `src/config-schema.ts` (`PrivacyProfile` type only).
- Produces (`src/host-config.ts`):
  - `export const DEFAULT_PLUGIN_DIR_NAMES = ["antigravity-discord-presence", "antigravity-discord-rich-presence"] as const;`
  - `export interface HostConfigCheckOptions { configPath?: string; pluginDirName?: string; fallbackDirNames?: readonly string[]; maxBytes?: number; }`
  - `export function getHostConfigPath(homedir?: string): string`
  - `export function inferInstalledPluginDirName(modulePath?: string): string | undefined`
  - `export function isPluginEnabledInHostConfig(options?: HostConfigCheckOptions): boolean`
  - `export function clearHostConfigCache(): void`

- [ ] **Step 1: Write failing tests in `tests/host-config.test.ts`**

Cover:
- `getHostConfigPath("/home/alice")` returns `path.join("/home/alice", ".gemini", "config", "config.json")`.
- `inferInstalledPluginDirName()`:
  - `"/home/alice/.gemini/config/plugins/-1870732469773246571/bin/daemon.js"` → `"-1870732469773246571"`
  - `"C:\\Users\\Alice\\.gemini\\config\\Plugins\\my-custom-dir\\src\\host-config.ts"` → `"my-custom-dir"` on `win32` (or exact lowercase match check).
  - `"/work/antigravity-discord-rich-presence/src/host-config.ts"` → `undefined`.
- `isPluginEnabledInHostConfig()` (using `fs.mkdtempSync` temp files, calling `clearHostConfigCache()` in `beforeEach`):
  - Returns `false` when `plugins["antigravity-discord-presence"].enabled === false`.
  - Returns `true` when `plugins["antigravity-discord-presence"].enabled === true`.
  - Prioritizes explicit `pluginDirName` (e.g. `"-1870732469773246571"`) over fallback names (`enabled: true` on catalog ID wins over `enabled: false` on fallback, and vice versa).
  - Strips leading UTF-8 BOM (`\uFEFF`) before `JSON.parse` (so BOM-prefixed `enabled: false` still returns `false`).
  - Fails open (`true`) on missing file (`ENOENT`), directory path, malformed JSON, non-object `plugins`, or file larger than `maxBytes` (test with `maxBytes: 64`).
  - Cache invalidates when file content changes with a different size or `utimesSync` bumps `mtime`.
  - Never modifies the config file (assert bytes & mtime unchanged after read).
  - Ignores prototype keys (`__proto__`, `constructor`) via `Object.prototype.hasOwnProperty.call`.

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test tests/host-config.test.ts`
Expected: FAIL (`Cannot find module '../src/host-config.js'`).

- [ ] **Step 3: Update `src/sanitizer.ts` and implement `src/host-config.ts`**

1. In `src/sanitizer.ts` line 3, replace `import type { PrivacyProfile } from "./types.js";` with `import type { PrivacyProfile } from "./config-schema.js";`.
2. In `src/host-config.ts`, implement the exact exports from **Interfaces** above:
   - Default `maxBytes` is `2 * 1024 * 1024` (2 MB).
   - Bounded LRU cache (`Map`, max 16 entries, delete+reinsert on hit) keyed by `${path.resolve(configPath)}\0${candidateKeys.join(",")}`, storing `{ sig: `${st.mtimeMs}:${st.size}:${st.ctimeMs}`, enabled }`.
   - Build `candidateKeys` from explicit `options.pluginDirName` (or `inferInstalledPluginDirName()` if `undefined`), followed by unique entries of `options.fallbackDirNames ?? DEFAULT_PLUGIN_DIR_NAMES`.
   - Strictly read-only (`fs.statSync` + `fs.readFileSync`); never write or create directories.
   - Check `Object.prototype.hasOwnProperty.call(plugins, key)` in priority order; for the first key whose value is a non-null plain object, return `false` if `entry.enabled === false` or `true` if `entry.enabled === true`; default `true` if none matches.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx tsx --test tests/host-config.test.ts tests/sanitizer.test.ts && npx tsc --noEmit`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add src/sanitizer.ts src/host-config.ts tests/host-config.test.ts
git commit -m "feat: add read-only host plugin toggle detection and clean L0 type import"
```

---

### Task 2: Live IPC Query Protocol, State Status Snapshot, & Test Webhook

**Files:**
- Modify: `src/types.ts`
- Modify: `src/ipc.ts`
- Modify: `src/state.ts`
- Modify: `src/webhook.ts`
- Test: `tests/ipc.test.ts`, `tests/state.test.ts`, `tests/webhook.test.ts`

**Interfaces:**
- Consumes: `src/types.ts` (`PresenceStatus`, `PrivacyProfile`, `CompletedTurnSummary`), `src/webhook.ts` (`validateDiscordWebhookUrl`, `DEFAULT_WEBHOOK_TIMEOUT_MS`, `SendWebhookOptions`, `WebhookDeliveryResult`, `WebhookDeliveryReason`).
- Produces:
  - `src/types.ts`:
    - `export interface IpcQueryPayload { __query: "status"; }`
    - `export interface StateStatusSnapshot { status: PresenceStatus; activeWorkspaces: number; activeSubagents: number; activeWorkspaceName?: string; effectivePrivacyProfile: PrivacyProfile; currentDetails?: string; currentState?: string; }`
    - `export interface DaemonStatusSnapshot extends StateStatusSnapshot { version: string; pid: number; uptimeSeconds: number; sidecarMode: boolean; discordConnected: boolean; reconnectAttempt: number; ipcPath: string; logEnabled: boolean; webhookConfigured: boolean; }`
  - `src/ipc.ts`:
    - `export interface IpcResponseEnvelope<T = unknown> { ok: boolean; data?: T; error?: string; }`
    - `IpcServer.onQuery?: (query: IpcQueryPayload) => Record<string, unknown> | Promise<Record<string, unknown>>`
    - `export function sendIpcRequest<T = unknown>(payload: Record<string, unknown>, timeoutMs?: number, socketPath?: string): Promise<IpcResponseEnvelope<T> | null>`
  - `src/state.ts`:
    - `PresenceStateMachine.getEffectiveWebhookUrl(): string | undefined`
    - `PresenceStateMachine.getStatusSnapshot(): StateStatusSnapshot`
  - `src/webhook.ts`:
    - `export async function sendTestWebhook(webhookUrl: string | undefined, options?: SendWebhookOptions): Promise<WebhookDeliveryResult>`

- [ ] **Step 1: Write failing tests in `tests/ipc.test.ts`, `tests/state.test.ts`, and `tests/webhook.test.ts`**

Add focused cases:
- `tests/ipc.test.ts`:
  - `IpcServer` dispatches `{ __query: "status" }` to `onQuery` and `sendIpcRequest()` receives `{ ok: true, data: { status: "THINKING", pid: 123 } }`.
  - Unknown `{ __query: "bogus" }` (or missing `onQuery`) returns `{ ok: false, error: "unsupported_query" }`.
  - Regular hook payload `{ event: "PreInvocation" }` continues routing to `onMessage` and returning `{ ok: true }`.
  - `sendIpcRequest()` returns `null` when server is unreachable, times out, or sends invalid JSON.
- `tests/state.test.ts`:
  - `getStatusSnapshot()` when stopped returns `status: PresenceStatus.STOPPED`, `activeWorkspaces: 0`, `activeSubagents: 0`, `effectivePrivacyProfile`, no `activeWorkspaceName`.
  - `getStatusSnapshot()` under `balanced` / `showcase` with active main + subagent returns accurate counts, `activeWorkspaceName`, `currentDetails`, `currentState`, and contains NO raw `cwd` path or `webhookUrl`.
  - `getStatusSnapshot()` under `stealth` omits `activeWorkspaceName` (`undefined`).
  - `getEffectiveWebhookUrl()` returns global/env `webhookUrl` and ignores any workspace-level `webhookUrl`.
- `tests/webhook.test.ts`:
  - `sendTestWebhook()` returns `{ ok: false, reason: "invalid_url" }` for missing or non-Discord URLs without calling `fetch`.
  - `sendTestWebhook()` posts JSON embed with `color: 0x5865f2`, `title: "Antigravity Discord RPC — Webhook Test"`, `footer.text: "Antigravity Discord Rich Presence"`, valid ISO `timestamp`, returns `{ ok: true, statusCode: 204 }`.
  - `sendTestWebhook()` classifies HTTP `404` as `{ ok: false, statusCode: 404, reason: "http_4xx" }`, thrown error containing webhook token as `{ ok: false, reason: "network_error" }` (zero token leakage), and abort timeout as `{ ok: false, reason: "timeout" }`.

- [ ] **Step 2: Run targeted tests to verify failure**

Run: `npx tsx --test tests/ipc.test.ts tests/state.test.ts tests/webhook.test.ts`
Expected: FAIL (missing `sendIpcRequest`, `getStatusSnapshot`, `sendTestWebhook`).

- [ ] **Step 3: Implement changes in `src/types.ts`, `src/ipc.ts`, `src/state.ts`, and `src/webhook.ts`**

1. `src/types.ts`: Export `IpcQueryPayload`, `StateStatusSnapshot`, and `DaemonStatusSnapshot`.
2. `src/ipc.ts`:
   - In `IpcServer` line loop: if `parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as Record<string, unknown>).__query === "string"`, dispatch `parsed.__query === "status"` to `this.onQuery` (writing `{ ok: true, data }` or `{ ok: false, error: "unsupported_query" }`); otherwise keep `this.onMessage` → `{ ok: true }`.
   - Implement `sendIpcRequest<T>()` buffering chunks until `\n`, parsing JSON, destroying socket cleanly, returning `null` on error/timeout/EOF/invalid JSON.
3. `src/state.ts`:
   - `getEffectiveWebhookUrl()`: returns `(this.envOverrides.webhookUrl ?? this.baseConfig.webhookUrl)?.trim() || undefined`.
   - `getStatusSnapshot()`: prunes stale subagents (`this.pruneStaleSubagents(this.now())`), finds winning workspace via existing `this.getWinningWorkspace()`, counts active workspaces and total active subagents across workspaces, computes `effectivePrivacyProfile` via `resolveEffectivePrivacyProfile()`, builds current activity (`this.buildActivity(winning)`), sets `activeWorkspaceName` only when `effectivePrivacyProfile !== "stealth"` and winning workspace is non-default (basename or sanitized repoName — never raw full `cwd`), and returns `StateStatusSnapshot`.
4. `src/webhook.ts`:
   - Extract `async function postDiscordWebhookPayload(rawUrl: string | undefined, payload: DiscordWebhookPayload, options?: SendWebhookOptions): Promise<WebhookDeliveryResult>` from `sendTaskCompletedWebhookDetailed()`.
   - Have both `sendTaskCompletedWebhookDetailed()` and `sendTestWebhook()` delegate to it. `sendTestWebhook()` builds the embed with `color: 0x5865f2`, `title: "Antigravity Discord RPC — Webhook Test"`, fields `Status: "Connection verified"` (`inline: true`) and `Source: "CLI diagnostics"` (`inline: true`), `footer: { text: "Antigravity Discord Rich Presence" }`, and ISO `timestamp`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx tsx --test tests/ipc.test.ts tests/state.test.ts tests/webhook.test.ts && npx tsc --noEmit`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/ipc.ts src/state.ts src/webhook.ts tests/ipc.test.ts tests/state.test.ts tests/webhook.test.ts
git commit -m "feat: add IPC status query protocol, state snapshots, and test webhook"
```

---

### Task 3: Native Sidecar Mode, Host Toggle Polling, & IPC Query Handler

**Files:**
- Modify: `src/daemon.ts`
- Create: `sidecars/daemon/sidecar.json`
- Create: `sidecars/daemon/main.mjs`
- Test: `tests/ipc.test.ts`

**Interfaces:**
- Consumes: `src/host-config.ts` (`isPluginEnabledInHostConfig`), `src/ipc.ts` (`IpcServer.onQuery`, `sendIpcRequest`), `src/state.ts` (`getStatusSnapshot`, `getEffectiveWebhookUrl`), `src/types.ts` (`DaemonStatusSnapshot`).
- Produces:
  - `src/daemon.ts`:
    - `export class PluginDisabledError extends Error`
    - `export function resolvePackageVersion(startDir?: string): string` (walks up from `import.meta.url` to nearest `package.json#version`, fallback `"1.6.0"`)
    - `export async function runStandaloneDaemon(options?: { sidecarMode?: boolean; argv?: string[]; env?: NodeJS.ProcessEnv }): Promise<void>`
    - Extended `DaemonOptions`: `sidecarMode?: boolean`, `enableHostConfigCheck?: boolean`, `hostConfigPath?: string`, `hostConfigPollMs?: number`, `pluginDirName?: string`, `onHostDisabledExit?: () => void`, `version?: string`
    - `RpcDaemon.getStatusSnapshot(): DaemonStatusSnapshot`
  - `sidecars/daemon/sidecar.json` & `sidecars/daemon/main.mjs`.

- [ ] **Step 1: Write failing tests in `tests/ipc.test.ts`**

Add cases using isolated temp dirs, custom `ipcPath`, mock `rpcClient`, and explicit `hostConfigPath` (never touching real `~/.gemini/`):
- `RpcDaemon.start()` with `enableHostConfigCheck: true` and `config.json` setting `enabled: false` throws `PluginDisabledError` and never binds IPC (`ipcServer.isListening === false`).
- `RpcDaemon` with `enableHostConfigCheck: true`, `hostConfigPollMs: 30` starts cleanly when enabled; after flipping `config.json` to `enabled: false`, calls `clearActivity()`, stops IPC (`isListening === false`), and invokes `onHostDisabledExit` within 1s.
- `RpcDaemon` with `sidecarMode: true`, `watchdogMs: 50`: after idle watchdog elapses while `IDLE`, calls `clearActivity()` (via `schedulePresenceUpdate(null)`), does NOT invoke `onWatchdogExit`, and keeps `ipcServer.isListening === true` accepting new hooks.
- `RpcDaemon` responds to `sendIpcRequest<DaemonStatusSnapshot>({ __query: "status" }, 500, ipcPath)` with `ok: true`, matching `version`, `pid: process.pid`, `sidecarMode`, `discordConnected`, `webhookConfigured: true` (when configured), and NO raw webhook URL substring anywhere in the JSON response.
- Importing `sidecars/daemon/sidecar.json` validates `restart_policy === "on_failure"`, `has_web_ui === false`, `command === "node"`, `args[0] === "main.mjs"`.

- [ ] **Step 2: Run targeted test to verify failure**

Run: `npx tsx --test tests/ipc.test.ts`
Expected: FAIL (`PluginDisabledError` not exported / new options missing).

- [ ] **Step 3: Implement `src/daemon.ts`, `sidecars/daemon/sidecar.json`, and `sidecars/daemon/main.mjs`**

1. In `src/daemon.ts`:
   - Export `PluginDisabledError` (`name = "PluginDisabledError"`, `Object.setPrototypeOf`).
   - Export `resolvePackageVersion(startDir?: string): string` walking up at most 5 parent directories looking for `package.json` with a non-empty string `version`, falling back to `"1.6.0"`.
   - Extend `DaemonOptions` and store fields (`sidecarMode = Boolean(options.sidecarMode)`, `enableHostConfigCheck = Boolean(options.enableHostConfigCheck)`, `hostConfigPath = options.hostConfigPath`, `hostConfigPollMs = options.hostConfigPollMs ?? 5000`, `pluginDirName = options.pluginDirName`, `onHostDisabledExit = options.onHostDisabledExit`, `version = options.version ?? resolvePackageVersion()`, `startedAt = Date.now()`, `hostConfigPollTimer: NodeJS.Timeout | null = null`).
   - In `start()`:
     - Reset `this.startedAt = Date.now()`.
     - Before `claimLockAndBindIpc()`, if `this.enableHostConfigCheck && !isPluginEnabledInHostConfig({ configPath: this.hostConfigPath, pluginDirName: this.pluginDirName })`, log `"[boot] Plugin disabled in host config; exiting cleanly"`, flush (`flushAsync` + `flush`), and throw `new PluginDisabledError()`.
     - After boot completes, call `this.startHostConfigWatcher()` (an `.unref()`'d `setInterval` when `enableHostConfigCheck && hostConfigPollMs > 0` that clears itself, logs warning, calls `await this.stop()`, and invokes `this.onHostDisabledExit?.()` on transition to `false`).
   - In `stop()`: clear `hostConfigPollTimer`.
   - In `claimLockAndBindIpc()`: wire `this.ipcServer.onQuery = () => this.getStatusSnapshot() as unknown as Record<string, unknown>;`.
   - Implement `getStatusSnapshot(): DaemonStatusSnapshot`: combines `this.stateMachine.getStatusSnapshot()` with `version`, `pid: process.pid`, `uptimeSeconds: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000))`, `sidecarMode`, `discordConnected: this._isConnected`, `reconnectAttempt`, `ipcPath: this.ipcServer.path`, `logEnabled: !this.logger.isSilent()`, and `webhookConfigured: Boolean(this.stateMachine.getEffectiveWebhookUrl())`. *(Check `DaemonLogger` for exact silent getter/flag; track `private isLogEnabled = initialLogEnabled` in `RpcDaemon` if `DaemonLogger` lacks a public getter so we don't have to modify `src/logger.ts` unnecessarily.)*
   - In `resetWatchdogTimer(status)`: when `this.sidecarMode` is `true`, if `status === PresenceStatus.IDLE || status === PresenceStatus.STOPPED`, call `this.schedulePresenceUpdate(null)` instead of `stop()`/`onWatchdogExit()`; if active, leave the sidecar running without exiting.
   - Export `runStandaloneDaemon(options?)` supporting `options?.sidecarMode || argv.includes("--sidecar")`, setting `enableHostConfigCheck: env.AGY_DISABLE_HOST_CONFIG_CHECK !== "1"`, `onHostDisabledExit: () => process.exit(0)`, and catching both `DaemonAlreadyRunningError` and `PluginDisabledError` with `process.exit(0)`. Update `if (isDirectRun)` to call `void runStandaloneDaemon()`.
2. Create `sidecars/daemon/sidecar.json` verbatim from Spec Section 5.2.
3. Create `sidecars/daemon/main.mjs`:
   ```js
   import { runStandaloneDaemon } from "../../bin/daemon.js";

   void runStandaloneDaemon({ sidecarMode: true });
   ```

- [ ] **Step 4: Run tests, typecheck, and rebuild check**

Run: `npx tsx --test tests/ipc.test.ts && npx tsc --noEmit && npm run build`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add src/daemon.ts sidecars/daemon/sidecar.json sidecars/daemon/main.mjs tests/ipc.test.ts bin/daemon.js
git commit -m "feat: add native Antigravity sidecar mode and host toggle awareness"
```

---

### Task 4: Dedicated CLI Diagnostics (`src/cli.ts` → `bin/cli.js`) & Build Wiring

**Files:**
- Create: `src/cli.ts`
- Modify: `scripts/build.mjs`
- Modify: `package.json`
- Test: `tests/cli.test.ts`

**Interfaces:**
- Consumes: `src/ipc.ts` (`getIpcAddress`, `probeSocketActive`, `sendIpcRequest`), `src/config.ts` (`getGlobalConfigPath`, `getWorkspaceConfigPath`, `loadConfigFileStrict`, `loadDaemonConfig`), `src/host-config.ts` (`getHostConfigPath`, `isPluginEnabledInHostConfig`), `src/pid-lock.ts` (`resolveDefaultPidFilePath`, `isPidAlive`), `src/logger.ts` (`resolveDefaultLogFilePath`), `src/fs-atomic.ts` (`assertNoSymlinkInChainSync`), `src/sanitizer.ts` (`sanitizeHomeDirPaths`, `sanitizeSecretText`), `src/webhook.ts` (`validateDiscordWebhookUrl`, `sendTestWebhook`), `src/types.ts` (`DaemonStatusSnapshot`).
- **CRITICAL:** MUST NOT import `src/daemon.ts`, `src/dispatch.ts`, or `@xhayper/discord-rpc`.
- Produces (`src/cli.ts`):
  - `export type CliCheckLevel = "PASS" | "WARN" | "FAIL";`
  - `export interface CliCheckResult { id: string; label: string; level: CliCheckLevel; message: string; }`
  - `export interface CliRuntimeOptions { env?: NodeJS.ProcessEnv; cwd?: string; homedir?: string; nodeVersion?: string; fetchImpl?: typeof fetch; probeDiscordIpc?: () => Promise<string[]>; queryDaemonStatus?: (ipcPath: string) => Promise<DaemonStatusSnapshot | null>; hostConfigPath?: string; globalConfigPath?: string; pidFile?: string; logFile?: string; }`
  - `export interface CliResult { exitCode: number; output: string; }`
  - `export async function runCli(argv: string[], options?: CliRuntimeOptions): Promise<CliResult>`

- [ ] **Step 1: Write failing tests in `tests/cli.test.ts`**

Cover:
- `--help`, `-h`, and empty `argv` return `exitCode: 0` with usage text mentioning `--status`, `--doctor`, `--test-webhook`.
- Mutually exclusive primary flags (e.g. `["--status", "--doctor"]`) return `exitCode: 1`.
- `--status` (text and `--json`):
  - Running mock snapshot → `exitCode: 0`, includes PID, mode, uptime, Discord connection, status, workspaces/subagents, privacy profile, `webhookConfigured: true` (or `yes`).
  - Stopped (`null`) → `exitCode: 1`, clearly reports stopped/not running.
- `--doctor` (text and `--json`):
  - All 6 checks pass (`node`, `discord-ipc`, `global-config`, `workspace-config`, `host-toggle`, `daemon-runtime`) → `exitCode: 0`.
  - Malformed global config or workspace config → `FAIL`, `exitCode: 1`.
  - Node version `"v18.19.0"` → `FAIL`, `exitCode: 1`.
  - 0 Discord IPC pipes & daemon stopped & host disabled → `WARN` (not `FAIL`), `exitCode: 0`.
  - Symlink/hardlink on PID or log file (use directory junction on Windows or symlink on POSIX) → `FAIL`, `exitCode: 1`.
  - Redaction: webhook URL `https://discord.com/api/webhooks/123456/SUPER_SECRET_TOKEN` in global config and raw `homedir` NEVER appear in either text or `--json` output (`"configured (redacted)"` and `<USER_HOME>` appear instead).
- `--test-webhook` (text and `--json`):
  - Missing webhook → `exitCode: 1`.
  - Invalid webhook URL `https://evil.example/secret-token-xyz` → `exitCode: 1`, output does NOT contain `secret-token-xyz`.
  - Workspace-only `webhookUrl` in `<cwd>/.agents/discord-rpc.json` (none in global/env) → strictly ignored, `exitCode: 1`, `fetchImpl` NOT called.
  - Valid global webhook returning `204` → `exitCode: 0`, output does NOT contain webhook token.
  - HTTP `404` or thrown network error containing token → `exitCode: 1`, zero token echo.

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test tests/cli.test.ts`
Expected: FAIL (`Cannot find module '../src/cli.js'`).

- [ ] **Step 3: Implement `src/cli.ts`, update `scripts/build.mjs` and `package.json`**

1. Implement `src/cli.ts`:
   - Parse `--status`, `--doctor`, `--test-webhook`, `--json`, `--cwd <dir>`/`--cwd=<dir>`, `--help`/`-h`. Reject multiple primary flags with `exitCode: 1`.
   - Default `probeDiscordIpc()` scans `discord-ipc-0..9`:
     - On `win32`: probes `\\.\pipe\discord-ipc-0..9` via `probeSocketActive(pipe, 30)`.
     - On Unix: checks `$XDG_RUNTIME_DIR`, `$TMPDIR`, `$TMP`, `$TEMP`, `/tmp`, plus Snap (`snap.discord`) and Flatpak (`app/com.discordapp.Discord`) subdirectories for `discord-ipc-0..9` via `fs.existsSync` + `probeSocketActive(sock, 30)`.
   - Default `queryDaemonStatus(ipcPath)` calls `sendIpcRequest<DaemonStatusSnapshot>({ __query: "status" }, 500, ipcPath)` and returns `res?.ok && res.data ? res.data : null`.
   - Check #6 (`daemon-runtime`) calls `assertNoSymlinkInChainSync()` on existing `pidFile` / `logFile` (ignoring `ENOENT`), reports PID/log path via `sanitizeHomeDirPaths(p, homedir)` and log size in bytes.
   - Pass all human-readable/JSON message strings containing paths or dynamic text through `sanitizeSecretText()` and `sanitizeHomeDirPaths(..., homedir)`.
   - Standalone `isDirectRun` guard (checks `cli.js` / `cli.ts`, excludes `test`) writes `result.output + "\n"` to `stdout` and sets `process.exitCode = result.exitCode`.
2. Update `scripts/build.mjs` to build `src/cli.ts` → `bin/cli.js` in the same `Promise.all` as `daemon.js` and `dispatch.js`, logging all 3 outputs.
3. Update `package.json`:
   - Add `"bin": { "antigravity-discord-rpc": "bin/cli.js" }`.
   - Add scripts: `"status": "node bin/cli.js --status"`, `"doctor": "node bin/cli.js --doctor"`, `"test-webhook": "node bin/cli.js --test-webhook"`.

- [ ] **Step 4: Run tests, typecheck, build, and bundle smoke check**

Run: `npx tsx --test tests/cli.test.ts && npx tsc --noEmit && npm run build && node bin/cli.js --help`
Expected: All PASS, `bin/cli.js` built and prints help with exit `0`.

- [ ] **Step 5: Commit**

```bash
git add src/cli.ts scripts/build.mjs package.json tests/cli.test.ts bin/cli.js
git commit -m "feat: add dedicated CLI diagnostics entrypoint and bundle wiring"
```

---

### Task 5: Atomic Plugin Installer (`tools/install-manifest.cjs`, `tools/install-plugin.cjs`)

**Files:**
- Create: `tools/install-manifest.cjs`
- Create: `tools/install-plugin.cjs`
- Modify: `package.json`
- Test: `tests/installer.test.ts`

**Interfaces:**
- Consumes: Node built-ins only (`node:crypto`, `node:fs`, `node:os`, `node:path`). Zero build prerequisite.
- Produces (`tools/install-manifest.cjs`, CJS exports):
  - `INSTALL_MANIFEST_FILENAME = "install-manifest.json"`
  - `INSTALL_MANIFEST_SCHEMA_VERSION = 1`
  - `DEFAULT_PLUGIN_DIR_NAME = "antigravity-discord-presence"`
  - `MANAGED_ROOT_FILES = ["plugin.json", "hooks.json", "package.json", "README.md"]`
  - `MANAGED_SUBDIRS = ["bin", "sidecars", "skills", "assets"]`
  - `PROTECTED_USER_PATHS = ["config.json", "antigravity-discord-rpc.json", "daemon.pid", "daemon.log", "daemon.log.1", "install-manifest.json", ".user-data/"]`
  - `DEFAULT_OBSOLETE_PATHS = []`
  - `ATOMIC_RETRY_BACKOFFS_MS = [100, 250, 500]`
  - `isSafeManagedRelPath(relPath)`
  - `isProtectedUserPath(relPath, protectedPaths = PROTECTED_USER_PATHS)`
  - `assertNoSymlinkPath(absPath, stopRoot)`
  - `computeFileSha256(filePath)`
  - `executeAtomicInstall({ sourceDir, targetDir, dryRun, obsoletePaths, retryBackoffsMs, beforeSwapHook })`
  - `executeUninstall({ targetDir, dryRun })`
- Produces (`tools/install-plugin.cjs`): CLI supporting `--global`, `--workspace [dir]`, `--target <dir>`, `--dry-run`, `--uninstall`, `--json`.

- [ ] **Step 1: Write failing tests in `tests/installer.test.ts`**

Using temp source & target fixtures (never real `~/.gemini/`):
- `isSafeManagedRelPath()` accepts `"bin/cli.js"`, `"sidecars/daemon/sidecar.json"`, rejects `""`, `"../evil"`, `"bin/../../evil"`, `"/abs/path"`, `"C:\\win\\file"`, `"a\0b"`.
- `isProtectedUserPath()` matches `"config.json"`, `"CONFIG.JSON"`, `"daemon.log"`, `".user-data/notes.txt"`, and does NOT match `"bin/daemon.js"`.
- `executeAtomicInstall()` fails early with `/npm run build/i` if any of `bin/daemon.js`, `bin/dispatch.js`, `bin/cli.js` is missing.
- `--dry-run` returns planned file list without creating `targetDir`.
- Fresh install writes all managed files matching source SHA-256, writes `install-manifest.json` (`schemaVersion: 1`, `pluginVersion`, `installedAt`, `protectedUserPaths`, `files`), leaves zero `.staging-*`/`.rollback-*` dirs.
- Upgrade preserves all `PROTECTED_USER_PATHS` (e.g. `antigravity-discord-rpc.json`, `daemon.log`, `.user-data/keep.txt`), removes obsolete path and stale previously-manifested file, refuses to delete an obsolete entry that matches `PROTECTED_USER_PATHS`.
- Mid-swap rollback: pass `beforeSwapHook` throwing `new Error("simulated swap failure")` on the 2nd file → throws, restores original bytes of 1st file, deletes any newly created files, leaves zero `.staging-*`/`.rollback-*` dirs.
- Symlink defense: junction/symlink at `targetDir` or managed subdir causes `executeAtomicInstall()` and `executeUninstall()` to throw.
- `executeUninstall()` deletes manifest-tracked files and `install-manifest.json`, prunes empty managed subdirs, and keeps `PROTECTED_USER_PATHS` untouched.
- CLI smoke check via `execFileSync("node", ["tools/install-plugin.cjs", "--target", tmpTarget, "--json"])` succeeds and prints `customization://<basename>` link.

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test tests/installer.test.ts`
Expected: FAIL (`Cannot find module '../tools/install-manifest.cjs'`).

- [ ] **Step 3: Implement `tools/install-manifest.cjs`, `tools/install-plugin.cjs`, and wire `package.json`**

1. Implement `tools/install-manifest.cjs` with the 4-phase atomic engine described in Spec Section 5.5 (`Phase 1: Stage & SHA-256 verify` → `Phase 2: Rollback snapshot` → `Phase 3: Atomic rename with [100, 250, 500] ms Atomics.wait backoff on EBUSY/EPERM/EACCES & full rollback on error` → `Phase 4: Atomic 0o600 install-manifest.json write, safe obsolete/removed-file cleanup skipping PROTECTED_USER_PATHS, empty subdir prune, staging/rollback purge`).
   - Use realpath-resolved `os.tmpdir()`/`os.homedir()` stopRoot handling inside `assertNoSymlinkPath()` so macOS `/var` → `/private/var` never false-positives.
   - Use `mode: 0o600` temp+rename for `install-manifest.json`.
   - Refuse replacing hardlinked files (`nlink > 1`).
2. Implement `tools/install-plugin.cjs` parsing flags (`--global` default, `--workspace [dir]`, `--target <dir>`, `--dry-run`, `--uninstall`, `--json`). Never read or write `~/.gemini/config/config.json`. Print summary + `[Antigravity Discord Rich Presence](customization://<dir>)`.
3. Add `"install:plugin": "node tools/install-plugin.cjs"` to `package.json#scripts`.

- [ ] **Step 4: Run tests**

Run: `npx tsx --test tests/installer.test.ts`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add tools/install-manifest.cjs tools/install-plugin.cjs package.json tests/installer.test.ts
git commit -m "feat: add 4-phase atomic plugin installer and manifest engine"
```

---

### Task 6: Version SSOT (`scripts/bump-version.mjs`), Marketplace Manifest, Vector Logo, & Bundled Skill

**Files:**
- Create: `scripts/bump-version.mjs`
- Create: `assets/logo.svg`
- Create: `skills/discord-rpc/SKILL.md`
- Modify: `plugin.json`
- Modify: `package.json`
- Test: `tests/bump-version.test.ts`

**Interfaces:**
- Consumes: Node built-ins only (`node:fs`, `node:path`, `node:url`).
- Produces (`scripts/bump-version.mjs`, ESM exports):
  - `export function parseSemver(raw: string)` → `{ version, major, minor, patch, prerelease } | null`
  - `export function checkChangelogHygiene(changelogText: string, expectedVersion?: string): string[]`
  - `export function checkVersionSync(rootDir?: string): { ok: boolean; version?: string; issues: string[] }`
  - `export function bumpVersion(rootDir: string, newVersion: string, options?: { dryRun?: boolean }): { version: string; updatedFiles: string[] }`
  - CLI modes: `--check`, `<newVersion> [--dry-run]`.

- [ ] **Step 1: Write failing tests in `tests/bump-version.test.ts`**

Cover:
- `parseSemver("v1.6.0-beta.2")` → `{ version: "1.6.0-beta.2", major: 1, minor: 6, patch: 0, prerelease: "beta.2" }`; invalid strings (`"1.2"`, `"abc"`, `"01.2.3"`) → `null`.
- `checkChangelogHygiene()` passes clean changelog with `## [1.6.0]` and blank line before `---`; catches missing heading and Setext heading glue (`"Some line\n---"`), ignoring `---` inside fenced code blocks.
- `checkVersionSync()` passes when `package.json#version === plugin.json#version`, fails on mismatch or invalid SemVer.
- `bumpVersion(tmpRoot, "2.0.0", { dryRun: true })` leaves files untouched; `bumpVersion(tmpRoot, "2.0.0")` updates both `package.json` and `plugin.json` with LF endings and zero BOM.
- `assets/logo.svg` exists, has `<svg` root, and renders via `@resvg/resvg-js` to a square image (`width === height && width >= 128`).

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test tests/bump-version.test.ts`
Expected: FAIL (`Cannot find module '../scripts/bump-version.mjs'`).

- [ ] **Step 3: Implement `scripts/bump-version.mjs`, `assets/logo.svg`, `skills/discord-rpc/SKILL.md`, `plugin.json`, and `package.json`**

1. Implement `scripts/bump-version.mjs` with the exact exports and CLI behavior (`--check` exits `0`/`1`; `<newVersion> [--dry-run]` validates SemVer, updates `package.json` and `plugin.json` preserving formatting and LF endings).
2. Create `assets/logo.svg`: square `256x256` SVG (`viewBox="0 0 256 256"`), transparent background, ~10% margin (`<rect x="24" y="24" width="208" height="208" rx="48" .../>`), dark `#18191C` fill, `#5865F2`→`#A78BFA` stroke gradient, crisp geometric orbit/spark glyph, `#22C55E` online status dot.
3. Create `skills/discord-rpc/SKILL.md`: YAML frontmatter (`name: discord-rpc`, `description: ...`) covering CLI diagnostics (`--status`, `--doctor`, `--test-webhook` with strict zero-secret-echo rule), privacy profiles (`stealth`/`balanced`/`showcase`, reminding `webhookUrl` is global-only), and plugin toggle/uninstall via `[Antigravity Discord Rich Presence](customization://<dir>)` (never editing `~/.gemini/config/config.json`).
4. Update `plugin.json` with strictly official top-level keys (`name`, `displayName`, `version`, `description`, `author`, `homepage`, `repository`, `logo`, `suggestedPrompts` — keeping `version` equal to current `package.json#version` `"1.5.0"` until Task 8 runs `bump-version.mjs 1.6.0`).
5. Add `"version:check": "node scripts/bump-version.mjs --check"` and `"version:bump": "node scripts/bump-version.mjs"` to `package.json#scripts`.

- [ ] **Step 4: Run tests and version check**

Run: `npx tsx --test tests/bump-version.test.ts && npm run version:check`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/bump-version.mjs assets/logo.svg skills/discord-rpc/SKILL.md plugin.json package.json tests/bump-version.test.ts
git commit -m "feat: add version SSOT script, vector logo, manifest metadata, and bundled skill"
```

---

### Task 7: Engineering Governance Docs (`AGENTS.md`, `docs/adr/`, `.gitattributes`, `README.md`) & E2E Isolation

**Files:**
- Create: `AGENTS.md`
- Create: `docs/adr/ADR-001-hybrid-dispatcher-daemon-ipc.md`
- Create: `docs/adr/ADR-002-zero-host-db-and-readonly-config.md`
- Create: `docs/adr/ADR-003-anti-av-and-security-hygiene.md`
- Create: `docs/adr/ADR-004-discord-rpc-dependency-and-roadmap.md`
- Create: `.gitattributes`
- Modify: `tests/e2e.test.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: Finalized architecture and scripts from Tasks 1–6.
- Produces: Governance docs, LF enforcement rules, isolated `tests/e2e.test.ts` safe for parallel execution with `tests/gates/bundle-budget.test.ts`.

- [ ] **Step 1: Update `tests/e2e.test.ts` for parallel safety & host isolation**

- Replace the in-place `execFileSync("node", ["scripts/build.mjs"])` test with a read-only check verifying `bin/daemon.js`, `bin/dispatch.js`, and `bin/cli.js` all exist and start with `#!/usr/bin/env node`.
- In the spawned `bin/daemon.js` env, add `AGY_DISABLE_HOST_CONFIG_CHECK: "1"` alongside existing `PLUGIN_DATA`, `AGY_IPC_PATH`, `AGY_DISCORD_PID_FILE: ""`, and `AGY_DISCORD_LOG_FILE: ""`.

- [ ] **Step 2: Create `AGENTS.md`, 4 ADRs in `docs/adr/`, `.gitattributes`, and update `README.md`**

- `AGENTS.md`: concise contract covering `L0`–`L3` module DAG, verification commands (`npx tsc --noEmit`, `npm run build`, `npm run version:check`, `npm test`, `npm run test:gates`), security/privacy redlines (0 AV redlines, 0 host DB/ASAR reads, 0 manual host `config.json` writes, `<50ms` dispatcher budget), and version sync policy. Ensure zero broken relative links.
- `docs/adr/ADR-001..004`: concise Context / Decision / Consequences records matching Spec Section 5.6.
- `.gitattributes`:
  ```gitattributes
  bin/*.js text eol=lf
  scripts/*.mjs text eol=lf
  tools/*.cjs text eol=lf
  sidecars/**/*.mjs text eol=lf
  ```
- `README.md`: add concise sections documenting native sidecar (`sidecars/daemon/sidecar.json`), CLI diagnostics (`--status`, `--doctor`, `--test-webhook`), atomic installer (`npm run install:plugin`), bundled skill (`skills/discord-rpc/SKILL.md`), and governance commands (`version:check`, `test:gates`). Ensure all relative links resolve cleanly.

- [ ] **Step 3: Verify build and isolated E2E tests**

Run: `npm run build && npx tsx --test tests/e2e.test.ts`
Expected: All PASS, exit `0`.

- [ ] **Step 4: Commit**

```bash
git add AGENTS.md docs/adr/ .gitattributes README.md tests/e2e.test.ts
git commit -m "docs: add AGENTS contract, ADRs, gitattributes, and isolate E2E tests"
```

---

### Task 8: Automated Fitness Gates (`tests/gates/*.test.ts`), Version Bump to `1.6.0`, & Final Verification

**Files:**
- Create: `tests/gates/architecture-fitness.test.ts`
- Create: `tests/gates/bundle-budget.test.ts`
- Create: `tests/gates/security-redteam.test.ts`
- Create: `tests/gates/repo-hygiene.test.ts`
- Modify: `package.json` (scripts `test:gates` and `test`; version bumped to `1.6.0` via `scripts/bump-version.mjs`)
- Modify: `plugin.json` (version bumped to `1.6.0` via `scripts/bump-version.mjs`)
- Rebuild: `bin/daemon.js`, `bin/dispatch.js`, `bin/cli.js`

**Interfaces:**
- Consumes: `esbuild`, `@resvg/resvg-js`, `scripts/bump-version.mjs` (`checkVersionSync`), `tools/install-manifest.cjs` (`isSafeManagedRelPath`, `isProtectedUserPath`, `PROTECTED_USER_PATHS`).
- Produces: 4 automated fitness gate suites wired into `npm test` and `npm run test:gates`.

- [ ] **Step 1: Write all 4 fitness gate suites**

1. **`tests/gates/architecture-fitness.test.ts`:**
   - Parse imports in `src/*.ts` (distinguishing `import type` / inline `type` specifiers from runtime imports).
   - Assert zero circular dependencies across `src/*.ts` (runtime graph).
   - Assert `L0` (`config-schema`, `sanitizer`, `fs-atomic`, `circuit-breaker`) has zero runtime local imports and zero runtime/type imports from `L1`–`L3`.
   - Assert `L1` (`types`, `logger`, `pid-lock`, `host-config`, `git`, `techstack`, `webhook`, `ipc`) never imports `L2` or `L3`.
   - Assert `src/dispatch.ts` imports ONLY `node:*`, `./ipc.js`, `./types.js`.
   - Assert `src/cli.ts` never imports `daemon.ts`, `dispatch.ts`, or `@xhayper/discord-rpc`.
   - Assert `package.json#dependencies` has ONLY `@xhayper/discord-rpc`.
   - Validate `hooks.json` (1 group `discord-presence`, no duplicate events, every command invokes `bin/dispatch.js`).
   - Validate `plugin.json` (strictly official keys: `name`, `displayName`, `version`, `description`, `author`, `homepage`, `repository`, `logo`, `suggestedPrompts`, `disabled`; `logo` exists and ends in allowed image ext; `suggestedPrompts` length 1..3 non-empty strings; `https://` `homepage` & `repository`).
   - Validate `sidecars/daemon/sidecar.json` (`command`, `args`, `restart_policy === "on_failure"`, `has_web_ui === false`, referenced script exists).
   - Validate `skills/discord-rpc/SKILL.md` YAML frontmatter contains `name` and `description`.

2. **`tests/gates/bundle-budget.test.ts`:**
   - Rebuild each of `src/daemon.ts`, `src/dispatch.ts`, `src/cli.ts` using `esbuild.build({ write: false, ...same options as scripts/build.mjs })`, normalize `\r\n` → `\n`, assert byte-exact match against `bin/daemon.js`, `bin/dispatch.js`, `bin/cli.js` (fails with `"Run npm run build"` if stale).
   - Assert size ceilings: `bin/dispatch.js <= 25_600`, `bin/cli.js <= 122_880`, `bin/daemon.js <= 1_750_000`.
   - Assert `bin/dispatch.js` contains `0` occurrences of `DaemonLogger`, `PidLockManager`, `GlobalConfigWatcher`, `isPluginEnabledInHostConfig`, `sendTaskCompletedWebhook`.
   - Assert `bin/cli.js` contains `0` occurrences of `@xhayper/discord-rpc` and `RpcDaemon`.

3. **`tests/gates/security-redteam.test.ts`:**
   - Assert `src/git.ts` contains `-c protocol.ext.allow=never`, `-c submodule.recurse=false`, `-c core.fsmonitor=false`.
   - Assert `src/dispatch.ts` contains `windowsHide: true`.
   - Strip JS/TS comments across `src/`, `tools/`, `scripts/`, `sidecars/`; assert zero AV redlines (`-WindowStyle Hidden`, `-EncodedCommand`, `Win32_Process`, `Get-CimInstance`, `Add-Type`, `WScript.Shell`).
   - Assert zero host DB/ASAR references (`app.asar`, `state.vscdb`, `conversations/*.db`) outside `src/sanitizer.ts`.
   - Assert zero write calls (`writeFileSync`, `writeFile`, `writeFileAtomicSync`, `appendFileSync`, `unlinkSync`, `rmSync`, `renameSync`) paired with `config.json` in `src/`, `tools/`, `scripts/`, `sidecars/` (excluding `install-manifest.cjs` string constants / read-only `host-config.ts`).
   - Assert `tools/install-manifest.cjs` rejects `../escape` via `isSafeManagedRelPath` and protects every entry of `PROTECTED_USER_PATHS` via `isProtectedUserPath`.

4. **`tests/gates/repo-hygiene.test.ts`:**
   - Assert `checkVersionSync(ROOT)` returns `{ ok: true, issues: [] }`.
   - Assert zero UTF-8 BOM (`0xEF 0xBB 0xBF`) across `src/`, `tests/`, `scripts/`, `tools/`, `sidecars/`, `skills/`, `docs/`, `AGENTS.md`, `README.md`, `plugin.json`, `package.json`, `hooks.json`.
   - Assert strict LF (zero `\r\n`) on `bin/*.js`, `scripts/*.mjs`, `tools/*.cjs`, `sidecars/**/*.mjs`.
   - Assert all relative Markdown links across `README.md`, `AGENTS.md`, `skills/discord-rpc/SKILL.md`, and `docs/**/*.md` resolve to existing files (skipping fenced code blocks, ignoring `http(s)://`, `mailto:`, `file://`, `customization://`, `sidecar://`, `#anchor-only`, and stripping `#fragment`).
   - Assert `assets/logo.svg` starts/contains `<svg` and renders via `@resvg/resvg-js` to a square PNG `>= 128x128`.

- [ ] **Step 2: Wire `package.json`, bump version to `1.6.0`, and rebuild bundles**

1. Update `package.json#scripts`:
   - `"test:gates": "tsx --test tests/gates/*.test.ts"`
   - `"test": "tsx --test tests/*.test.ts tests/gates/*.test.ts"`
2. Run: `node scripts/bump-version.mjs 1.6.0 && npm run build`

- [ ] **Step 3: Run full verification gate & smoke checks**

Run:
```bash
npx tsc --noEmit && npm run build && npm run version:check && npm test && npm run test:gates && node bin/cli.js --doctor && node tools/install-plugin.cjs --dry-run
```
Expected: `tsc` exit `0`, `build` emits all 3 bundles, `version:check` reports `1.6.0` OK, `npm test` and `npm run test:gates` pass (only pre-existing Unix-only socket skip allowed on `win32`), `--doctor` exits `0` with zero secret leakage, `--dry-run` exits `0` with zero filesystem mutation.

- [ ] **Step 4: Commit**

```bash
git add tests/gates/ package.json plugin.json bin/daemon.js bin/dispatch.js bin/cli.js
git commit -m "feat: add automated fitness gates and bump to v1.6.0"
```

---

## Self-Review Check Notes
- **Spec coverage:** Section 5.1 (Task 1), 5.2 (Task 3), 5.3 (Task 6), 5.4 (Tasks 2 & 4), 5.5 (Task 5), 5.6 (Tasks 6 & 7), 5.7 (Task 8) — 100% covered.
- **Builder-check fixes preserved:** `src/sanitizer.ts` `L0` import fix in Task 1; `tests/e2e.test.ts` race removal + `AGY_DISABLE_HOST_CONFIG_CHECK: "1"` in Task 7.
- **Type consistency:** `HostConfigCheckOptions`, `IpcQueryPayload`, `StateStatusSnapshot`, `DaemonStatusSnapshot`, `IpcResponseEnvelope`, `PluginDisabledError`, `resolvePackageVersion`, `runStandaloneDaemon`, `CliRuntimeOptions`, `CliResult`, `runCli`, `executeAtomicInstall`, `executeUninstall`, `checkVersionSync`, `bumpVersion` match verbatim across producer and consumer tasks.
- **No `bin/` race:** `tests/e2e.test.ts` no longer runs `scripts/build.mjs` in place, so `tests/gates/bundle-budget.test.ts` can run safely in parallel during `npm test`.
