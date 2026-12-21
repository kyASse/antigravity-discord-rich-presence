# Design Document: Phase B — Native Antigravity Plugin Experience & Engineering Governance (`v1.6.0`)

- **Date:** 2026-12-21
- **Target Branch (post-approval):** `feat/phase-b-native-governance` (from synced `development`)
- **Target Version:** `1.6.0`
- **Status:** Approved
- **Related Docs:**
  - [Obsidian Prism Learnings & Development Analysis](../../2026-12-13-obsidian-prism-learnings-and-development-analysis.md)
  - [Phase A Hardening Design Spec](./2026-12-13-phase-a-hardening-design.md)

---

## 1. Intent & The Why

Following the completion of Phase A (`v1.5.0`), `antigravity-discord-rich-presence` has production-grade under-the-hood primitives in place: hardened Git flags, expanded sensitive path and secret redaction, atomic `0o600` symlink-safe file I/O (`src/fs-atomic.ts`), cold-start PID locking (`src/pid-lock.ts`), rotating redacted logging (`src/logger.ts`), per-subsystem circuit breakers (`src/circuit-breaker.ts`), declarative config SSOT with global hot-reload (`src/config-schema.ts`, `GlobalConfigWatcher`), `~15.4 KB` dispatcher bundle (`bin/dispatch.js`), and `177` passing tests.

However, from the perspective of an Antigravity user, Marketplace reviewer, or maintainer, four product and governance gaps remain:

1. **Hook-Only Lifecycle & Host Toggle Blindness:** The daemon only runs when auto-spawned by a hook in `src/dispatch.ts`, has no native Antigravity `sidecars/daemon/sidecar.json` manifest, and does not observe whether the user disabled the plugin in `~/.gemini/config/config.json` (leaving Discord Rich Presence stuck until timeout or manual kill).
2. **Incomplete Plugin Presentation & Agent Ergonomics:** `plugin.json` lacks `logo`, `homepage`, and `suggestedPrompts`, and there is no bundled `skills/discord-rpc/SKILL.md` to help users inspect status, adjust privacy profiles, or test webhooks through chat.
3. **No Self-Service CLI Diagnostics:** Troubleshooting requires inspecting raw files and logs manually; there is no `--status`, `--doctor`, or `--test-webhook` interface or live IPC status query endpoint.
4. **Manual Installation & Missing Automated Governance:** Installing/upgrading still relies on manual `git clone`/`git pull` without protected user paths or rollback safety, version numbers are synced manually across `package.json` and `plugin.json`, and there is no `AGENTS.md`, `docs/adr/`, or `tests/gates/` fitness-gate suite preventing architectural, bundle-size, security, or hygiene regressions.

**Phase B (`v1.6.0`)** is a **project-sized** deliverable spanning all four approved pillars in one cohesive release, lifting the repository from a hook-based plugin into a native, Marketplace-ready, self-diagnosing, and automatically governed Antigravity plugin.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Native Antigravity Sidecar & Read-Only Host Toggle Awareness:** Add `sidecars/daemon/sidecar.json` and thin launcher `sidecars/daemon/main.mjs`, introduce read-only `src/host-config.ts` (`isPluginEnabledInHostConfig`) with dynamic `<dir>` detection and `statSync` caching, and add `--sidecar` mode in `RpcDaemon` so sidecar-managed daemons stay alive across idle periods (clearing Discord presence instead of exiting into a respawn loop) while cleanly calling `clearActivity()` and exiting `0` if the plugin is disabled in host `config.json`. Preserve hook auto-spawn fallback for workspace-scoped and standalone installs.
- **Marketplace-Ready Manifest, Vector Logo & Bundled Skill:** Complete `plugin.json` with strictly official Antigravity top-level fields (`logo: "assets/logo.svg"`, `homepage`, and 3 `suggestedPrompts`), add a crisp square `assets/logo.svg` high-contrast vector logo, and add `skills/discord-rpc/SKILL.md`.
- **Live IPC Status Query & Dedicated CLI Diagnostics (`bin/cli.js`):** Extend `src/ipc.ts`, `src/state.ts`, and `src/daemon.ts` with a lightweight request-response status query (`__query: "status"`), add `sendTestWebhook()` to `src/webhook.ts`, and build `src/cli.ts` -> `bin/cli.js` supporting `--status`, `--doctor`, `--test-webhook`, `--json`, `--cwd`, and `--help` while keeping `src/dispatch.ts` (`bin/dispatch.js`) completely untouched and well within the `<50ms` cold-start budget.
- **Atomic Installer, Version SSOT & Engineering Governance:** Add zero-dependency `tools/install-manifest.cjs` and `tools/install-plugin.cjs` (4-phase atomic staging -> SHA-256 verify -> rollback snapshot -> Windows retry-backoff swap, supporting `--global`, `--workspace`, `--target`, `--dry-run`, `--uninstall`, `--json`, protecting `PROTECTED_USER_PATHS`, cleaning `obsoletePaths`, and never touching host `config.json`), `scripts/bump-version.mjs` (`--check`, `<version> [--dry-run]`), `AGENTS.md`, `docs/adr/ADR-001..004`, `.gitattributes` (enforcing LF on shebang/runtime scripts), and 4 fitness gate suites under `tests/gates/`.

### Non-Goals
- Changing Discord Rich Presence card visuals/copy, displaying `modelName`, or adding error/failure/cancellation webhooks (unchanged from `v1.5.0`).
- Building a visual Sidecar Web UI (`has_web_ui: true`) or MCP App (`ui://`) control center (deferred to Phase C `v2.0.0`).
- Migrating `@xhayper/discord-rpc` to a native zero-dependency `node:net` Discord IPC client or adding non-Discord webhooks + SSRF/DNS-rebinding guards (deferred to Phase C `v2.0.0`).
- CDP DOM injection, shortcut patching, native C#/Swift installers, or multi-locale i18n.

