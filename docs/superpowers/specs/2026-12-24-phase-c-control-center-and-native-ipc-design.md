# Design Document: Phase C — Discord Presence Control Center & Zero-Dependency Native Discord IPC (`v2.0.0`)

- **Date:** 2026-12-24
- **Target Branch (post-approval):** `feat/phase-c-control-center-native-ipc` (from synced `development`)
- **Target Version:** `2.0.0`
- **Status:** Approved
- **Related Docs:**
  - [Obsidian Prism Learnings & Development Analysis](../../2026-12-13-obsidian-prism-learnings-and-development-analysis.md)
  - [Phase B Native Plugin & Governance Design Spec](./2026-12-21-phase-b-native-plugin-governance-design.md)
  - [ADR-004: `@xhayper/discord-rpc` Dependency & Roadmap](../../adr/ADR-004-discord-rpc-dependency-and-roadmap.md)

---

## 1. Intent & The Why

With Phase A (`v1.5.0`) and Phase B (`v1.6.0`) merged into `development` (tag `v1.6.0`), `antigravity-discord-rich-presence` has a hardened, governed, native Antigravity plugin foundation: atomic `0o600` symlink-safe file I/O (`src/fs-atomic.ts`), cold-start PID locking (`src/pid-lock.ts`), rotating redacted logging (`src/logger.ts`), per-subsystem circuit breakers (`src/circuit-breaker.ts`), declarative config SSOT with global hot-reload (`src/config-schema.ts`, `GlobalConfigWatcher`), native sidecar launcher (`sidecars/daemon/sidecar.json` with `has_web_ui: false`), read-only host toggle detection (`src/host-config.ts`), IPC status query (`__query: "status"`), dedicated CLI diagnostics (`bin/cli.js`), atomic 4-phase installer (`tools/install-plugin.cjs`), version SSOT (`scripts/bump-version.mjs`), `AGENTS.md`, `docs/adr/ADR-001..004`, and 4 automated fitness gate suites under `tests/gates/`.

Two remaining product and sustainability gaps define **Phase C (`v2.0.0`)**:

1. **Visual Control & Self-Service UX:** Users currently must edit `~/.gemini/antigravity-discord-rpc.json` or `<workspace>/.agents/discord-rpc.json` manually (or invoke CLI flags) to switch privacy profiles, configure custom buttons or webhooks, preview how the Discord Rich Presence card renders, trigger reconnect/clear actions, or inspect sanitized daemon logs.
2. **Zero Runtime Dependency Core & Multi-Client Discord Support:** `@xhayper/discord-rpc` (`^1.2.0`) is the sole remaining runtime dependency in `package.json`, inflating `bin/daemon.js` to ~1.5 MB and coupling Discord IPC framing, multi-pipe discovery (`discord-ipc-0..9` for Discord Stable/PTB/Canary/Snap/Flatpak), and stale-socket sleep/wake heartbeat recovery to an external library.

**Phase C (`v2.0.0`)** is a **project-sized** deliverable addressing both pillars together inside a single unified sidecar daemon process with zero runtime npm dependencies.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Discord Presence Control Center (Sidecar Web UI):**
  - Upgrade `sidecars/daemon/sidecar.json` to `"has_web_ui": true` with `ui_config` declaring `SIDECAR_UI_ENTRYPOINT_AUX_PANE`.
  - Serve a zero-dependency, self-contained HTML/CSS/JS Control Center from inside `RpcDaemon` strictly bound to `127.0.0.1` via `ANTIGRAVITY_SIDECAR_WEB_PORT`.
  - Provide: live Discord card preview (serving real allowlisted PNG icons from `assets/discord-rpc/` with monogram fallback), quick actions (*Force Reconnect*, *Clear Presence*), global & active-workspace config editor (with *"Overridden by env"* badges), masked global-only webhook studio (*Save* / *Test Webhook* / *Remove*), and sanitized diagnostics & log tail viewer.
- **Native Zero-Dependency Discord IPC Client (`src/discord-ipc.ts`):**
  - Remove `@xhayper/discord-rpc` completely so `package.json#dependencies` becomes `{}`.
  - Implement Discord's binary IPC wire framing (`HANDSHAKE=0`, `FRAME=1`, `CLOSE=2`, `PING=3`, `PONG=4`) with a 1 MB incoming frame guard.
  - Scan `discord-ipc-0..9` cross-platform (Windows `\\?\pipe\discord-ipc-N`, POSIX `$XDG_RUNTIME_DIR`/`$TMPDIR`/`$TEMP`/`$TMP`/`/tmp`, Linux Snap `snap.discord`, and Flatpak `com.discordapp.Discord`, `com.discordapp.DiscordCanary`, `com.discordapp.DiscordPTB`, `dev.vencord.Vesktop`).
  - Implement `PING`/`PONG` heartbeat for OS sleep/wake stale-socket recovery and `SET_ACTIVITY` / `clearActivity` with nonce correlation and bounded timeouts.
- **Hook-to-Sidecar Takeover Handoff:**
  - When a hook auto-spawned a headless daemon (`sidecarMode: false`) before Antigravity launched the sidecar with `ANTIGRAVITY_SIDECAR_WEB_PORT`, allow the sidecar to send `{ __command: "yield_to_sidecar" }` over local IPC so the old headless daemon stops gracefully and the sidecar claims ownership—guaranteeing the Aux Pane Web UI is always reachable.
- **Governance, ADR & Fitness Gate Updates:**
  - Update `docs/adr/ADR-004-discord-rpc-dependency-and-roadmap.md` to record completion of the `v2.0.0` native IPC migration.
  - Add `docs/adr/ADR-005-sidecar-web-ui-and-loopback-security.md` documenting the unified sidecar web UI and loopback/CSRF security model.
  - Update `AGENTS.md` (new `L0`–`L3` module entries, `dependencies: {}`, `bin/daemon.js <= 350 KB`, loopback Web UI redlines).
  - Update `skills/discord-rpc/SKILL.md` with `[Discord Presence Control Center](sidecar://<plugin-dir>/daemon/)` pill guidance.
  - Tighten `tests/gates/bundle-budget.test.ts` (`bin/daemon.js <= 358,400` bytes / `350 KB`, `0` occurrences of `@xhayper/discord-rpc`), update `tests/gates/architecture-fitness.test.ts` (`dependencies: {}`, updated DAG, `sidecar.json` `has_web_ui: true` + `ui_config`), and extend `tests/gates/security-redteam.test.ts` (loopback `127.0.0.1` binding, `Host`/`Origin`/`Sec-Fetch-Site`/CSRF checks, zero `config.json` writes).