### Anti-Goals
- Introducing any new runtime npm dependencies (`package.json#dependencies` must remain solely `@xhayper/discord-rpc`).
- Importing `host-config.ts`, `config.ts`, `webhook.ts`, `sanitizer.ts`, `logger.ts`, `pid-lock.ts`, or `cli.ts` into `src/dispatch.ts` (must preserve the `<50ms` hook budget and `<= 25 KB` bundle ceiling).
- Ever writing or mutating `~/.gemini/config/config.json` from the daemon, CLI, skill, or installer (strictly read-only in `src/host-config.ts` only).
- Accessing host `app.asar`, `state.vscdb`, or live `conversations/*.db`.
- Introducing any AV redlines (`-WindowStyle Hidden`, `-EncodedCommand`, `Win32_Process`, `Get-CimInstance`, `Add-Type`, `WScript.Shell`).
- Leaking raw webhook URLs/tokens or raw user home directory paths in CLI `--status`, `--doctor`, or `--test-webhook` output.
- Breaking any existing tests or mutating the user's real `~/.gemini/` directory during `npm test`.

---

## 3. Approaches Considered

### Approach 1 (Selected): Modular TypeScript Runtime (`bin/cli.js` Separate) + Standalone Zero-Dep Node Tooling
Add focused runtime modules (`src/host-config.ts`, `src/cli.ts` -> `bin/cli.js`, IPC `__query: "status"`), a thin native sidecar wrapper (`sidecars/daemon/sidecar.json` + `sidecars/daemon/main.mjs`), standalone zero-dep Node tooling (`tools/install-manifest.cjs`, `tools/install-plugin.cjs`, `scripts/bump-version.mjs`), and `tests/gates/`.

- **Pros:** Keeps `src/dispatch.ts` (`bin/dispatch.js`) at `~15.4 KB` with zero added cold-start overhead; prevents `esbuild` from bundling `@xhayper/discord-rpc` into `bin/cli.js`; prevents sidecar/watchdog respawn loops cleanly; lets the installer and version checker run on fresh clones with zero build prerequisites; keeps the installer manifest engine directly unit-testable.
- **Trade-offs:** Adds a third `esbuild` entrypoint (`bin/cli.js`) and a thin `sidecars/daemon/main.mjs` launcher wrapper.

### Approach 2 (Rejected): Single-Bundle Dispatcher (`bin/dispatch.js`) + Diagnostics
Merge `--status`, `--doctor`, and `--test-webhook` into `src/dispatch.ts`, place `isPluginEnabledInHostConfig` inside `src/config.ts`, and write a flat single-file `tools/install-plugin.cjs`.

- **Pros:** Fewer bundle artifacts (`bin/daemon.js` and `bin/dispatch.js` only).
- **Cons:** Breaks strict `L3` isolation of `src/dispatch.ts`, pulls config/webhook/sanitizer/fs-atomic code into every hook invocation (hurting the `<50ms` budget), and makes the installer harder to unit-test safely.

### Approach 3 (Rejected): Compile Installer and Version Bumper via TypeScript & `esbuild`
Write `src/installer.ts` -> `bin/install.js` and `src/bump-version.ts` so they can import `src/fs-atomic.ts` directly without duplicating atomic rename helpers.

- **Pros:** Single language across tooling and zero helper duplication.
- **Cons:** Introduces a build prerequisite before `install:plugin` or `version:check` can execute on a fresh clone/CI checkout, ships release/install tooling inside runtime `bin/`, and diverges from the repository convention (`tools/install-plugin.cjs` + `scripts/bump-version.mjs`).

---

## 4. Constraints & Updated Acyclic Module DAG (`L0` -> `L3`)

- **Target Runtime & Build:** Node.js `>= 20.0.0`, TypeScript `ES2022` / `ESNext` ESM (`tsconfig.json`), bundled via `scripts/build.mjs` (`esbuild`) into 3 entrypoints:
  - `bin/daemon.js` (from `src/daemon.ts`)
  - `bin/dispatch.js` (from `src/dispatch.ts`)
  - `bin/cli.js` (from `src/cli.ts`)
- **Standalone Node Scripts (zero npm runtime deps, not bundled by `esbuild`):**
  - `sidecars/daemon/main.mjs` (ESM)
  - `scripts/bump-version.mjs` (ESM)
  - `tools/install-manifest.cjs` (CJS)
  - `tools/install-plugin.cjs` (CJS)
- **Strict Acyclic Layering (`L0` -> `L3`):**

| Layer | Modules | Allowed Imports |
| :--- | :--- | :--- |
| **`L0` (Pure Primitives & Contracts)** | `src/config-schema.ts`, `src/sanitizer.ts`, `src/fs-atomic.ts`, `src/circuit-breaker.ts` | Node built-ins only at runtime; zero imports (runtime or type) from `L1`–`L3` *(type-only `import type` between `L0` modules permitted — e.g. update `src/sanitizer.ts` line 3 from `./types.js` to `import type { PrivacyProfile } from "./config-schema.js"`)* |
| **`L1` (Domain Leaf Services)** | `src/types.ts`, `src/logger.ts`, `src/pid-lock.ts`, `src/host-config.ts` *(new)*, `src/git.ts`, `src/techstack.ts`, `src/webhook.ts`, `src/ipc.ts` | `L0` + `src/types.ts` (never `config.ts`, `state.ts`, `daemon.ts`, `dispatch.ts`, `cli.ts`) |
| **`L2` (Config & State Orchestration)** | `src/config.ts`, `src/state.ts` | `L0` + `L1` |
| **`L3` (Entrypoints)** | `src/dispatch.ts`, `src/daemon.ts`, `src/cli.ts` *(new)* | `dispatch.ts`: **only** `node:*`, `./ipc.js`, `./types.js`. `daemon.ts`: `L0`–`L2` + `@xhayper/discord-rpc`. `cli.ts`: `L0`–`L2` (`ipc.ts`, `config.ts`, `host-config.ts`, `pid-lock.ts`, `logger.ts`, `sanitizer.ts`, `webhook.ts`, `fs-atomic.ts`, `types.ts`) — **never** imports `daemon.ts`, `dispatch.ts`, or `@xhayper/discord-rpc` |

> **Bundle Isolation Rule:** `src/cli.ts` must never import `src/daemon.ts` (directly or transitively), otherwise `esbuild` will pull `@xhayper/discord-rpc` (~1.4 MB) into `bin/cli.js`.

---

## 5. Detailed Component Design

### 5.1 Read-Only Host Toggle Detection (`src/host-config.ts`, Layer `L1`)

Reads `~/.gemini/config/config.json` strictly read-only to detect when the user disables the plugin in Antigravity's Customizations UI:

- **`DEFAULT_PLUGIN_DIR_NAMES = ["antigravity-discord-presence", "antigravity-discord-rich-presence"] as const`**
- **`getHostConfigPath(homedir?: string): string`:** Returns `path.join(homedir ?? os.homedir(), ".gemini", "config", "config.json")`.
- **`inferInstalledPluginDirName(modulePath?: string): string | undefined`:** Resolves `modulePath` (defaulting to `fileURLToPath(import.meta.url)`), splits path segments, and finds the `plugins` directory segment (case-insensitive on `win32`). If a child segment immediately follows `plugins`, returns that segment `<dir>`. This handles custom install folder names and Marketplace numeric catalog ID directories automatically.
- **`isPluginEnabledInHostConfig(options?: HostConfigCheckOptions): boolean`:**
  ```ts
  export interface HostConfigCheckOptions {
      configPath?: string;
      pluginDirName?: string;
      fallbackDirNames?: readonly string[];
      maxBytes?: number; // default 2 * 1024 * 1024 (2 MB)
  }
  ```
  - Strictly read-only (`fs.statSync` + `fs.readFileSync`; never opens for writing).
  - Bounded `statSync` cache (`Map` capped at 16 entries, LRU eviction via delete+reinsert), keyed by `${path.resolve(configPath)}\0${candidateKeys.join(",")}`, validated with signature `${st.mtimeMs}:${st.size}:${st.ctimeMs}`.
  - Fails open (`true`) on `ENOENT`, non-regular file, `st.size > maxBytes`, JSON parse error, or missing/non-object `raw.plugins`.
  - Strips a leading UTF-8 BOM (`\uFEFF`) before `JSON.parse`.
  - Builds ordered `candidateKeys`: explicit `options.pluginDirName` (or `inferInstalledPluginDirName()` if omitted), followed by unique entries from `options.fallbackDirNames ?? DEFAULT_PLUGIN_DIR_NAMES`.
  - Inspects `raw.plugins[key]` in priority order using own-property lookup (`Object.prototype.hasOwnProperty.call`). For the **first** key present as a non-null object: returns `false` if `entry.enabled === false`, `true` if `entry.enabled === true`. If no matching entry exists, returns `true`.
- **`clearHostConfigCache(): void`:** Clears the bounded cache for deterministic unit tests.

### 5.2 Native Antigravity Sidecar (`sidecars/daemon/sidecar.json`, `sidecars/daemon/main.mjs`, `src/daemon.ts`)

1. **`sidecars/daemon/sidecar.json`:**
   ```json
   {
     "command": "node",
     "args": ["main.mjs"],
     "restart_policy": "on_failure",
     "display_name": "Antigravity Discord Rich Presence Daemon",
     "description": "Manages real-time Discord Rich Presence, multi-workspace isolation, and local IPC for Antigravity.",
     "has_web_ui": false
   }
   ```
   *(Engineering call: use `restart_policy: "on_failure"` instead of `"always"` so a clean `exit 0` after plugin disable or duplicate-daemon yield does not trigger an endless host restart loop.)*

2. **`sidecars/daemon/main.mjs`:**
   - Thin ESM launcher invoking the standalone daemon entrypoint exported by `bin/daemon.js`:
     ```js
     import { runStandaloneDaemon } from "../../bin/daemon.js";

     runStandaloneDaemon({ sidecarMode: true });
     ```
   - Checks `isDirectRun` inside `src/daemon.ts` so importing `bin/daemon.js` from `sidecars/daemon/main.mjs` does **not** double-start the daemon.