### Non-Goals
- Custom non-Discord webhooks (Slack, Microsoft Teams, ntfy) and external-endpoint DNS-rebinding SSRF `net-guard` (explicitly deferred to `v2.1.0`).
- MCP App (`mcp_config.json` / `ui://` resource) implementation (Sidecar Web UI was selected instead).
- Multi-locale i18n, CDP DOM injection, shortcut patching, or native C#/Swift installers.
- Changing hook payload parsing or Discord Rich Presence card copy semantics beyond surfacing live preview & controls.

### Anti-Goals
- Adding any runtime npm dependency (`package.json#dependencies` MUST be `{}`).
- Binding the Sidecar Web UI HTTP server to `0.0.0.0`, `::`, or any non-loopback address, or starting the HTTP server when `ANTIGRAVITY_SIDECAR_WEB_PORT` is unset/invalid.
- Returning raw `webhookUrl` strings/tokens or unredacted `os.homedir()` paths from any HTTP API response, HTML page, log line, or CLI output.
- Allowing workspace `.agents/discord-rpc.json` to store or override `webhookUrl` or `logEnabled`, allowing the HTTP API to write to arbitrary filesystem paths outside `~/.gemini/antigravity-discord-rpc.json` or an active tracked workspace, or mutating `~/.gemini/config/config.json`.
- Breaking `bin/dispatch.js` (`<= 25 KB`, `<50ms`) or `bin/cli.js` (`<= 120 KB`) isolation, or introducing AV redlines / host DB reads.

---

## 3. Approaches Considered

### Approach A (Selected): Unified Sidecar Daemon (`sidecars/daemon/`) + In-Process Loopback Web UI & Native `L1` Discord IPC
Run everything inside the existing single daemon process. Add `src/discord-ipc.ts` (`L1`) replacing `@xhayper/discord-rpc`, `src/web-ui-html.ts` (`L1`) providing the self-contained Control Center UI, and `src/web-ui-server.ts` (`L2`) activated **only** when running as a sidecar with a valid `ANTIGRAVITY_SIDECAR_WEB_PORT`.

- **Pros:** Single Node process; zero runtime npm dependencies; no new `esbuild` bundle or installer changes; direct in-memory access to `RpcDaemon`, `PresenceStateMachine`, and `DaemonLogger` without inventing a large mutable IPC protocol; non-sidecar hook auto-spawn stays completely free of an HTTP listener.
- **Trade-offs:** If the daemon crashes, the UI briefly reconnects while Antigravity restarts the sidecar (`restart_policy: "on_failure"`); self-contained HTML/CSS/JS is bundled into `bin/daemon.js` (still well under the `350 KB` ceiling once `@xhayper/discord-rpc` is removed).

### Approach B (Rejected): Two-Process Split — Headless Daemon + Separate `sidecars/panel/`
Keep `sidecars/daemon/` headless (`has_web_ui: false`) and introduce a second sidecar `sidecars/panel/` bundled into `bin/panel.js`, communicating with the daemon over expanded IPC commands (`getFullState`, `updateConfig`, `forceReconnect`, `clearPresence`, `tailLogs`).

- **Pros:** UI panel can stay open and show an explicit "Daemon Offline" state even if the daemon process exits; keeps HTTP/UI code out of `bin/daemon.js`.
- **Trade-offs:** Always runs two Node processes; adds a fourth `esbuild` bundle (`bin/panel.js`) impacting `scripts/build.mjs`, `tools/install-manifest.cjs`, and `tests/gates/`; widens the local IPC attack surface with mutating RPC commands.

### Alternative Ruled Out Earlier: MCP App (`mcp_config.json` + `ui://` Resource)
Requires an additional MCP server process and the `@modelcontextprotocol/ext-apps` SDK dependency (conflicting with the zero-dependency goal), whereas Antigravity's native Sidecar Web UI needs zero extra dependencies and integrates directly into the existing `sidecars/daemon/` sidecar shipped in `v1.6.0`.

---

## 4. Constraints & Updated Acyclic Module DAG (`L0` -> `L3`)

- **Target Runtime & Build:** Node.js `>= 20.0.0`, TypeScript `ES2022` / `ESNext` ESM (`tsconfig.json`), bundled via `scripts/build.mjs` (`esbuild`) into the existing 3 entrypoints (no new bundle):
  - `bin/daemon.js` (from `src/daemon.ts`) — ceiling tightened from `1,750,000` bytes (`1.75 MB`) to **`358,400` bytes (`350 KB`)**.
  - `bin/dispatch.js` (from `src/dispatch.ts`) — ceiling **`25,600` bytes (`25 KB`)**, `<50ms` cold-start budget, untouched imports (`node:*`, `./ipc.js`, `./types.js`).
  - `bin/cli.js` (from `src/cli.ts`) — ceiling **`122,880` bytes (`120 KB`)**, must never import `daemon.ts`, `dispatch.ts`, `discord-ipc.ts`, `web-ui-server.ts`, or `web-ui-html.ts`.
- **Runtime Dependencies:** `package.json#dependencies` MUST be `{}` (zero runtime npm dependencies).
- **Standalone Zero-Dep Node Tooling** *(unchanged)*: `sidecars/daemon/main.mjs`, `scripts/bump-version.mjs`, `tools/install-manifest.cjs`, `tools/install-plugin.cjs`.
- **Updated Strict Acyclic Layering (`L0` -> `L3`):**

| Layer | Modules | Allowed Imports |
| :--- | :--- | :--- |
| **`L0`** *(Pure Primitives & Contracts)* | `src/config-schema.ts`, `src/sanitizer.ts`, `src/fs-atomic.ts`, `src/circuit-breaker.ts` | `node:*` built-ins only at runtime; zero imports (runtime or type) from `L1`–`L3`; `import type` between `L0` modules permitted |
| **`L1`** *(Domain Leaf Services)* | `src/types.ts`, `src/logger.ts`, `src/pid-lock.ts`, `src/host-config.ts`, `src/git.ts`, `src/techstack.ts`, `src/webhook.ts`, `src/ipc.ts`, **`src/discord-ipc.ts`** *(new)*, **`src/web-ui-html.ts`** *(new)* | `node:*`, `L0`, and `src/types.ts` only (never `L2` or `L3`) |
| **`L2`** *(Config, State & Control Server)* | `src/config.ts`, `src/state.ts`, **`src/web-ui-server.ts`** *(new)* | `node:*`, `L0`, and `L1` |
| **`L3`** *(Entrypoints)* | `src/dispatch.ts`, `src/daemon.ts`, `src/cli.ts` | `dispatch.ts`: `node:*`, `./ipc.js`, `./types.js` only. `cli.ts`: `L0`–`L2` excluding `discord-ipc.ts`, `web-ui-server.ts`, `web-ui-html.ts`, `daemon.ts`, `dispatch.ts`. `daemon.ts`: `L0`–`L2` (zero npm runtime imports). |

---

## 5. Detailed Component Design

### 5.1 Native Zero-Dependency Discord IPC Client (`src/discord-ipc.ts`, Layer `L1`)

Replaces `@xhayper/discord-rpc` while preserving a narrow drop-in client contract (`DiscordRpcClientLike`) so `RpcDaemon` unit/integration tests remain clean and mockable.

#### Wire Protocol & Framing
- Header: 8 bytes little-endian (`op: uint32le`, `len: uint32le`), followed by `len` UTF-8 bytes of JSON payload.
- Opcode enum `DISCORD_IPC_OPCODE`:
  - `HANDSHAKE = 0`
  - `FRAME = 1`
  - `CLOSE = 2`
  - `PING = 3`
  - `PONG = 4`
- **Frame Size Guard:** If an incoming frame header declares `len > MAX_IPC_FRAME_BYTES` (`1_048_576` / `1 MB`), immediately close/destroy the socket and emit `"error"` + `"disconnected"` to prevent unbounded memory allocation.
- Malformed JSON inside a valid-length frame is ignored safely for non-fatal frames (or emits debug/error without crashing the daemon).

#### Cross-Platform Multi-Pipe Discovery
Export `getDiscordIpcCandidatePaths(options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; pipeId?: number }): string[]`:
- Candidate pipe IDs: `[pipeId]` if explicitly supplied (`0..9`), otherwise `[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]`.
- **Windows (`win32`):** `\\?\pipe\discord-ipc-${id}` for each ID.
- **POSIX (`darwin`, `linux`, `freebsd`, `openbsd`, `netbsd`):**
  - Collect candidate base directories from `[env.XDG_RUNTIME_DIR, env.TMPDIR, env.TMP, env.TEMP, "/tmp"]`, resolving existing paths via `fs.realpathSync` (with safe fallback) and deduplicating.
  - For each base dir and ID: `<dir>/discord-ipc-${id}`.
  - On `linux`, also include:
    - Snap: `<dir>/snap.discord/discord-ipc-${id}`
    - Flatpak: `<dir>/app/{com.discordapp.Discord,com.discordapp.DiscordCanary,com.discordapp.DiscordPTB,dev.vencord.Vesktop}/discord-ipc-${id}`
  - Before attempting `net.createConnection` on POSIX, skip paths where `fs.existsSync(socketPath)` is `false`.
- **Sanitized Pipe Label:** `extractPipeLabel(socketPath: string): string` returns just the trailing basename (e.g., `discord-ipc-0`) so UI/status/logs never leak a user's POSIX `XDG_RUNTIME_DIR` or home path.

#### Drop-In Client Interface & Lifecycle (`NativeDiscordIpcClient`)
```ts
export interface DiscordActivityPayload {
    details?: string;
    state?: string;
    startTimestamp?: number | Date;
    largeImageKey?: string;
    largeImageText?: string;
    smallImageKey?: string;
    smallImageText?: string;
    buttons?: Array<{ label: string; url: string }>;
    partyId?: string;
    partySize?: number;
    partyMax?: number;
}

export interface DiscordRpcClientLike {
    readonly connectedPipe?: string;
    user?: {
        setActivity?: (payload: DiscordActivityPayload) => Promise<unknown>;
        clearActivity?: () => Promise<unknown>;
    };
    transport?: {
        on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
        removeAllListeners?: () => unknown;
    };
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeAllListeners?: () => unknown;
    login: () => Promise<unknown>;
    destroy?: () => Promise<unknown> | void;
}
```
Options for `new NativeDiscordIpcClient(options)`:
- `clientId: string`
- `pipeId?: number`
- `candidatePaths?: string[]` (test injection hook)
- `connectTimeoutMs?: number` (default `1000`)
- `handshakeTimeoutMs?: number` (default `5000`)
- `requestTimeoutMs?: number` (default `5000`)
- `heartbeatIntervalMs?: number` (default `15_000`)
- `heartbeatTimeoutMs?: number` (default `30_000`)
- `pid?: number` (default `process.pid`)

Behavior:
1. **`login()`:** Sequentially probes candidate pipes (bounded by `connectTimeoutMs` per socket). On first connected socket, attaches framed parser + error/close listeners, sends `OP_HANDSHAKE` `{ v: 1, client_id: clientId }`, and waits for an `OP_FRAME` with `evt === "READY"` (or rejects on `OP_CLOSE`, `evt === "ERROR"`, socket close, or `handshakeTimeoutMs`). Sets `connectedPipe = extractPipeLabel(chosenPath)`, starts `.unref()`'d heartbeat (`OP_PING` with `crypto.randomUUID()` every `heartbeatIntervalMs`, closing & emitting `"disconnected"` if matching `OP_PONG` is not received within `heartbeatTimeoutMs`), and emits `"ready"`.
2. **Incoming `OP_PING`:** Immediately replies with `OP_PONG` echoing the payload.
3. **Incoming `OP_CLOSE` / socket `close` / `error`:** Marks disconnected, clears timers, rejects all pending nonce promises, clears `connectedPipe`, and emits `"disconnected"`.
4. **`user.setActivity(payload)`:** Maps `DiscordActivityPayload` to Discord's `SET_ACTIVITY` command:
   ```json
   {
     "cmd": "SET_ACTIVITY",
     "args": {
       "pid": 12345,
       "activity": {
         "type": 0,
         "instance": false,
         "details": "...",
         "state": "...",
         "timestamps": { "start": 1735000000000 },
         "assets": {
           "large_image": "antigravity",
           "large_text": "Antigravity",
           "small_image": "typescript",
           "small_text": "TypeScript"
         },
         "party": { "id": "...", "size": [2, 4] },
         "buttons": [{ "label": "View Repo", "url": "https://..." }]
       }
     },
     "nonce": "<uuid>"
   }
   ```
   Omits empty optional sub-objects (`timestamps`, `assets`, `party`, `buttons`). Converts `Date` `startTimestamp` to epoch ms. Awaits matching `nonce` `OP_FRAME` within `requestTimeoutMs`; rejects if `evt === "ERROR"` or timeout/disconnect.