3. **`src/daemon.ts` Updates:**
   - Export `PluginDisabledError extends Error` (name `"PluginDisabledError"`).
   - Export `resolvePackageVersion(startDir?: string): string` (walks up from `import.meta.url` to find nearest `package.json#version`, falling back to `"1.6.0"`).
   - Export `runStandaloneDaemon(options?: { sidecarMode?: boolean; argv?: string[]; env?: NodeJS.ProcessEnv }): Promise<void>`:
     - Supports `--sidecar` CLI flag as well as `options.sidecarMode`.
     - Loads config, PID lock path, log path, and sets `enableGlobalConfigWatch: true`, `enableHostConfigCheck: env.AGY_DISABLE_HOST_CONFIG_CHECK !== "1"`.
     - Registers full shutdown signals via `registerDaemonShutdownSignals(shutdown)`.
     - Catches `DaemonAlreadyRunningError` and `PluginDisabledError` and exits `0` cleanly (never triggering `on_failure` restart).
     - Keeps top-level `if (isDirectRun) { void runStandaloneDaemon(); }` so existing `node bin/daemon.js [--sidecar]` execution from `src/dispatch.ts` and tests continues working unchanged.
   - Extend `DaemonOptions`:
     - `sidecarMode?: boolean` (default `false`)
     - `enableHostConfigCheck?: boolean` (default `false` in constructor for unit test isolation; `true` in `runStandaloneDaemon` unless `AGY_DISABLE_HOST_CONFIG_CHECK === "1"`)
     - `hostConfigPath?: string`
     - `hostConfigPollMs?: number` (default `5000`)
     - `pluginDirName?: string`
     - `onHostDisabledExit?: () => void`
     - `version?: string`
   - **Startup Host Check:** At the beginning of `start()`, if `enableHostConfigCheck` is true and `!isPluginEnabledInHostConfig({ configPath: this.hostConfigPath, pluginDirName: this.pluginDirName })`, log `[boot] Plugin disabled in host config; exiting cleanly`, flush the logger (`flushAsync` + `flush`), and throw `new PluginDisabledError()`.
   - **Runtime Host Toggle Polling:** After boot completes, if `enableHostConfigCheck && hostConfigPollMs > 0`, start an `.unref()`'d `setInterval` calling `isPluginEnabledInHostConfig(...)`. On transition to `false`, clear the interval, log a warning, execute `await this.stop()` (which invokes `clearActivity()`, destroys Discord RPC client, stops IPC, releases PID lock, flushes logs), and invoke `this.onHostDisabledExit?.()` (`process.exit(0)` in standalone mode). Clear the interval in `stop()`.
   - **Sidecar Mode vs Inactivity Watchdog:**
     - When `sidecarMode === false`: existing 2-tier exit watchdog (`watchdogMs` / `activeWatchdogMs` -> `stop()` + `onWatchdogExit()`).
     - When `sidecarMode === true`: watchdog timer does **not** call `stop()` or exit the process. Instead, when `watchdogMs` elapses while `status === PresenceStatus.IDLE` (or `STOPPED`), it calls `this.schedulePresenceUpdate(null)` to clear stale Discord presence while keeping the sidecar alive and listening on IPC for the next session. *(If status is still active when `activeWatchdogMs` fires, it leaves the sidecar running and re-arms nothing until the next hook/idle transition.)*
   - **Sidecar + Hook Coexistence:** Existing `PidLockManager` + `IpcServer` arbitration handles both launch orders:
     - Sidecar starts first -> hooks deliver directly over IPC (`<5ms`), zero duplicate daemon spawns.
     - Hook auto-spawn starts first (or workspace-scoped install without global sidecar) -> sidecar detects active lock/IPC, forwards any initial payload, and yields with `exit 0`.

### 5.3 Marketplace-Ready `plugin.json`, `assets/logo.svg`, & Bundled Skill (`skills/discord-rpc/SKILL.md`)

1. **`plugin.json`:**
   - Contains **strictly** official Antigravity top-level keys (no unknown keys):
     ```json
     {
       "name": "antigravity-discord-presence",
       "displayName": "Antigravity Discord Rich Presence",
       "version": "1.6.0",
       "description": "Real-time Discord Rich Presence for Antigravity App showing agent status, project, tech stack, and activity.",
       "author": "Antigravity Engineering",
       "homepage": "https://github.com/kyASse/antigravity-discord-rich-presence#readme",
       "repository": "https://github.com/kyASse/antigravity-discord-rich-presence",
       "logo": "assets/logo.svg",
       "suggestedPrompts": [
         "Check my Discord Rich Presence daemon status and connection",
         "Switch Discord RPC privacy profile to stealth for this workspace",
         "Test my Discord webhook notification setup"
       ]
     }
     ```
2. **`assets/logo.svg`:**
   - Square `256x256` SVG (`viewBox="0 0 256 256"`), transparent background, ~10% outer margin (`x="24" y="24" width="208" height="208" rx="48"`), dark high-contrast squircle `#18191C` with `#5865F2`→`#A78BFA` stroke gradient, stylized orbit/spark glyph representing Antigravity + Discord presence, and a `#22C55E` online status indicator dot. Reads cleanly on both light and dark Antigravity themes.
   - Validated in `tests/gates/repo-hygiene.test.ts` by rendering via existing devDependency `@resvg/resvg-js` to confirm valid SVG and square output `>= 128x128`.
3. **`skills/discord-rpc/SKILL.md`:**
   - YAML frontmatter with `name: discord-rpc` and concise `description`.
   - Guides the agent to:
     - Check status, run diagnostics, or test webhooks via `node "<plugin-dir>/bin/cli.js" --status`, `--doctor`, or `--test-webhook` (never printing or echoing raw webhook URLs/tokens).
     - Update privacy profiles (`stealth` / `balanced` / `showcase`) safely in `<workspace>/.agents/discord-rpc.json` or `~/.gemini/antigravity-discord-rpc.json` (explicitly warning that `webhookUrl` is global-only and ignored in workspace files).
     - Enable, disable, or uninstall the plugin by surfacing `[Antigravity Discord Rich Presence](customization://<dir>)` (explicitly warning never to edit `~/.gemini/config/config.json`).

### 5.4 Live IPC Query Protocol & CLI Diagnostics (`src/types.ts`, `src/ipc.ts`, `src/state.ts`, `src/daemon.ts`, `src/webhook.ts`, `src/cli.ts` -> `bin/cli.js`)

1. **`src/types.ts`:**
   Add query & snapshot interfaces:
   ```ts
   export interface IpcQueryPayload {
       __query: "status";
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
   }
   ```

2. **`src/ipc.ts`:**
   - Add optional callback on `IpcServer`:
     ```ts
     public onQuery?: (query: IpcQueryPayload) => Record<string, unknown> | Promise<Record<string, unknown>>;
     ```
   - In the socket line handler: after `JSON.parse(trimmed)`, if `parsed && typeof parsed === "object" && typeof parsed.__query === "string"`:
     - If `this.onQuery` is set and `parsed.__query === "status"`, call `const data = await this.onQuery(parsed as IpcQueryPayload)` and reply `JSON.stringify({ ok: true, data }) + "\n"`.
     - Otherwise reply `JSON.stringify({ ok: false, error: "unsupported_query" }) + "\n"`.
     - Preserve existing `this.onMessage(payload)` -> `{ ok: true }` behavior unchanged for all hook payloads.
   - Export `sendIpcRequest<T = unknown>(payload: Record<string, unknown>, timeoutMs = 1000, socketPath?: string): Promise<{ ok: boolean; data?: T; error?: string } | null>`:
     - Opens connection, writes `JSON.stringify(payload) + "\n"`, buffers until the first newline-delimited JSON response, parses it, cleans up/destroys socket, and returns the parsed envelope (or `null` on timeout, error, EOF without JSON, or malformed JSON).