5. **`user.clearActivity()`:** Sends `{ cmd: "SET_ACTIVITY", args: { pid, activity: null }, nonce }` and awaits matching `nonce` response.
6. **`destroy()`:** Idempotent. Sends best-effort `OP_CLOSE` `{}` if socket is still writable, clears heartbeat/timeout/request timers, rejects any pending promises, strips listeners (keeping a no-op `"error"` handler to avoid unhandled emits), destroys socket, and clears `connectedPipe`.

---

### 5.2 Daemon State, Log Ring Buffer, Config Persistence & Sidecar Takeover

#### `src/types.ts` (Layer `L1`)
- Extend `DaemonStatusSnapshot` with optional fields:
  - `connectedPipe?: string`
  - `webUiEnabled?: boolean`
- Add IPC command payload:
  ```ts
  export interface IpcCommandPayload {
      __command: "yield_to_sidecar";
  }
  ```
- Add Control Center DTOs (strictly sanitized — zero raw `webhookUrl`, zero unredacted `os.homedir()`):
  - `ConfigScopeTarget = "global" | "workspace"`
  - `WebhookStatusSummary = { configured: boolean; host?: string }`
  - `BreakerHealthSummary = { open: boolean; failCount: number; remainingMs: number }`
  - `WorkspaceSummaryItem = { key: string; name: string; displayPath: string; branch?: string; status: PresenceStatus; activeSubagents: number; effectivePrivacyProfile: PrivacyProfile; hasWorkspaceConfig: boolean; workspaceOverrides: Partial<PluginConfig>; gitBreaker: BreakerHealthSummary }`
  - `ControlCenterStateSnapshot`:
    - `daemon: DaemonStatusSnapshot`
    - `preview: PresenceActivity | null`
    - `workspaces: WorkspaceSummaryItem[]`
    - `globalConfig: Partial<PluginConfig>` *(with `webhookUrl` omitted)*
    - `effectiveConfig: Partial<PluginConfig>` *(with `webhookUrl` omitted)*
    - `envOverriddenKeys: string[]` *(keys overridden by `AGY_DISCORD_*`; values never exposed)*
    - `webhook: WebhookStatusSummary`
    - `webhookBreakers: Array<{ id: string; open: boolean; failCount: number; remainingMs: number }>`
  - `ConfigSaveRequest`:
    - `scope: ConfigScopeTarget`
    - `workspaceKey?: string` *(required when `scope === "workspace"`; must match an active tracked workspace)*
    - `updates: Record<string, unknown>`
    - `removeKeys?: string[]`

#### `src/logger.ts` (Layer `L1`)
- Add a bounded in-memory ring buffer (`maxRecentLines?: number`, default `200`) storing each already-redacted formatted log line inside `log()` immediately (before async disk flush).
- Optionally pre-seed on construction if `logFile` exists (reading at most the trailing `64 KB` after `assertNoSymlinkInChainSync`, splitting lines, and passing each line through `sanitizeLogLine` as defense-in-depth). Fails silently if missing/unsafe/unreadable.
- Export `getRecentLines(limit = 100): string[]` returning up to `Math.min(Math.max(limit, 1), maxRecentLines)` most recent lines (oldest -> newest order).

#### `src/config.ts` (Layer `L2`)
- Add `writeGlobalConfigAtomic(filePath: string, updates: Partial<ConfigOverrides>, options?: { removeKeys?: ConfigKey[] }): Partial<PluginConfig>`:
  - Reads existing valid JSON object from `filePath` (if `ENOENT` or malformed? Reject overwrite on malformed non-empty file with an explicit error so user edits are never silently wiped; treat `ENOENT` as `{}`).
  - Validates `updates` strictly through `parseConfigObject()` (rejects invalid types/values via validation before merge in the caller, or returns sanitized persisted subset).
  - Applies `removeKeys` (deleting those keys before writing).
  - Normalizes privacy coupling (`privacyProfile` <-> `privacyMode`) cleanly so switching to `"balanced"`/`"showcase"` clears stale `privacyMode: true` and switching to `"stealth"` sets `privacyMode: true`.
  - Writes formatted JSON (`JSON.stringify(merged, null, 2) + "\n"`) using `writeFileAtomicSync` (`0o600`, symlink/hardlink safe).
- Add `writeWorkspaceConfigAtomic(cwd: string, updates: Partial<PluginConfig>, options?: { removeKeys?: Array<keyof PluginConfig> }): Partial<PluginConfig>`:
  - Targets `<cwd>/.agents/discord-rpc.json` (creates `.agents` dir if absent after verifying no symlink in chain via `assertNoSymlinkInChainSync`).
  - Strictly filters keys through `WORKSPACE_OVERRIDE_KEYS` (never writes `webhookUrl`, `logEnabled`, `clientId`, `watchdogTimeoutSeconds`, or `subagentTtlSeconds` into workspace files).
  - Same malformed-file protection, privacy coupling normalization, and `writeFileAtomicSync` (`0o600`).
- Add `markSelfWrite(objOrRaw: unknown): string` on `GlobalConfigWatcher` delegating to `this.tracker.markSelfWrite(objOrRaw)` so Control Center config saves do not trigger a redundant hot-reload warning or double state update.

#### `src/state.ts` (Layer `L2`)
- Add `getControlCenterWorkspaceSnapshots(homeDir?: string): WorkspaceSummaryItem[]`:
  - Returns one item per tracked workspace (excluding `__default__` unless it has active sessions), sorted with the winning/most-recently-active workspace first.
  - Redacts `displayPath` via `sanitizeHomeDirPaths(workspace.cwd, homeDir)` and masks raw folder path when `stealth` is active if appropriate (workspace selector still identifies the workspace cleanly without leaking raw user home path).
  - Reports `hasWorkspaceConfig`, `workspaceOverrides` (filtered via `toWorkspaceOverrides`), `branch`, `status`, `activeSubagents`, `effectivePrivacyProfile`, and `gitBreaker.getSnapshot()`.