3. **`src/state.ts` & `src/daemon.ts`:**
   - Add `getStatusSnapshot(): StateStatusSnapshot` to `PresenceStateMachine`: reads current status, active workspace count, total active subagents, active workspace display name (already sanitized through privacy rules / omitted in `stealth`), effective privacy profile, and `currentDetails` / `currentState` without mutating state or exposing raw filesystem paths.
   - Track `private startedAt = Date.now()` in `RpcDaemon` (reset in `start()`).
   - Add `getStatusSnapshot(): DaemonStatusSnapshot` to `RpcDaemon` (derives `webhookConfigured` from `Boolean(this.stateMachine.getEffectiveWebhookUrl())` or effective global/env `webhookUrl` — never exposes the URL itself).
   - Wire `this.ipcServer.onQuery = () => this.getStatusSnapshot() as unknown as Record<string, unknown>;` in `claimLockAndBindIpc()`.

4. **`src/webhook.ts`:**
   - Extract shared internal HTTP POST delivery helper (`postDiscordWebhookPayload`) used by both `sendTaskCompletedWebhookDetailed()` and new `sendTestWebhook()`.
   - Export `sendTestWebhook(webhookUrl: string | undefined, options?: SendWebhookOptions): Promise<WebhookDeliveryResult>`:
     - Validates via `validateDiscordWebhookUrl(webhookUrl)`.
     - Sends a distinct test embed (`color: 0x5865f2`, `title: "Antigravity Discord RPC — Webhook Test"`, fields confirming test status & UTC timestamp, footer `{ text: "Antigravity Discord Rich Presence" }`).
     - Returns `{ ok, statusCode?, reason? }` with zero URL/token leakage.

5. **`src/cli.ts` -> `bin/cli.js`:**
   - Export `runCli(argv: string[], options?: CliRuntimeOptions): Promise<{ exitCode: number; output: string }>` with injectable dependencies (`env`, `cwd`, `homedir`, `fetchImpl`, `probeDiscordIpc`, `queryDaemonStatus`, `hostConfigPath`, `globalConfigPath`, `pidFile`, `logFile`) for fast, isolated unit tests.
   - Primary flags (mutually exclusive; `--help` / `-h` or no flags prints usage and exits `0`):
     - **`--status [--json]`:** Queries `sendIpcRequest<DaemonStatusSnapshot>({ __query: "status" }, 500, ipcPath)`. Formats running/stopped status, PID, mode (`sidecar` / `hook`), uptime, Discord connection state, presence status, details/state, workspaces/subagents count, effective privacy profile, and `webhookConfigured` (`yes`/`no`). All string outputs pass through `sanitizeHomeDirPaths()` and `sanitizeSecretText()`. Exit `0` if daemon is running, `1` if stopped.
     - **`--doctor [--json] [--cwd <dir>]`:** Executes 6 strictly read-only checks returning `PASS` / `WARN` / `FAIL`:
       1. **Node.js Runtime:** `>= 20.0.0` -> `PASS`, else `FAIL`.
       2. **Discord IPC Endpoints (`discord-ipc-0..9`):** On Windows probes `\\.\pipe\discord-ipc-0..9` using `probeSocketActive` (`30ms` timeout); on Unix scans `$XDG_RUNTIME_DIR`, `$TMPDIR`, `$TMP`, `$TEMP`, `/tmp`, plus common Snap/Flatpak Discord subdirs for `discord-ipc-0..9` sockets. `>= 1` reachable -> `PASS`, `0` -> `WARN`.
       3. **Global Config (`~/.gemini/antigravity-discord-rpc.json`):** Uses `loadConfigFileStrict()`. Valid or missing -> `PASS`; malformed/unreadable -> `FAIL`.
       4. **Workspace Config (`<cwd>/.agents/discord-rpc.json`):** Uses `loadConfigFileStrict()`. Valid or missing -> `PASS`; malformed/unreadable -> `FAIL`.
       5. **Host Plugin Toggle:** Uses `isPluginEnabledInHostConfig()`. Enabled -> `PASS`; explicitly disabled -> `WARN`.
       6. **Daemon & Runtime Files:** Checks live IPC status query + PID lockfile symlink safety (`assertNoSymlinkInChainSync`) + log file path/size (with `sanitizeHomeDirPaths()`). Symlink/hardlink violation -> `FAIL`; daemon stopped -> `WARN`; daemon running -> `PASS`.
       - Also prints sanitized effective config summary (`webhookUrl` displayed strictly as `"configured (redacted)"` or `"not configured"`).
       - Exit code: `1` if any check is `FAIL`, `0` otherwise.
     - **`--test-webhook [--json]`:** Loads config via `loadDaemonConfig({ env, globalConfigPath })` (global + env only — never reads `webhookUrl` from workspace config). If missing or fails `validateDiscordWebhookUrl()`, reports actionable message without echoing the raw URL and exits `1`. Calls `sendTestWebhook()` and reports `ok` + `statusCode` or `reason`. Exit `0` on success, `1` on failure.
   - Standalone execution guard (`isDirectRun` checking `cli.js` / `cli.ts`) writes `output` to `stdout` and sets `process.exitCode = exitCode`.
   - Update `scripts/build.mjs` to bundle `src/cli.ts` -> `bin/cli.js` alongside `bin/daemon.js` and `bin/dispatch.js`.
   - Update `package.json`: add `"bin": { "antigravity-discord-rpc": "bin/cli.js" }` and scripts `"status"`, `"doctor"`, `"test-webhook"`.

### 5.5 Atomic Plugin Installer (`tools/install-manifest.cjs`, `tools/install-plugin.cjs`)

Zero-dependency CommonJS tooling usable directly on a fresh clone without requiring TypeScript compilation:

1. **`tools/install-manifest.cjs`:**
   - Constants:
     - `INSTALL_MANIFEST_FILENAME = "install-manifest.json"`
     - `INSTALL_MANIFEST_SCHEMA_VERSION = 1`
     - `DEFAULT_PLUGIN_DIR_NAME = "antigravity-discord-presence"`
     - `MANAGED_ROOT_FILES = ["plugin.json", "hooks.json", "package.json", "README.md"]`
     - `MANAGED_SUBDIRS = ["bin", "sidecars", "skills", "assets"]`
     - `PROTECTED_USER_PATHS = ["config.json", "antigravity-discord-rpc.json", "daemon.pid", "daemon.log", "daemon.log.1", "install-manifest.json", ".user-data/"]`
     - `DEFAULT_OBSOLETE_PATHS = []` (extensible SSOT list validated against `isProtectedUserPath` and `isSafeManagedRelPath`)
     - `ATOMIC_RETRY_BACKOFFS_MS = [100, 250, 500]`
   - Security helpers:
     - `isSafeManagedRelPath(relPath)`: rejects non-strings, empty strings, NUL bytes, absolute paths, drive letters (`C:`), leading `/` or `\`, and any `..` traversal segment.
     - `isProtectedUserPath(relPath, protectedPaths)`: case-insensitive normalized match covering both exact file and directory prefix rules (`/`).
     - `assertNoSymlinkPath(absPath, stopRoot)`: checks path segments from `stopRoot` via `fs.lstatSync`, rejecting symlinks (and hardlinks `nlink > 1` on files when replacing). Uses realpath-normalized `tmpdir`/`homedir` compatibility matching `src/fs-atomic.ts`.
   - `executeAtomicInstall({ sourceDir, targetDir, dryRun = false, obsoletePaths = DEFAULT_OBSOLETE_PATHS, retryBackoffsMs = ATOMIC_RETRY_BACKOFFS_MS, beforeSwapHook })`:
     - Validates required runtime bundles (`bin/daemon.js`, `bin/dispatch.js`, `bin/cli.js`) exist in `sourceDir`; fails early with `"Missing built bundle <rel>. Run npm run build first."`.
     - Collects managed file list from `MANAGED_ROOT_FILES` + recursive walk of `MANAGED_SUBDIRS` (skipping excluded/temp/protected files and verifying every relPath via `isSafeManagedRelPath`).
     - In `dryRun` mode: returns planned actions without touching `targetDir`.
     - **Phase 1 (Stage & SHA-256 Verify):** Creates `.staging-<pid>-<rand>` inside `targetDir`, copies each managed file preserving structure, verifies SHA-256 of source === staged copy.
     - **Phase 2 (Rollback Snapshot):** Copies any pre-existing non-protected target files that will be replaced into `.rollback-<pid>-<rand>`.
     - **Phase 3 (Atomic Swap w/ Retry Backoff):** Moves staged files into place with bounded retry (`EBUSY`, `EPERM`, `EACCES`) using `Atomics.wait`. Optional `beforeSwapHook(relPath, index)` enables deterministic rollback unit tests. On any error, restores every snapshotted file from `.rollback-*`, removes any newly created files, cleans up staging/rollback dirs, and rethrows.
     - **Phase 4 (Manifest, Obsolete Cleanup & Purge):** Writes `install-manifest.json` (`0o600` via temp+rename) storing `{ schemaVersion, pluginVersion, installedAt, protectedUserPaths, files: Record<relPath, { sha256, size }> }`. Removes safe non-protected obsolete paths and any file listed in the previous manifest that is no longer present in the new managed list, pruning empty managed subdirectories. Deletes `.staging-*` and `.rollback-*`.
   - `executeUninstall({ targetDir, dryRun = false })`:
     - Reads `install-manifest.json`; deletes only manifest-listed non-protected safe files (refusing symlinks) and `install-manifest.json`, prunes empty managed subdirs, and leaves every `PROTECTED_USER_PATHS` entry intact.

2. **`tools/install-plugin.cjs`:**
   - Flags:
     - `--global` (default when no target flag given -> `~/.gemini/config/plugins/antigravity-discord-presence`)
     - `--workspace [dir]` (`<dir || process.cwd()>/.agents/plugins/antigravity-discord-presence`)
     - `--target <dir>` (explicit target directory)
     - `--dry-run`
     - `--uninstall`
     - `--json`
   - Never reads or writes `~/.gemini/config/config.json`.
   - Outputs human-readable summary (or JSON) including the `[Antigravity Discord Rich Presence](customization://<dir>)` link hint based on the target directory's basename.
   - Add `"install:plugin": "node tools/install-plugin.cjs"` to `package.json#scripts`.

### 5.6 Version SSOT (`scripts/bump-version.mjs`), `AGENTS.md`, `docs/adr/`, & `.gitattributes`

1. **`scripts/bump-version.mjs` (zero-dep ESM):**
   - Exports `parseSemver(raw)`, `checkChangelogHygiene(text, expectedVersion)`, `checkVersionSync(rootDir)`, and `bumpVersion(rootDir, newVersion, { dryRun })`.
   - Canonical SSOT: `package.json#version`, synchronized to `plugin.json#version`.
   - `--check`: verifies valid SemVer, confirms `package.json#version === plugin.json#version`, and if `CHANGELOG.md` exists verifies `## [<version>]` heading presence and zero Markdown Setext heading glue (`---`/`===` immediately under a non-blank text line).
   - `<newVersion> [--dry-run]`: updates `package.json` and `plugin.json` preserving formatting and LF endings.
   - Wire `"version:check": "node scripts/bump-version.mjs --check"` and `"version:bump": "node scripts/bump-version.mjs"` in `package.json#scripts`.
2. **`AGENTS.md` (repo root):**
   - Concise engineering contract covering: `L0`–`L3` module layering, standard verification commands (`npx tsc --noEmit`, `npm run build`, `npm run version:check`, `npm test`, `npm run test:gates`), security/privacy redlines (0 AV redlines, 0 host DB/ASAR reads, 0 manual host `config.json` writes, `<50ms` dispatcher budget), and version sync policy.
3. **`docs/adr/`:**
   - `ADR-001-hybrid-dispatcher-daemon-ipc.md` (rationale for `<50ms` dispatcher + daemon + sidecar coexistence)
   - `ADR-002-zero-host-db-and-readonly-config.md` (physical isolation from `state.vscdb`/`conversations/*.db` and read-only host `config.json`)
   - `ADR-003-anti-av-and-security-hygiene.md` (no hidden PowerShell/WMI/`Add-Type`/`WScript.Shell`, hardened git flags, `0o600` atomic I/O, symlink rejection)
   - `ADR-004-discord-rpc-dependency-and-roadmap.md` (retaining `@xhayper/discord-rpc` through `v1.6.x`, deferring native `node:net` IPC evaluation to `v2.0.0`)
4. **`.gitattributes`:**
   - Enforces LF endings on shebang and executable script files even when Windows `core.autocrlf=true`:
     ```gitattributes
     bin/*.js text eol=lf
     scripts/*.mjs text eol=lf
     tools/*.cjs text eol=lf
     sidecars/**/*.mjs text eol=lf
     ```

### 5.7 Automated Fitness Gates (`tests/gates/`)

Add `"test:gates": "tsx --test tests/gates/*.test.ts"` and update `"test": "tsx --test tests/*.test.ts tests/gates/*.test.ts"` in `package.json` (explicit cross-platform globs safe on Windows `cmd.exe`, PowerShell, and POSIX).

| Suite | Rules Enforced |
| :--- | :--- |
| `tests/gates/architecture-fitness.test.ts` | Zero circular dependencies across `src/*.ts`; strict `L0`–`L3` layer imports (`L0` has zero runtime local imports and zero runtime/type imports from `L1`–`L3`, type-only `L0 -> L0` allowed; `dispatch.ts` imports only `node:*`, `./ipc.js`, `./types.js`; `cli.ts` never imports `daemon.ts`, `dispatch.ts`, or `@xhayper/discord-rpc`); `package.json#dependencies` contains ONLY `@xhayper/discord-rpc`; `hooks.json` valid structure with no duplicate event groups and commands invoking `bin/dispatch.js`; `plugin.json` strictly official top-level keys, valid `logo` file & ext, 1..3 non-empty `suggestedPrompts`, `https://` `homepage` & `repository`; `sidecars/daemon/sidecar.json` schema + entrypoint exists; `skills/discord-rpc/SKILL.md` valid YAML frontmatter (`name`, `description`). |
| `tests/gates/bundle-budget.test.ts` | `bin/dispatch.js`, `bin/cli.js`, and `bin/daemon.js` exist and match a fresh `esbuild` build in-memory (`write: false`, normalized LF) — fails immediately if `bin/` is stale relative to `src/`; size ceilings: `bin/dispatch.js <= 25,600` bytes (`25 KB`), `bin/cli.js <= 122,880` bytes (`120 KB`), `bin/daemon.js <= 1,750,000` bytes (`1.75 MB`); symbol isolation: `bin/dispatch.js` has `0` occurrences of `DaemonLogger`, `PidLockManager`, `GlobalConfigWatcher`, `isPluginEnabledInHostConfig`, `sendTaskCompletedWebhook`; `bin/cli.js` has `0` occurrences of `@xhayper/discord-rpc` / `RpcDaemon`. |
| `tests/gates/security-redteam.test.ts` | `src/git.ts` contains `-c protocol.ext.allow=never`, `-c submodule.recurse=false`, `-c core.fsmonitor=false`; `src/dispatch.ts` `spawnDaemon` includes `windowsHide: true`; zero AV redlines (`-WindowStyle Hidden`, `-EncodedCommand`, `Win32_Process`, `Get-CimInstance`, `Add-Type`, `WScript.Shell`) across `src/`, `tools/`, `scripts/`, `sidecars/` (comments stripped); zero host DB/ASAR reads (`app.asar`, `state.vscdb`, `conversations/*.db`) outside `src/sanitizer.ts` rule tables; zero writes targeting `config.json` in `~/.gemini/config/` across `src/`, `tools/`, `scripts/`, `sidecars/`; `tools/install-manifest.cjs` rejects `..` traversal and protects `PROTECTED_USER_PATHS`. |
| `tests/gates/repo-hygiene.test.ts` | Version SSOT via `checkVersionSync()` (`package.json#version === plugin.json#version`, valid SemVer); zero UTF-8 BOM across `src/`, `tests/`, `scripts/`, `tools/`, `sidecars/`, `skills/`, `docs/`, `AGENTS.md`, `README.md`, `plugin.json`, `package.json`, `hooks.json`; strict LF (zero `\r\n`) on `bin/*.js`, `scripts/*.mjs`, `tools/*.cjs`, `sidecars/**/*.mjs`; all relative Markdown links valid across `README.md`, `AGENTS.md`, `skills/discord-rpc/SKILL.md`, and `docs/**/*.md` (ignoring `http(s)://`, `mailto:`, `file://`, `customization://`, `sidecar://`, `#anchor-only`, and stripping `#fragment`); `assets/logo.svg` renders via `@resvg/resvg-js` as a square image `>= 128x128`. |

---

## 6. Decisions Made & What's Left to the Builder

### Agreed with User
- Include all 4 Phase B pillars from the roadmap (`sidecar.json` + read-only toggle awareness, `plugin.json` + logo + `SKILL.md`, CLI `--status`/`--doctor`/`--test-webhook`, atomic installer + `bump-version.mjs` + `AGENTS.md` + `docs/adr/` + `tests/gates/`) in `v1.6.0`.
- Use **Approach 1**: modular TypeScript runtime with dedicated `bin/cli.js`, thin `sidecars/daemon/main.mjs` wrapper, and standalone zero-dep Node tooling (`tools/*.cjs`, `scripts/bump-version.mjs`).

### Engineering Calls (Reviewable by User)
- `sidecars/daemon/sidecar.json` uses `restart_policy: "on_failure"` and `--sidecar` mode clears presence on idle watchdog instead of exiting, preventing restart loops.
- `bin/cli.js` is bundled separately from `bin/dispatch.js` and strictly barred from importing `src/daemon.ts` / `@xhayper/discord-rpc`.
- `sendTestWebhook()` sends a dedicated test embed (`0x5865f2`) instead of a fake completed-turn summary.
- `DEFAULT_PLUGIN_DIR_NAME` is `"antigravity-discord-presence"` (matching `plugin.json#name`), while `host-config.ts` dynamically infers the actual install `<dir>` from the runtime path and falls back to both `antigravity-discord-presence` and `antigravity-discord-rich-presence`.
- Bundle ceilings: `bin/dispatch.js <= 25 KB`, `bin/cli.js <= 120 KB`, `bin/daemon.js <= 1.75 MB`.
- Strict LF gate is scoped to shebang/runtime script files (`bin/*.js`, `scripts/*.mjs`, `tools/*.cjs`, `sidecars/**/*.mjs`) paired with `.gitattributes`, rather than failing on existing CRLF legacy docs under Windows `core.autocrlf=true`.
- `tests/gates/` files use `.test.ts` so `tsx --test` executes them uniformly alongside existing test suites without changing the test runner.
- *(Builder-check resolution)* Update `src/sanitizer.ts` line 3 from `import type { PrivacyProfile } from "./types.js"` to `import type { PrivacyProfile } from "./config-schema.js"` so `L0` has zero imports (runtime or type) from `L1`–`L3`; `architecture-fitness.test.ts` enforces zero runtime local imports for `L0` while allowing `L0 -> L0` `import type`.
- *(Builder-check resolution)* Remove the in-place `execFileSync("node", ["scripts/build.mjs"])` overwrite from `tests/e2e.test.ts` (asserting `bin/daemon.js`, `bin/dispatch.js`, and `bin/cli.js` exist with shebangs instead, while `tests/gates/bundle-budget.test.ts` verifies exact freshness in memory) to eliminate parallel `bin/` write races during `npm test`. Also pass `AGY_DISABLE_HOST_CONFIG_CHECK: "1"` in `tests/e2e.test.ts` so E2E never depends on the user's real `~/.gemini/config/config.json`.

### Left to the Builder
- Exact visual path geometry of `assets/logo.svg` within the `256x256` transparent high-contrast squircle spec.
- Exact human-readable CLI formatting/alignment for `--status`, `--doctor`, and `--test-webhook`.
- Exact prose of `docs/adr/ADR-001..004` and `AGENTS.md` matching the contracts above.
- Specific temp-dir test fixture layouts and mock helper signatures inside the new test files.

---

## 7. Testing & Verification Strategy

- **New Unit Tests:**
  - `tests/host-config.test.ts` (enabled/disabled/missing/malformed/BOM/oversized/cache invalidation/dynamic dir inference/priority fallback)
  - `tests/cli.test.ts` (`--help`, `--status` running/stopped/JSON, `--doctor` all 6 checks PASS/WARN/FAIL + redaction, `--test-webhook` missing/invalid/workspace-ignored/200/404/network error + zero token echo)
  - `tests/installer.test.ts` (dry-run, fresh global/workspace/target install, SHA-256 manifest, upgrade w/ obsolete cleanup, `PROTECTED_USER_PATHS` preserved, injected swap failure triggers full rollback, symlink & `..` traversal rejection, uninstall preserves user data)
  - `tests/bump-version.test.ts` (SemVer parser, `--check` pass/mismatch, `<version>` bump + `--dry-run`, CHANGELOG Setext heading glue detection)
- **Extended Existing Tests:**
  - `tests/ipc.test.ts` (`__query: "status"`, `unsupported_query`, `sendIpcRequest`, `RpcDaemon` sidecar watchdog clears presence without stopping, host-config disable triggers `clearActivity()` + `PluginDisabledError` / `onHostDisabledExit`)
  - `tests/state.test.ts` (`getStatusSnapshot()` across statuses and privacy profiles)
  - `tests/webhook.test.ts` (`sendTestWebhook()` embed shape, validation, HTTP errors)
  - `tests/e2e.test.ts` (remove in-place `scripts/build.mjs` overwrite to avoid parallel race with `bundle-budget.test.ts`; assert all 3 `bin/*.js` exist with shebangs; set `AGY_DISABLE_HOST_CONFIG_CHECK: "1"` for full `~/.gemini/` isolation)
- **Fitness Gates:** All 4 suites in `tests/gates/*.test.ts`.
- **Full Verification Commands:**
  ```bash
  npx tsc --noEmit
  npm run build
  npm run version:check
  npm test
  npm run test:gates
  ```
- **Manual Smoke Check (Post-Build):**
  - `node bin/cli.js --doctor`
  - `node tools/install-plugin.cjs --dry-run`
  - Verify `git status --short` is clean of temp artifacts and `~/.gemini/` was untouched by tests.