- Add `invalidateWorkspaceConfigCache(workspaceKey?: string): void`: resets `lastConfigFetchTime = 0` for the target workspace (or all workspaces) so UI saves take effect immediately without waiting for the 5-second cache TTL.
- Add `getEnvOverriddenKeys(): string[]`: returns sorted keys present in `this.envOverrides` (never their values).
- Add `getGlobalConfigSnapshot(): Partial<PluginConfig>`: returns a shallow copy of the current global overrides with `webhookUrl` stripped.
- Add `getWorkspaceCwd(workspaceKey: string): string | undefined`: returns the resolved `cwd` only for a tracked workspace key (returns `undefined` for unknown keys or `__default__`).

#### `src/ipc.ts` (Layer `L1`) & Hook-to-Sidecar Takeover in `src/daemon.ts` (Layer `L3`)
- On `IpcServer`, add optional `public onCommand?: (cmd: IpcCommandPayload) => boolean | Promise<boolean>;`.
- In the socket line handler: if `parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.__command === "string"`:
  - If `parsed.__command === "yield_to_sidecar"` and `this.onCommand` is set, invoke `await this.onCommand(parsed as IpcCommandPayload)` and reply `JSON.stringify({ ok: accepted }) + "\n"`.
  - Otherwise reply `JSON.stringify({ ok: false, error: "unsupported_command" }) + "\n"`.
  - Keep existing `__query: "status"` and `HookPayload` handling completely unchanged.
- In `RpcDaemon`:
  - When receiving `__command: "yield_to_sidecar"`: if `this.sidecarMode === false`, return `true` immediately after scheduling `setImmediate(() => void this.triggerYieldShutdown())` (which calls `stop()` and invokes `onYieldExit?.()` -> `process.exit(0)` in standalone mode). If `this.sidecarMode === true`, return `false` (never yield to another daemon when already running as a sidecar).
  - In `claimLockAndBindIpc()`: when `this.sidecarMode && this.webUiPort !== undefined` and the PID lock reports `already_running`:
    1. Query `{ __query: "status" }` over IPC (`250ms` timeout).
    2. If the response reports `sidecarMode === false` (or `sidecarMode === true && !webUiEnabled` for older pre-`v2.0.0` sidecars), send `{ __command: "yield_to_sidecar" }` (`300ms` timeout).
    3. If accepted (`ok: true`), poll `this.pidLock.claimOwnership({ probeIpc })` every `100ms` up to `1500ms` until the previous daemon releases the lock/socket and the sidecar takes over.
    4. If the live owner already has `sidecarMode === true && webUiEnabled === true` (or returns `unsupported_command` during a one-time `v1.6.0` -> `v2.0.0` upgrade, or takeover times out), log a clear warning (with restart hint if `!webUiEnabled`) and yield cleanly via `forwardInitialPayloadAndYield()`.

#### `RpcDaemon` Client Factory & Control Actions (`src/daemon.ts`)
- Replace `import { Client } from "@xhayper/discord-rpc"` with `NativeDiscordIpcClient` and `type DiscordRpcClientLike` from `./discord-ipc.js`.
- Add `DaemonOptions` fields:
  - `webUiPort?: number` *(explicit port `0..65535`, where `0` allows ephemeral ports in tests)*
  - `enableWebUi?: boolean` *(optional override; defaults to `true` when `sidecarMode` is true and a valid port is configured)*
  - `onYieldExit?: () => void`
- Add `resolveSidecarWebPort(env: NodeJS.ProcessEnv): number | undefined`: parses `env.ANTIGRAVITY_SIDECAR_WEB_PORT` strictly as an integer in `1..65535`, returning `undefined` otherwise.
- Expose control methods used by `WebUiServer`:
  - `getControlCenterState(): ControlCenterStateSnapshot` — builds sanitized snapshot including `webhook: { configured, host }` (parsed safely via `validateDiscordWebhookUrl` -> `new URL(url).hostname`; never includes pathname/token!).
  - `getRecentLogs(limit?: number): { lines: string[]; logEnabled: boolean }`
  - `forceReconnect(): Promise<{ ok: boolean; discordConnected: boolean; connectedPipe?: string }>` — clears reconnect timer, resets `reconnectAttempt = 0`, detaches/destroys current client, creates fresh client, calls `connectDiscord()`, and re-syncs current presence if connected.
  - `clearPresenceNow(): Promise<{ ok: boolean }>` — calls `clearActivity()` on the connected client (best-effort if disconnected), clears `lastSentSignature`, and returns `{ ok: true }`.
  - `testWebhookNow(): Promise<WebhookDeliveryResult>` — calls `sendTestWebhook(effectiveWebhookUrl, { fetchImpl: this.webhookFetch, timeoutMs: this.webhookTimeoutMs })`.
  - `saveConfigFromUi(request: ConfigSaveRequest): { ok: true; state: ControlCenterStateSnapshot } | { ok: false; status: number; error: string }`:
    - Validates `scope === "global"` or `scope === "workspace"`.
    - Rejects `webhookUrl` or `logEnabled` (or any daemon-only key) when `scope === "workspace"` with `400`.
    - When `scope === "workspace"`, verifies `workspaceKey` maps to a real tracked workspace via `stateMachine.getWorkspaceCwd(workspaceKey)` — returning `400` if unknown (never accepting raw filesystem paths from HTTP requests!).
    - Validates `webhookUrl` (if provided in `updates`) using `validateDiscordWebhookUrl()` before persisting, returning `400` on invalid URL without echoing the raw URL.
    - Validates `customButtonUrl` (if provided in `updates`) using `validateRpcButtonUrl()`, returning `400` on invalid URL.
    - Persists via `writeGlobalConfigAtomic()` or `writeWorkspaceConfigAtomic()`.
    - For global saves: updates `globalConfigWatcher?.markSelfWrite(mergedGlobal)`, updates `logger.setSilent(!effectiveLogEnabled)`, calls `stateMachine.updateGlobalConfig(mergedGlobal)`, resets idle timer if `WAITING_REVIEW`, and calls `schedulePresenceUpdate(refreshed)`.
    - For workspace saves: calls `stateMachine.invalidateWorkspaceConfigCache(workspaceKey)`, refreshes current activity, and calls `schedulePresenceUpdate(refreshed)`.
    - Returns `{ ok: true, state: this.getControlCenterState() }`.
- Start `WebUiServer` after `claimLockAndBindIpc()` succeeds (and only when `webUiPort !== undefined`). Close `WebUiServer` cleanly inside `stop()`.

---

### 5.3 Sidecar Web UI Server & Security (`src/web-ui-server.ts`, Layer `L2`, & `src/web-ui-html.ts`, Layer `L1`)

#### Loopback Binding & Defense-in-Depth HTTP Guard (`src/web-ui-server.ts`)
- Built strictly with `node:http`, `node:crypto`, `node:fs`, `node:path` — zero external dependencies.
- Binds strictly to `"127.0.0.1"`: `server.listen(port, "127.0.0.1")`.
- On every incoming request:
  1. **Host Check:** Require `Host` header matching `/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i` (else `403 Forbidden`).
  2. **Origin Check:** If `Origin` header is present and starts with `http://` or `https://`, parse with `new URL()` and reject with `403` unless `hostname === "127.0.0.1" || hostname === "localhost"`. Non-HTTP webview/proxy origins (e.g., `plugin://`, `vscode-webview://`) and absent `Origin` are permitted so Antigravity's sidecar proxy works cleanly.
  3. **Sec-Fetch-Site Check:** Reject with `403` if `Sec-Fetch-Site` equals `"cross-site"` (case-insensitive).
  4. **CSRF Token on All `POST` Requests:** Generate a per-boot random token (`crypto.randomBytes(24).toString("hex")`) embedded in `GET /` HTML (`<meta name="agy-csrf" content="...">`). Require `X-Agy-Csrf-Token` header on all `POST` routes, verified with `crypto.timingSafeEqual` (missing/mismatch -> `403`).
  5. **Strict JSON Body Parsing on `POST`:** Require `Content-Type` starting with `application/json` (for routes expecting a body; allow empty body on action routes if `Content-Length` is `0` or header is absent). Enforce `MAX_BODY_BYTES = 16_384` (`16 KB`), returning `413 Payload Too Large` if exceeded, and `400` on invalid JSON.
  6. **Security Response Headers:** Every response includes `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. HTML responses include `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'`.

#### HTTP Route Table
| Method & Path | Response / Action |
| :--- | :--- |
| `GET /` | `200 text/html; charset=utf-8` — self-contained Control Center HTML with per-boot CSRF token. |
| `GET /assets/:name` | Validates `:name` against `/^[a-z0-9_]+\.png$/`. Resolves inside `<plugin-root>/assets/discord-rpc/`, checks `assertNoSymlinkInChainSync`, serves `image/png` (`404` if missing, `400` if invalid name). |
| `GET /api/state` | `200 application/json` — `ControlCenterStateSnapshot` (zero raw `webhookUrl` or unredacted home paths). |
| `GET /api/logs?limit=100` | `200 application/json` — `{ lines: string[], logEnabled: boolean }`, `limit` clamped to `1..200`. |
| `POST /api/config` | Validates CSRF + JSON `ConfigSaveRequest`, delegates to `daemon.saveConfigFromUi()`, returns `200 { ok: true, state }` or `400`/`500 { ok: false, error }`. |
| `POST /api/actions/reconnect` | Validates CSRF, calls `daemon.forceReconnect()`, returns `200 { ok, discordConnected, connectedPipe? }`. |
| `POST /api/actions/clear` | Validates CSRF, calls `daemon.clearPresenceNow()`, returns `200 { ok: true }`. |
| `POST /api/actions/test-webhook` | Validates CSRF, calls `daemon.testWebhookNow()`, returns `200 { ok, statusCode?, reason? }`. |
| `*` (any other route/method) | `404` / `405` JSON error. |

#### Self-Contained Control Center UI (`src/web-ui-html.ts`)
- Pure template function `renderControlCenterHtml(options: { csrfToken: string; version: string }): string`.
- Zero external scripts, fonts, or stylesheets; works offline inside the strict CSP above.
- Responsive layout tuned for Antigravity's Aux Pane (`300px–560px` wide), automatically following light/dark theme via `@media (prefers-color-scheme: dark)` with crisp Discord-inspired card visuals.
- **UI Sections:**
  1. **Header:** Plugin title, connection pill (`Connected · discord-ipc-0` / `Reconnecting` / `Disconnected`), manual refresh icon button.
  2. **Live Discord Card Preview:** Real icon images via `/assets/<key>.png` (large icon + small corner badge, with safe SVG/monogram fallback on `onerror`), `details`, `state`, live ticking elapsed timer (`mm:ss` / `hh:mm:ss` updated locally every second from `startTimestamp`), party badge (`Agents (size of max)`), preview buttons (non-destructive links), plus **Force Reconnect** and **Clear Presence** action buttons.
  3. **Settings Editor:** Scope selector (`Global` vs each active tracked workspace). Controls for `privacyProfile` (`stealth` / `balanced` / `showcase` segmented toggle), `showRepoButton`, `showBranchUrl`, `techStackIcons` (`auto` / `true` / `false`), `techStackIconSlot` (`small` / `large`), `customButtonLabel`, `customButtonUrl`, `idleTimeoutSeconds`, `notifyMinSeconds`, and `logEnabled` (Global scope only). Displays an *"Overridden by env"* badge on any key listed in `envOverriddenKeys`. Includes **Save Config** button with inline status feedback.
  4. **Webhook Studio (Global only):** Disabled/hint banner when viewing a Workspace scope. Shows status (`Configured` + hostname, or `Not configured`), write-only password-style URL input (cleared after save, never prefilled with existing URL), plus **Save**, **Test Webhook**, and **Remove** buttons.
  5. **Diagnostics & Logs (Sanitized):** Displays daemon version, PID, uptime, active workspace count, subagent count, circuit breaker health summary, and a collapsible monospace log viewer with **Refresh** button.
- **Relative Fetch Paths:** Uses relative URLs (`api/state`, `api/logs`, `api/config`, `api/actions/...`, `assets/<key>.png`) so requests work cleanly both directly on `http://127.0.0.1:<port>/` and when routed through Antigravity's sidecar web proxy.
- **Visibility-Aware Polling:** Polls `api/state` every `2000ms` (and `api/logs` every `4000ms` when Logs panel is expanded) only while `document.visibilityState === "visible"`, pausing when hidden, and immediately refreshing after every `POST` action.
- **XSS Safety:** Uses `document.createElement` and `textContent` exclusively for all dynamic data (zero `innerHTML` interpolation with server/user strings). CSRF token is inserted safely into `<meta>` via attribute escaping.

---

### 5.4 Sidecar Manifest, Skill, ADRs, `AGENTS.md`, Fitness Gates & Version Bump

1. **`sidecars/daemon/sidecar.json`:**
   ```json
   {
     "command": "node",
     "args": ["main.mjs"],
     "restart_policy": "on_failure",
     "display_name": "Antigravity Discord Rich Presence Daemon",
     "description": "Manages real-time Discord Rich Presence, Control Center Web UI, multi-workspace isolation, and local IPC for Antigravity.",
     "has_web_ui": true,
     "ui_config": {
       "display_name": "Discord Presence Control Center",
       "views": [
         {
           "title": "Discord Presence",
           "path": "/",
           "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE"
         }
       ]
     }
   }
   ```
2. **`skills/discord-rpc/SKILL.md`:** Add a short section instructing the agent to surface `[Discord Presence Control Center](sidecar://<plugin-dir>/daemon/)` when the user wants to visually preview presence, toggle privacy profiles, configure buttons/webhooks, or inspect live diagnostics.
3. **`package.json`:** Remove `@xhayper/discord-rpc` so `"dependencies": {}` (and regenerate `package-lock.json` cleanly via `npm uninstall @xhayper/discord-rpc` or equivalent).
4. **ADRs:**
   - Update `docs/adr/ADR-004-discord-rpc-dependency-and-roadmap.md` with a `v2.0.0` addendum recording the completed migration to `src/discord-ipc.ts` (`dependencies: {}`).
   - Create `docs/adr/ADR-005-sidecar-web-ui-and-loopback-security.md` documenting the unified sidecar web UI architecture, `127.0.0.1` loopback binding, `Host`/`Origin`/`Sec-Fetch-Site`/CSRF guards, relative proxy-safe URLs, and workspace-key write restriction.
5. **`AGENTS.md`:** Update the `L0`–`L3` DAG table (`discord-ipc`, `web-ui-html` in `L1`; `web-ui-server` in `L2`), update `bin/daemon.js` ceiling (`<= 350 KB`), update runtime dependency rule (`dependencies` MUST be `{}`), add the loopback Web UI security redline, and list `ADR-005`.
6. **Fitness Gates (`tests/gates/`):**
   - `tests/gates/architecture-fitness.test.ts`:
     - Register `discord-ipc` and `web-ui-html` in `LAYER_L1`; `web-ui-server` in `LAYER_L2`.
     - Assert `package.json#dependencies` has `0` entries (`{}`).
     - Assert `src/cli.ts` does not import `discord-ipc`, `web-ui-server`, or `web-ui-html`.
     - Assert `sidecars/daemon/sidecar.json` has `has_web_ui: true` and at least one `ui_config.views` entry with `entrypoint === "SIDECAR_UI_ENTRYPOINT_AUX_PANE"`.
   - `tests/gates/bundle-budget.test.ts`:
     - Tighten `bin/daemon.js` ceiling from `1_750_000` to `358_400` (`350 KB`).
     - Assert `bin/daemon.js` has `0` occurrences of `@xhayper/discord-rpc`.
     - Assert `bin/cli.js` has `0` occurrences of `NativeDiscordIpcClient` and `WebUiServer` (alongside existing forbidden symbols).
   - `tests/gates/security-redteam.test.ts`:
     - Assert `src/web-ui-server.ts` binds to `"127.0.0.1"` (and contains no `"0.0.0.0"` / `"::"` listen calls).
     - Assert `src/web-ui-server.ts` validates `Host`, `Origin`, `Sec-Fetch-Site`, and `X-Agy-Csrf-Token` via `timingSafeEqual`.
     - Existing checks automatically scan `src/discord-ipc.ts`, `src/web-ui-html.ts`, and `src/web-ui-server.ts` for AV redlines, host DB/ASAR reads, and `config.json` writes.
   - `tests/gates/repo-hygiene.test.ts`: automatically checks version sync, zero BOM, LF endings, and relative links (including new `ADR-005`).
7. **Version Bump:** Bump `package.json` and `plugin.json` to `2.0.0` via `npm run version:bump 2.0.0` as the final release commit step.

---

## 6. Decisions Made & What's Left to the Builder

### Agreed with User
- **Scope for `v2.0.0`:** Discord Presence Control Center UI + Native Zero-Dependency Discord IPC (`discord-ipc-0..9`), deferring custom non-Discord webhooks (Slack, Teams, ntfy) and SSRF `net-guard` to `v2.1.0`.
- **UI Delivery:** Sidecar Web UI (`has_web_ui: true`, `SIDECAR_UI_ENTRYPOINT_AUX_PANE`) inside the existing `sidecars/daemon/` sidecar rather than an MCP App.
- **Architecture:** **Approach A** — unified single sidecar daemon process with in-process loopback HTTP server (`ANTIGRAVITY_SIDECAR_WEB_PORT`), zero extra bundles, direct state access.
- **UI Sections & Security:** Live Discord preview card (with action buttons), Global & active-workspace Settings editor (with *"Overridden by env"* badges), write-only Global webhook studio (*Save* / *Test Webhook* / *Remove*), sanitized Diagnostics & Logs viewer, `127.0.0.1` + `Host`/`Origin`/`Sec-Fetch-Site`/CSRF security, and `bin/daemon.js` ceiling tightened to `350 KB`.

### Engineering Calls (Reviewable by User)
- **Hook-to-Sidecar Takeover (`__command: "yield_to_sidecar"`):** If a hook auto-spawned a headless daemon before Antigravity launched the sidecar, the sidecar asks the headless daemon to yield so the Aux Pane Web UI always comes online (headless daemons never preempt a running sidecar).
- **Relative Fetch URLs & Permissive Non-HTTP Origins:** The UI fetches `api/...` and `assets/...` via relative URLs and allows non-HTTP `Origin` schemes (like `plugin://` / `vscode-webview://`) while blocking cross-site `http(s)://` origins and `Sec-Fetch-Site: cross-site`, ensuring compatibility with Antigravity's sidecar proxy.
- **Write-Only Workspace Key Allowlist:** `POST /api/config` for `scope: "workspace"` accepts only a `workspaceKey` already tracked by `PresenceStateMachine` (never arbitrary filesystem paths from HTTP requests).
- **Malformed Config Protection on Save:** `writeGlobalConfigAtomic` / `writeWorkspaceConfigAtomic` refuse to overwrite an existing non-empty malformed JSON file so users don't lose hand-edited comments/settings silently.
- **1 MB Discord IPC Frame Cap & Heartbeat Timing:** `15s` `OP_PING` interval / `30s` `OP_PONG` timeout cleanly detects sleep/wake stale sockets while rejecting malformed oversized frames (`> 1 MB`).
- **In-Memory Log Ring Buffer (200 lines):** Guarantees instant `/api/logs` reads even before async disk flush, pre-seeded from at most the last `64 KB` of `daemon.log` with `assertNoSymlinkInChainSync` and `sanitizeLogLine`.
- **Single-Bundle Real PNG Assets:** Serving `/assets/<key>.png` from `path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "discord-rpc")` reuses the existing 29 crisp PNG icons with zero inline base64 bloat in `bin/daemon.js` and works identically when launched from `bin/daemon.js`, `sidecars/daemon/main.mjs`, or `src/daemon.ts`.
- *(Builder-check resolution)* **Verified Sidecar Web UI Host Contract:** `ui_config` (`display_name`, `views[].{title, path: "/", entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE"}`), the `sidecar://<plugin-dir>/daemon/` link format, and proxy-safe relative fetches match the installed official Antigravity sidecar plugins (`android-cli-plugin/sidecars/{device-hub,compose-preview}/sidecar.json`, `android-cli-plugin/sidecars/launch.mjs`) and built-in `ui-plugin-navigation/SKILL.md`. During post-build smoke testing, verify requests through the live Aux Pane proxy (confirming forwarded `Host`/`Origin`/`Sec-Fetch-Site` and `X-Agy-Csrf-Token`).
- *(Builder-check resolution)* **Cold Reset on Takeover & `v1.6.0` Upgrade Note:** When a headless hook-spawned daemon yields via `yield_to_sidecar`, a clean cold reset (`stop()` -> `clearActivity()` -> exit `0`) is used rather than serializing/hydrating in-memory `PresenceStateMachine` state over IPC; in normal startup, the host-managed sidecar starts before hooks fire, so takeover is a rare race fallback. For the one-time in-place upgrade from `v1.6.0` (whose running sidecar lacks `yield_to_sidecar` and reports `sidecarMode: true` without `webUiEnabled`), the takeover check logs a clear restart hint if `sidecarMode === true && !status.webUiEnabled && yield_to_sidecar` returns `unsupported_command` (restart Antigravity or the sidecar once after upgrading to `v2.0.0`). Global plugins run a single host-managed sidecar instance per plugin.

### Left to the Builder
- Exact CSS spacing, color tokens, SVG monogram fallback geometry, and micro-copy inside `src/web-ui-html.ts`.
- Exact helper function decomposition inside `src/discord-ipc.ts` (e.g., frame encoder/decoder helpers) and `src/web-ui-server.ts` (route handler helpers).
- Exact prose of `docs/adr/ADR-005-sidecar-web-ui-and-loopback-security.md` and the `v2.0.0` addendum in `ADR-004`.
- Specific mock socket/pipe helper layouts inside `tests/discord-ipc.test.ts` and `tests/web-ui.test.ts`.

---

## 7. Testing & Verification Strategy

- **New Unit & Integration Tests:**
  - `tests/discord-ipc.test.ts`: binary framing round-trip, fragmented/coalesced chunk buffering, `> 1 MB` oversized frame rejection, `getDiscordIpcCandidatePaths()` for `win32`/`darwin`/`linux` (Snap + Flatpak + deduped runtime dirs), `login()` multi-pipe fallback (`ipc-0` dead -> `ipc-1` succeeds), `READY` handshake, incoming `PING` -> auto `PONG`, heartbeat timeout triggers `"disconnected"` (sleep/wake simulation), `setActivity()` wire payload shape (including `Date` timestamp, assets, party, buttons), `clearActivity()` (`activity: null`), `evt: "ERROR"` rejection, and clean `destroy()`.
  - `tests/web-ui.test.ts`: binds strictly to `127.0.0.1` (`port: 0`), `Host`/`Origin`/`Sec-Fetch-Site`/CSRF enforcement (`403` on missing/bad token, bad host, cross-site origin; allows non-HTTP proxy origin), body size cap (`413`), `GET /` CSP & no raw secrets, `GET /assets/typescript.png` succeeds & path traversal (`../`) rejected, `GET /api/state` omits raw `webhookUrl` & home paths, `GET /api/logs` returns redacted lines + respects `limit`, `POST /api/config` global save + `markSelfWrite()` + webhook save/remove + invalid webhook `400`, `POST /api/config` workspace save rejects `webhookUrl`/`logEnabled` (`400`) and unknown `workspaceKey` (`400`) while writing valid workspace keys atomically (`0o600`), and `POST /api/actions/{reconnect,clear,test-webhook}`.
- **Extended Existing Tests:**
  - `tests/ipc.test.ts`: `__command: "yield_to_sidecar"` honored by headless daemon, rejected by sidecar daemon, and end-to-end headless-to-sidecar takeover arbitration.
  - `tests/state.test.ts`: `getControlCenterWorkspaceSnapshots()`, `invalidateWorkspaceConfigCache()`, `getEnvOverriddenKeys()`, `getWorkspaceCwd()`.
  - `tests/logger.test.ts`: ring buffer ordering, `limit` clamping, redaction guarantee, and safe `daemon.log` pre-seeding.
  - `tests/config.test.ts`: `writeGlobalConfigAtomic()`, `writeWorkspaceConfigAtomic()`, privacy coupling normalization, scope enforcement, and malformed-file refusal.
  - `tests/e2e.test.ts`: ensure full lifecycle continues passing with `NativeDiscordIpcClient` (and no `@xhayper/discord-rpc`) while keeping `~/.gemini/` isolated.
- **Fitness Gates:** All 4 updated suites in `tests/gates/*.test.ts` (including `dependencies: {}`, `bin/daemon.js <= 350 KB`, `sidecar.json` `has_web_ui: true`, and loopback security redteam checks).
- **Standard Verification Commands:**
  ```bash
  npx tsc --noEmit
  npm run build
  npm run version:check
  npm test
  npm run test:gates
  ```
- **Manual Smoke Check (Post-Build):**
  - Launch sidecar with `ANTIGRAVITY_SIDECAR_WEB_PORT=43127 AGY_DISABLE_HOST_CONFIG_CHECK=1 node sidecars/daemon/main.mjs` and inspect `http://127.0.0.1:43127/` in a narrow Aux Pane viewport (~360px) across light and dark modes.
  - Verify `node bin/cli.js --status` reports `connectedPipe` and `webUiEnabled: true` with zero leaked webhook URLs or home paths.
  - Verify `npm ls --prod` shows `(empty)`.
