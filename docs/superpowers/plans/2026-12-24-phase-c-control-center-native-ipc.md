# Phase C — Discord Presence Control Center & Zero-Dependency Native Discord IPC (`v2.0.0`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Antigravity Discord Rich Presence `v2.0.0` with a zero-dependency native `node:net` Discord IPC client (`discord-ipc-0..9`) and an in-process loopback Sidecar Web UI Control Center (`has_web_ui: true`, `SIDECAR_UI_ENTRYPOINT_AUX_PANE`), eliminating `@xhayper/discord-rpc` completely (`dependencies: {}`).

**Architecture:** Keep the unified single-process sidecar daemon (`sidecars/daemon/`) and strict `L0` → `L3` acyclic DAG. Replace `@xhayper/discord-rpc` with `src/discord-ipc.ts` (`L1`), add the self-contained Control Center renderer `src/web-ui-html.ts` (`L1`), add the loopback-only HTTP server `src/web-ui-server.ts` (`L2`) activated exclusively when a valid `ANTIGRAVITY_SIDECAR_WEB_PORT` is supplied in sidecar mode, wire `yield_to_sidecar` hook-to-sidecar takeover over IPC, and tighten all ADRs, `AGENTS.md`, and `tests/gates/` fitness gates.

**Tech Stack:** TypeScript 5.7 (`ES2022`/`ESNext` ESM), Node.js `>= 20.0.0` built-ins (`node:net`, `node:http`, `node:crypto`, `node:fs`, `node:path`, `node:os`, `node:url`, `node:test`, `node:assert/strict`), `tsx`, `esbuild`, `@resvg/resvg-js` (dev-only). Runtime dependencies: **none (`{}`)**.

**Spec:** [Phase C Design Spec](../specs/2026-12-24-phase-c-control-center-and-native-ipc-design.md)

## Global Constraints
- Target runtime: Node.js `>= 20.0.0`, TypeScript `ES2022` / `ESNext` ESM (`tsconfig.json`), bundled via `scripts/build.mjs` (`esbuild`) into the existing 3 entrypoints (`bin/daemon.js`, `bin/dispatch.js`, `bin/cli.js`) — no 4th bundle.
- `package.json#dependencies` MUST be `{}` (zero runtime npm dependencies); remove `@xhayper/discord-rpc`.
- Updated strict acyclic `L0` → `L3` DAG:
  - `L0`: `config-schema`, `sanitizer`, `fs-atomic`, `circuit-breaker` (`node:*` only at runtime; zero imports from `L1`–`L3`; `import type` between `L0` permitted).
  - `L1`: `types`, `logger`, `pid-lock`, `host-config`, `git`, `techstack`, `webhook`, `ipc`, `discord-ipc`, `web-ui-html` (`node:*`, `L0`, `types.ts` only).
  - `L2`: `config`, `state`, `web-ui-server` (`node:*`, `L0`, `L1`).
  - `L3`: `dispatch`, `daemon`, `cli` (`dispatch.ts`: ONLY `node:*`, `./ipc.js`, `./types.js`; `cli.ts`: NEVER imports `daemon.ts`, `dispatch.ts`, `discord-ipc.ts`, `web-ui-server.ts`, or `web-ui-html.ts`; `daemon.ts`: zero npm runtime imports).
- Bundle ceilings & isolation: `bin/dispatch.js <= 25,600` bytes (`25 KB`, `<50ms` cold-start), `bin/cli.js <= 122,880` bytes (`120 KB`), `bin/daemon.js <= 358,400` bytes (`350 KB`, `0` occurrences of `@xhayper/discord-rpc`).
- Web UI HTTP server binds strictly to `"127.0.0.1"` ONLY when `ANTIGRAVITY_SIDECAR_WEB_PORT` is a valid integer in `1..65535` in sidecar mode (or `webUiPort` explicitly passed in tests, including `0`). Never bind to `0.0.0.0` or `::`.
- Web UI HTTP security: validate `Host` (`/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i`), validate `Origin` (reject cross-site `http(s)://`, permit non-HTTP proxy origins such as `plugin://`/`vscode-webview://` and absent `Origin`), reject `Sec-Fetch-Site: cross-site`, require per-boot `X-Agy-Csrf-Token` checked via `crypto.timingSafeEqual` on every `POST`, enforce `16 KB` (`16_384` bytes) max body (`413`), set `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and strict CSP `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'`.
- Zero raw `webhookUrl` tokens or unredacted `os.homedir()` paths in any HTTP API response, HTML page, log line, or CLI output; `webhookUrl` and `logEnabled` remain global/env-only; `POST /api/config` for `scope: "workspace"` accepts ONLY a `workspaceKey` already tracked by `PresenceStateMachine` and refuses to overwrite malformed non-empty JSON files.
- Zero `~/.gemini/config/config.json` writes, zero host DB/ASAR reads (`app.asar`, `state.vscdb`, `conversations/*.db`), zero AV redlines (`-WindowStyle Hidden`, `-EncodedCommand`, `Win32_Process`, `Get-CimInstance`, `Add-Type`, `WScript.Shell`), zero real `~/.gemini/` mutations during `npm test`.
- Zero UTF-8 BOM across repository text files; strict LF (`\n`) on `bin/*.js`, `scripts/*.mjs`, `tools/*.cjs`, `sidecars/**/*.mjs`.

## Review Focus
1. **Fragmented/coalesced Discord IPC chunks, `> 1 MB` frame bombs, and sleep/wake stale heartbeat recovery:** Incoming streams split across header/body boundaries or carrying multiple frames in one chunk must decode cleanly; headers declaring `len > 1_048_576` must close the socket and emit `"error"` + `"disconnected"` without unbounded allocation; missed `OP_PONG` past `heartbeatTimeoutMs` must emit `"disconnected"` for reconnect. *(Pinned in Task 1 — `tests/discord-ipc.test.ts`)*
2. **Malformed existing config preservation & workspace scope isolation on atomic writes:** `writeGlobalConfigAtomic` / `writeWorkspaceConfigAtomic` must throw instead of silently overwriting non-empty malformed JSON, reject/strip `webhookUrl`/`logEnabled`/daemon-only keys from workspace writes, normalize `privacyProfile` ↔ `privacyMode` coupling, and suppress duplicate reload warnings via `GlobalConfigWatcher.markSelfWrite()`. *(Pinned in Task 2 — `tests/config.test.ts` & `tests/state.test.ts`)*
3. **Hook-to-sidecar takeover races & `v1.6.0` pre-Web-UI upgrade safety:** `__command: "yield_to_sidecar"` must be accepted ONLY when `sidecarMode === false` (rejected with `{ ok: false }` by an active sidecar), and a new `v2.0.0` sidecar encountering an older `v1.6.0` sidecar (`sidecarMode: true`, no `webUiEnabled`, returning `unsupported_command`) must log a clear restart hint and yield cleanly (`exit 0`). *(Pinned in Task 3 — `tests/ipc.test.ts`)*
4. **Loopback CSRF, Host/Origin spoofing, `/assets/:name` path traversal, arbitrary workspace-path write attempts, and zero secret/home-path leakage:** Requests with spoofed `Host`, cross-site `http(s)://` `Origin`, `Sec-Fetch-Site: cross-site`, or missing/bad `X-Agy-Csrf-Token` must return `403`; `../` or invalid `/assets/` names must return `400`/`404`; unknown `workspaceKey` or workspace `webhookUrl`/`logEnabled` must return `400`; `GET /api/state` and `GET /` must never contain raw `webhookUrl` tokens or unredacted `os.homedir()`. *(Pinned in Task 5 — `tests/web-ui.test.ts`)*
5. **Zero-dependency bundle freshness, tightened `350 KB` daemon ceiling, `L0`–`L3` isolation, and `sidecar.json` `has_web_ui: true` schema:** `package.json#dependencies` must be `{}`, `bin/daemon.js` must match fresh `esbuild` output at `<= 358,400` bytes with `0` occurrences of `@xhayper/discord-rpc`, `bin/cli.js` must exclude `NativeDiscordIpcClient`/`WebUiServer`, and `sidecars/daemon/sidecar.json` must declare `has_web_ui: true` with `SIDECAR_UI_ENTRYPOINT_AUX_PANE`. *(Pinned in Tasks 6–7 — `tests/gates/*.test.ts`)*

## File Structure

### New Files
- `src/discord-ipc.ts` (`L1`): Zero-dependency `node:net` Discord IPC client (binary framing, `discord-ipc-0..9` discovery across Windows/macOS/Linux/Snap/Flatpak, `PING`/`PONG` heartbeat, `SET_ACTIVITY` / `clearActivity`).
- `src/web-ui-html.ts` (`L1`): Pure self-contained Control Center HTML/CSS/JS renderer (relative fetch URLs, visibility-aware polling, DOM-safe `textContent`, auto light/dark).
- `src/web-ui-server.ts` (`L2`): Loopback-only (`127.0.0.1`) HTTP Control Center server with `Host`/`Origin`/`Sec-Fetch-Site`/CSRF guards, allowlisted `/assets/:name`, and REST routes.
- `docs/adr/ADR-005-sidecar-web-ui-and-loopback-security.md`: Architecture Decision Record for unified sidecar Web UI & loopback security model.
- `tests/discord-ipc.test.ts`: Unit & local-pipe integration tests for `NativeDiscordIpcClient`.
- `tests/web-ui-html.test.ts`: Pure renderer escaping, CSP/no-external-URL, relative-path, and XSS-hygiene tests.
- `tests/web-ui.test.ts`: Loopback HTTP server security, asset serving, config persistence, action routes, and daemon integration tests.

### Modified Files
- `src/types.ts`: Add `IpcCommandPayload`, Control Center DTOs, and extend `DaemonStatusSnapshot` (`connectedPipe?`, `webUiEnabled?`).
- `src/logger.ts`: Add bounded in-memory ring buffer (`maxRecentLines`, default `200`, safe `64 KB` pre-seed) and `getRecentLines(limit?)`.
- `src/config.ts`: Add `writeGlobalConfigAtomic()`, `writeWorkspaceConfigAtomic()`, and `GlobalConfigWatcher.markSelfWrite()`.
- `src/state.ts`: Add `getControlCenterWorkspaceSnapshots()`, `invalidateWorkspaceConfigCache()`, `getEnvOverriddenKeys()`, `getGlobalConfigSnapshot()`, and `getWorkspaceCwd()`.
- `src/ipc.ts`: Add `IpcServer.onCommand` handler for `__command: "yield_to_sidecar"`.
- `src/daemon.ts`: Replace `@xhayper/discord-rpc` with `NativeDiscordIpcClient`, add `resolveSidecarWebPort()`, sidecar takeover flow, `WebUiServer` lifecycle, control methods (`getControlCenterState`, `getRecentLogs`, `forceReconnect`, `clearPresenceNow`, `testWebhookNow`, `saveConfigFromUi`), and update `DEFAULT_FALLBACK_VERSION` to `"2.0.0"`.
- `src/cli.ts`: Surface optional `connectedPipe` and `webUiEnabled` in `--status` output.
- `sidecars/daemon/sidecar.json`: Set `has_web_ui: true` and add `ui_config` (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`).
- `skills/discord-rpc/SKILL.md`: Add `[Discord Presence Control Center](sidecar://<plugin-dir>/daemon/)` pill guidance.
- `package.json` & `package-lock.json`: Remove `@xhayper/discord-rpc` (`dependencies: {}`), bump version to `2.0.0` in Task 8.
- `plugin.json`: Sync version to `2.0.0` in Task 8.
- `docs/adr/ADR-004-discord-rpc-dependency-and-roadmap.md`: Record completion of the `v2.0.0` native IPC migration.
- `AGENTS.md`: Update `L0`–`L3` DAG, `dependencies: {}`, `bin/daemon.js <= 350 KB`, loopback Web UI redline, and ADR-005 link.
- `README.md`: Document Control Center Aux Pane, zero-dep native IPC, and `v2.0.0` upgrade note.
- `tests/logger.test.ts`, `tests/config.test.ts`, `tests/state.test.ts`, `tests/ipc.test.ts`, `tests/cli.test.ts`, `tests/e2e.test.ts`.
- `tests/gates/architecture-fitness.test.ts`, `tests/gates/bundle-budget.test.ts`, `tests/gates/security-redteam.test.ts`.

---

### Task 1: Native Zero-Dependency Discord IPC Client (`src/discord-ipc.ts`)

**Files:**
- Create: `src/discord-ipc.ts`
- Test: `tests/discord-ipc.test.ts`

**Interfaces:**
- Consumes: Node built-ins only (`node:crypto`, `node:events`, `node:fs`, `node:net`, `node:path`).
- Produces (`src/discord-ipc.ts`):
  - `export const DISCORD_IPC_OPCODE = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 } as const;`
  - `export type DiscordIpcOpcode = (typeof DISCORD_IPC_OPCODE)[keyof typeof DISCORD_IPC_OPCODE];`
  - `export const MAX_IPC_FRAME_BYTES = 1_048_576;`
  - `export interface DecodedIpcFrame { op: number; data: unknown; }`
  - `export interface DiscordActivityPayload { details?: string; state?: string; startTimestamp?: number | Date; largeImageKey?: string; largeImageText?: string; smallImageKey?: string; smallImageText?: string; buttons?: Array<{ label: string; url: string }>; partyId?: string; partySize?: number; partyMax?: number; }`
  - `export interface DiscordRpcClientLike { readonly connectedPipe?: string; user?: { setActivity?: (payload: DiscordActivityPayload) => Promise<unknown>; clearActivity?: () => Promise<unknown>; }; transport?: { on?: (event: string, listener: (...args: unknown[]) => void) => unknown; removeAllListeners?: () => unknown; }; on?: (event: string, listener: (...args: unknown[]) => void) => unknown; removeAllListeners?: () => unknown; login: () => Promise<unknown>; destroy?: () => Promise<unknown> | void; }`
  - `export interface NativeDiscordIpcClientOptions { clientId: string; pipeId?: number; candidatePaths?: string[]; connectTimeoutMs?: number; handshakeTimeoutMs?: number; requestTimeoutMs?: number; heartbeatIntervalMs?: number; heartbeatTimeoutMs?: number; pid?: number; }`
  - `export function encodeIpcFrame(op: DiscordIpcOpcode, payload: unknown): Buffer`
  - `export function decodeIpcFrames(buffer: Buffer, maxFrameBytes?: number): { frames: DecodedIpcFrame[]; rest: Buffer; oversized: boolean }`
  - `export function extractPipeLabel(socketPath: string): string`
  - `export function getDiscordIpcCandidatePaths(options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; pipeId?: number }): string[]`
  - `export class NativeDiscordIpcClient extends EventEmitter implements DiscordRpcClientLike`

- [ ] **Step 1: Write failing tests in `tests/discord-ipc.test.ts`**

Using real temp pipes (`\\.\pipe\agy-test-discord-ipc-...` on `win32` or `path.join(tmpDir, "discord-ipc-...")` on POSIX) and `net.createServer`, cover:
- `encodeIpcFrame()` / `decodeIpcFrames()`: round-trips JSON payloads with 8-byte little-endian `[op, len]` header.
- `decodeIpcFrames()` handles **fragmented** header/body chunks (feed 3 bytes, then 6 bytes, then remaining) and **coalesced** multi-frame chunks (2 frames in one `Buffer`).
- `decodeIpcFrames()` sets `oversized: true` when header `len > MAX_IPC_FRAME_BYTES` (`1_048_576`), and live client closes socket + emits `"error"` and `"disconnected"` without buffering past the cap.
- `extractPipeLabel("\\\\?\\pipe\\discord-ipc-0") === "discord-ipc-0"` and `extractPipeLabel("/run/user/1000/discord-ipc-2") === "discord-ipc-2"`.
- `getDiscordIpcCandidatePaths()`:
  - `win32`: returns `\\?\pipe\discord-ipc-0` through `\\?\pipe\discord-ipc-9` (or single pipe when `pipeId: 2`).
  - `darwin`: deduplicates `TMPDIR`/`/tmp` and yields `discord-ipc-0..9`.
  - `linux`: includes `$XDG_RUNTIME_DIR/discord-ipc-*`, `snap.discord/discord-ipc-*`, and Flatpak `app/{com.discordapp.Discord,com.discordapp.DiscordCanary,com.discordapp.DiscordPTB,dev.vencord.Vesktop}/discord-ipc-*`.
- `login()` fallback: candidate `0` missing/refused → candidate `1` succeeds, sends `OP_HANDSHAKE` `{ v: 1, client_id: "123" }`, receives `{ evt: "READY" }`, sets `connectedPipe === "discord-ipc-1"`, emits `"ready"`.
- Incoming `OP_PING` with payload `"abc"` triggers automatic `OP_PONG` echoing `"abc"`.
- Missed `OP_PONG` past `heartbeatTimeoutMs` (test with `heartbeatIntervalMs: 40, heartbeatTimeoutMs: 90`) closes socket and emits `"disconnected"`.
- `user.setActivity()` sends exact `SET_ACTIVITY` wire payload (`cmd: "SET_ACTIVITY"`, `args.pid`, `activity.type: 0`, `activity.instance: false`, `timestamps.start` from `Date`, `assets`, `party.size: [2, 4]`, `buttons`, `nonce`), resolves on matching `nonce` reply, and rejects on `evt: "ERROR"` or socket close.
- `user.clearActivity()` sends `{ cmd: "SET_ACTIVITY", args: { pid, activity: null }, nonce }` and resolves on matching `nonce`.
- `destroy()` is idempotent, clears timers, rejects pending requests, removes listeners (leaving no-op `"error"` handler), and clears `connectedPipe`.

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test tests/discord-ipc.test.ts`
Expected: FAIL (`Cannot find module '../src/discord-ipc.js'`).

- [ ] **Step 3: Implement `src/discord-ipc.ts`**

Implement the exact exports in **Interfaces** using `node:net`, `node:fs`, `node:path`, `node:crypto`, and `node:events`:
- Defaults: `connectTimeoutMs = 1000`, `handshakeTimeoutMs = 5000`, `requestTimeoutMs = 5000`, `heartbeatIntervalMs = 15_000`, `heartbeatTimeoutMs = 30_000`, `pid = process.pid`.
- On POSIX (when using default discovery), filter candidates with `fs.existsSync(p)` before calling `net.createConnection`. Keep explicit `candidatePaths` intact (skipping non-existent POSIX paths only if `existsSync` is false, or letting `createConnection` fail fast with bounded timeout).
- Malformed JSON in a valid-length frame is skipped safely without crashing.
- Omit empty optional sub-objects (`timestamps`, `assets`, `party`, `buttons`) from `SET_ACTIVITY` payload.
- Unref heartbeat and request timeout timers so they never keep a test/CLI process alive.
- Keep `this.transport = { on: ..., removeAllListeners: ... }` as a lightweight facade delegating to no-op/close hooks so `RpcDaemon` listeners stay compatible with `DiscordRpcClientLike`.

- [ ] **Step 4: Run test and typecheck**

Run: `npx tsx --test tests/discord-ipc.test.ts && npx tsc --noEmit`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add src/discord-ipc.ts tests/discord-ipc.test.ts
git commit -m "feat: add zero-dependency native Discord IPC client (discord-ipc-0..9)"
```

---

### Task 2: Control Center DTOs, Log Ring Buffer, Atomic Config Writers, & State Snapshots

**Files:**
- Modify: `src/types.ts`
- Modify: `src/logger.ts`
- Modify: `src/config.ts`
- Modify: `src/state.ts`
- Test: `tests/logger.test.ts`, `tests/config.test.ts`, `tests/state.test.ts`

**Interfaces:**
- Consumes: `src/config-schema.ts` (`CONFIG_SCHEMA`, `WORKSPACE_OVERRIDE_KEYS`, `ConfigKey`, `ConfigOverrides`, `parseConfigObject`, `toWorkspaceOverrides`), `src/fs-atomic.ts` (`assertNoSymlinkInChainSync`, `writeFileAtomicSync`), `src/sanitizer.ts` (`sanitizeHomeDirPaths`, `sanitizeLogLine`), `src/circuit-breaker.ts` (`CircuitBreaker.getSnapshot()`).
- Produces:
  - `src/types.ts`:
    - Extend `DaemonStatusSnapshot` with `connectedPipe?: string; webUiEnabled?: boolean;`
    - `export interface IpcCommandPayload { __command: "yield_to_sidecar"; }`
    - `export type ConfigScopeTarget = "global" | "workspace";`
    - `export interface WebhookStatusSummary { configured: boolean; host?: string; }`
    - `export interface BreakerHealthSummary { open: boolean; failCount: number; remainingMs: number; }`
    - `export interface WorkspaceSummaryItem { key: string; name: string; displayPath: string; branch?: string; status: PresenceStatus; activeSubagents: number; effectivePrivacyProfile: PrivacyProfile; hasWorkspaceConfig: boolean; workspaceOverrides: Partial<PluginConfig>; gitBreaker: BreakerHealthSummary; }`
    - `export interface ControlCenterStateSnapshot { daemon: DaemonStatusSnapshot; preview: PresenceActivity | null; workspaces: WorkspaceSummaryItem[]; globalConfig: Partial<PluginConfig>; effectiveConfig: Partial<PluginConfig>; envOverriddenKeys: string[]; webhook: WebhookStatusSummary; webhookBreakers: Array<{ id: string; open: boolean; failCount: number; remainingMs: number }>; }`
    - `export interface ConfigSaveRequest { scope: ConfigScopeTarget; workspaceKey?: string; updates: Record<string, unknown>; removeKeys?: string[]; }`
  - `src/logger.ts`:
    - `DaemonLoggerOptions.maxRecentLines?: number` (default `200`)
    - `DaemonLogger.getRecentLines(limit?: number): string[]` (clamped to `1..maxRecentLines`, oldest → newest)
  - `src/config.ts`:
    - `export function writeGlobalConfigAtomic(filePath: string, updates: Partial<ConfigOverrides>, options?: { removeKeys?: ConfigKey[] }): Partial<PluginConfig>`
    - `export function writeWorkspaceConfigAtomic(cwd: string, updates: Partial<ConfigOverrides>, options?: { removeKeys?: Array<keyof PluginConfig> }): Partial<PluginConfig>`
    - `GlobalConfigWatcher.markSelfWrite(objOrRaw: unknown): string`
  - `src/state.ts`:
    - `PresenceStateMachine.getControlCenterWorkspaceSnapshots(homeDir?: string): WorkspaceSummaryItem[]`
    - `PresenceStateMachine.invalidateWorkspaceConfigCache(workspaceKey?: string): void`
    - `PresenceStateMachine.getEnvOverriddenKeys(): string[]`
    - `PresenceStateMachine.getGlobalConfigSnapshot(): Partial<PluginConfig>`
    - `PresenceStateMachine.getWorkspaceCwd(workspaceKey: string): string | undefined`

- [ ] **Step 1: Write failing tests in `tests/logger.test.ts`, `tests/config.test.ts`, and `tests/state.test.ts`**

- `tests/logger.test.ts`:
  - `getRecentLines()` returns redacted lines immediately (even before async disk flush), caps at `maxRecentLines` (dropping oldest), clamps `limit` to `1..maxRecentLines`, and keeps oldest → newest ordering.
  - Pre-seeds from trailing `<= 64 KB` of an existing `daemon.log` on construction, sanitizing webhook tokens & home paths via `sanitizeLogLine`, and fails silently on missing/symlinked log file.
- `tests/config.test.ts`:
  - `writeGlobalConfigAtomic()`: creates `0o600` JSON when file is missing (`ENOENT`), merges validated updates while preserving unrelated valid keys, removes `removeKeys`, normalizes `privacyProfile` ↔ `privacyMode` (switching `"stealth"` → `"balanced"` sets `privacyMode: false`), and **throws** (without modifying disk) when existing file is non-empty malformed JSON.
  - `writeWorkspaceConfigAtomic()`: creates `.agents/discord-rpc.json` (`0o600`, symlink-safe), **strips/ignores** `webhookUrl`, `logEnabled`, `clientId`, `watchdogTimeoutSeconds`, `subagentTtlSeconds`, normalizes privacy coupling, and refuses to overwrite malformed existing JSON.
  - `GlobalConfigWatcher.markSelfWrite()`: suppresses the `onChange` callback triggered by an immediately matching self-write.
- `tests/state.test.ts`:
  - `getControlCenterWorkspaceSnapshots()` returns winning workspace first, redacts `displayPath` via `sanitizeHomeDirPaths`, omits `__default__` unless active, reports `hasWorkspaceConfig`, `workspaceOverrides`, `gitBreaker`, `activeSubagents`, and `effectivePrivacyProfile`.
  - `invalidateWorkspaceConfigCache()` makes updated `.agents/discord-rpc.json` take effect immediately without advancing clock past `configCacheTtlMs`.
  - `getEnvOverriddenKeys()` returns sorted key names only (zero env values).
  - `getGlobalConfigSnapshot()` omits `webhookUrl`.
  - `getWorkspaceCwd()` returns resolved `cwd` for tracked workspace keys and `undefined` for unknown keys or `__default__`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx tsx --test tests/logger.test.ts tests/config.test.ts tests/state.test.ts`
Expected: FAIL (missing new methods/exports).

- [ ] **Step 3: Implement changes in `src/types.ts`, `src/logger.ts`, `src/config.ts`, and `src/state.ts`**

- `src/logger.ts`: Keep `recentLines: string[]` capped at `maxRecentLines` (default `200`). In constructor, best-effort pre-seed from up to the last `65_536` bytes of `this.logFile` after `assertNoSymlinkInChainSync(this.logFile, { expectDir: false })`, discarding a potentially truncated first line if reading from offset `> 0`, and sanitizing every line with `sanitizeLogLine(line, this.homeDir)`.
- `src/config.ts`: Implement a shared internal `readExistingObjectStrictForWrite(filePath)` that treats `ENOENT` or whitespace-only files as `{}` and throws `Error("Refusing to overwrite malformed JSON config ...")` for non-empty malformed JSON or non-object JSON. Merge `parseConfigObject(existing)` with `parseConfigObject(updates)`, apply `removeKeys`, handle `privacyProfile` ↔ `privacyMode` explicitly so setting `privacyProfile: "balanced"` / `"showcase"` sets `privacyMode: false` and setting `privacyProfile: "stealth"` sets `privacyMode: true`, then write `JSON.stringify(merged, null, 2) + "\n"` via `writeFileAtomicSync`. For workspace config, verify `.agents` dir chain with `assertNoSymlinkInChainSync` before `mkdirSync({ recursive: true })` and restrict all merged/removed keys to `WORKSPACE_OVERRIDE_KEYS`.
- `src/state.ts`: Add the 5 snapshot/cache methods matching **Interfaces** above. Notice `this.baseConfig` holds global+defaults (excluding env) — keep a clean `globalConfig` snapshot (with `webhookUrl` omitted) for `getGlobalConfigSnapshot()`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx tsx --test tests/logger.test.ts tests/config.test.ts tests/state.test.ts && npx tsc --noEmit`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/logger.ts src/config.ts src/state.ts tests/logger.test.ts tests/config.test.ts tests/state.test.ts
git commit -m "feat: add Control Center DTOs, log ring buffer, atomic config writers, and state snapshots"
```

---

### Task 3: IPC `yield_to_sidecar` Command, `RpcDaemon` Native IPC Migration & Control Actions

**Files:**
- Modify: `src/ipc.ts`
- Modify: `src/daemon.ts`
- Modify: `src/cli.ts`
- Test: `tests/ipc.test.ts`, `tests/cli.test.ts`

**Interfaces:**
- Consumes: `NativeDiscordIpcClient`, `DiscordRpcClientLike` (Task 1); `IpcCommandPayload`, `ControlCenterStateSnapshot`, `ConfigSaveRequest`, `DaemonLogger.getRecentLines`, `writeGlobalConfigAtomic`, `writeWorkspaceConfigAtomic`, `GlobalConfigWatcher.markSelfWrite`, `PresenceStateMachine` snapshot methods (Task 2).
- Produces:
  - `src/ipc.ts`: `IpcServer.onCommand?: (cmd: IpcCommandPayload) => boolean | Promise<boolean>`
  - `src/daemon.ts`:
    - `export function resolveSidecarWebPort(env: NodeJS.ProcessEnv): number | undefined`
    - `DaemonOptions`: `rpcClient?: DiscordRpcClientLike`, `clientFactory?: () => DiscordRpcClientLike`, `webUiPort?: number`, `enableWebUi?: boolean`, `onYieldExit?: () => void`
    - `RpcDaemon.getControlCenterState(): ControlCenterStateSnapshot`
    - `RpcDaemon.getRecentLogs(limit?: number): { lines: string[]; logEnabled: boolean }`
    - `RpcDaemon.forceReconnect(): Promise<{ ok: boolean; discordConnected: boolean; connectedPipe?: string }>`
    - `RpcDaemon.clearPresenceNow(): Promise<{ ok: boolean }>`
    - `RpcDaemon.testWebhookNow(): Promise<WebhookDeliveryResult>`
    - `RpcDaemon.saveConfigFromUi(request: ConfigSaveRequest): { ok: true; state: ControlCenterStateSnapshot } | { ok: false; status: number; error: string }`
  - `src/cli.ts`: include `connectedPipe` and `webUiEnabled` in `--status` JSON & text output when present.

- [ ] **Step 1: Write failing tests in `tests/ipc.test.ts` and `tests/cli.test.ts`**

- `tests/ipc.test.ts`:
  - `IpcServer` dispatches `{ __command: "yield_to_sidecar" }` to `onCommand` (`{ ok: true }` / `{ ok: false }`) and returns `{ ok: false, error: "unsupported_command" }` for unknown `__command`.
  - Headless `RpcDaemon` (`sidecarMode: false`) accepts `yield_to_sidecar`, stops cleanly (`clearActivity()` + releases PID lock/IPC), and invokes `onYieldExit()`.
  - Sidecar `RpcDaemon` (`sidecarMode: true`) rejects `yield_to_sidecar` (`{ ok: false }`) and stays alive.
  - End-to-end takeover: headless daemon starts first → sidecar daemon with `webUiPort: 0` starts second → queries status, sends `yield_to_sidecar`, waits for release, and claims ownership cleanly!
  - Pre-`v2.0.0` upgrade case: mock IPC server returns `{ ok: true, data: { sidecarMode: true, pid: 99999 } }` (no `webUiEnabled`) and `{ ok: false, error: "unsupported_command" }` for `yield_to_sidecar` → new sidecar logs restart hint and throws `DaemonAlreadyRunningError`.
  - `resolveSidecarWebPort()`: `"43127"` → `43127`; `""`, `"0"`, `"70000"`, `"abc"`, `"123abc"` → `undefined`.
  - Control actions: `getControlCenterState()` omits raw `webhookUrl` (exposes `webhook: { configured: true, host: "discord.com" }`) and includes `connectedPipe`; `saveConfigFromUi()` rejects workspace `webhookUrl`/`logEnabled` (`400`), rejects unknown `workspaceKey` (`400`), rejects invalid `webhookUrl` (`400` without echoing URL), saves valid global/workspace configs; `forceReconnect()`, `clearPresenceNow()`, and `testWebhookNow()` behave as specified.
- `tests/cli.test.ts`:
  - `--status` (text and `--json`) surfaces `connectedPipe` and `webUiEnabled` when present in `DaemonStatusSnapshot` (sanitized via `sanitizeText`).

- [ ] **Step 2: Run tests to verify failure**

Run: `npx tsx --test tests/ipc.test.ts tests/cli.test.ts`
Expected: FAIL (missing `onCommand`, `resolveSidecarWebPort`, control methods).

- [ ] **Step 3: Implement changes in `src/ipc.ts`, `src/daemon.ts`, and `src/cli.ts`**

- `src/ipc.ts`: Handle `typeof parsed.__command === "string"` right alongside `typeof parsed.__query === "string"`.
- `src/daemon.ts`:
  - Swap `import { Client } from "@xhayper/discord-rpc"` for `import { NativeDiscordIpcClient, type DiscordRpcClientLike } from "./discord-ipc.js"`.
  - Add `resolveSidecarWebPort()` strictly accepting `/^\d+$/` parsed into `1..65535`.
  - Wire `this.ipcServer.onCommand` in `claimLockAndBindIpc()`.
  - Implement takeover loop (query `status` `250ms` → if `!sidecarMode || !webUiEnabled`, send `yield_to_sidecar` `300ms` → if `ok: true`, poll `claimOwnership` every `100ms` up to `1500ms`; if `!webUiEnabled && unsupported_command`, log restart hint for `v1.6.0` → `v2.0.0` upgrade and yield).
  - Add `connectedPipe` (from `this.rpcClient.connectedPipe`) and `webUiEnabled` (boolean) to `getStatusSnapshot()`.
  - Implement `getControlCenterState()`, `getRecentLogs()`, `forceReconnect()`, `clearPresenceNow()`, `testWebhookNow()`, and `saveConfigFromUi()` matching Spec §5.2 verbatim.
  - Validate `updates` in `saveConfigFromUi()`: reject unknown scope, reject `webhookUrl`/`logEnabled`/daemon-only keys for `workspace`, reject invalid `webhookUrl` via `validateDiscordWebhookUrl()`, reject invalid `customButtonUrl` via `validateRpcButtonUrl()`, reject malformed existing config errors with `400`/`500` without leaking secrets/home paths, mark `globalConfigWatcher?.markSelfWrite()` for global saves, and call `stateMachine.invalidateWorkspaceConfigCache(workspaceKey)` for workspace saves.
- `src/cli.ts`: Update `handleStatus()` to include `connectedPipe` and `webUiEnabled` cleanly when defined.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx tsx --test tests/ipc.test.ts tests/cli.test.ts && npx tsc --noEmit`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add src/ipc.ts src/daemon.ts src/cli.ts tests/ipc.test.ts tests/cli.test.ts
git commit -m "feat: migrate RpcDaemon to native Discord IPC, add yield takeover and control actions"
```

---

### Task 4: Self-Contained Control Center HTML Renderer (`src/web-ui-html.ts`)

**Files:**
- Create: `src/web-ui-html.ts`
- Test: `tests/web-ui-html.test.ts`

**Interfaces:**
- Consumes: none (pure zero-dependency function — `L1` module).
- Produces:
  - `export function renderControlCenterHtml(options: { csrfToken: string; version: string }): string`

- [ ] **Step 1: Write failing tests in `tests/web-ui-html.test.ts`**

Cover:
- Contains `<meta name="agy-csrf" content="...">` with HTML-attribute-escaped `csrfToken` (test token containing `"><script>alert(1)</script>`).
- Escapes `version` in rendered HTML.
- Contains zero external `http://` or `https://` `<script>`, `<link>`, or `@import` URLs.
- Contains zero `innerHTML` assignments (safe DOM building via `createElement` + `textContent` only).
- Uses relative paths (`api/state`, `api/logs`, `api/config`, `api/actions/reconnect`, `api/actions/clear`, `api/actions/test-webhook`, `assets/`) for Antigravity sidecar proxy compatibility.
- Includes `document.visibilityState` check for polling pause/resume.
- Includes `@media (prefers-color-scheme: dark)` and responsive Aux Pane styling.
- Includes controls for: Force Reconnect, Clear Presence, Privacy switcher (`stealth`, `balanced`, `showcase`), Scope selector (`global` / workspace), Webhook Studio (`Save`, `Test Webhook`, `Remove`, password-type write-only input), and Diagnostics/Logs viewer.

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test tests/web-ui-html.test.ts`
Expected: FAIL (`Cannot find module '../src/web-ui-html.js'`).

- [ ] **Step 3: Implement `src/web-ui-html.ts`**

Build the pure self-contained HTML/CSS/JS template tuned for `300px–560px` Aux Pane width, auto light/dark Discord-inspired card preview, real `assets/<key>.png` icon rendering with safe SVG/monogram fallback on `onerror`, live ticking elapsed timer from `startTimestamp`, *"Overridden by env"* badges, write-only webhook input (never prefilled), inline toast feedback, collapsible sanitized log tail, `X-Agy-Csrf-Token` header on all `POST` requests, `document.visibilityState === "visible"` gated polling (`2000ms` state, `4000ms` logs when expanded), and `textContent` / `createElement` everywhere (zero `innerHTML`).

- [ ] **Step 4: Run test and typecheck**

Run: `npx tsx --test tests/web-ui-html.test.ts && npx tsc --noEmit`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add src/web-ui-html.ts tests/web-ui-html.test.ts
git commit -m "feat: add self-contained Control Center HTML/CSS/JS renderer"
```

---

### Task 5: Loopback Sidecar Web UI Server (`src/web-ui-server.ts`) & `RpcDaemon` Lifecycle Integration

**Files:**
- Create: `src/web-ui-server.ts`
- Modify: `src/daemon.ts`
- Test: `tests/web-ui.test.ts`

**Interfaces:**
- Consumes: `renderControlCenterHtml` (`src/web-ui-html.ts`), `assertNoSymlinkInChainSync` (`src/fs-atomic.ts`), `ControlCenterStateSnapshot`, `ConfigSaveRequest` (`src/types.ts`), `WebhookDeliveryResult` (`src/webhook.ts`).
- Produces (`src/web-ui-server.ts`):
  - `export interface WebUiServerHandler { getControlCenterState: () => ControlCenterStateSnapshot; getRecentLogs: (limit?: number) => { lines: string[]; logEnabled: boolean }; saveConfigFromUi: (req: ConfigSaveRequest) => { ok: true; state: ControlCenterStateSnapshot } | { ok: false; status: number; error: string }; forceReconnect: () => Promise<{ ok: boolean; discordConnected: boolean; connectedPipe?: string }>; clearPresenceNow: () => Promise<{ ok: boolean }>; testWebhookNow: () => Promise<WebhookDeliveryResult>; }`
  - `export interface WebUiServerOptions { port: number; version: string; assetsDir: string; handler: WebUiServerHandler; csrfToken?: string; onWarning?: (msg: string) => void; }`
  - `export class WebUiServer { readonly csrfToken: string; get port(): number | null; start(): Promise<number>; stop(): Promise<void>; }`

- [ ] **Step 1: Write failing tests in `tests/web-ui.test.ts`**

Using `node:http` requests against a real `WebUiServer` bound on `port: 0` (plus one end-to-end `RpcDaemon` integration test with `webUiPort: 0`):
- Binds strictly to `127.0.0.1` (`server.address().address === "127.0.0.1"`).
- Security guards return `403`:
  - Non-loopback `Host: evil.example:43127`.
  - Cross-site `Origin: https://evil.example`.
  - `Sec-Fetch-Site: cross-site`.
  - Missing or mismatched `X-Agy-Csrf-Token` on every `POST` route.
- Non-HTTP proxy origin `Origin: plugin://antigravity` and absent `Origin` are **allowed** (`200`).
- `POST /api/config` body larger than `16_384` bytes returns `413`; invalid JSON returns `400`; wrong `Content-Type` returns `415`/`400`.
- `GET /` returns `200 text/html; charset=utf-8`, strict `Content-Security-Policy`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and zero raw webhook secrets.
- `GET /assets/typescript.png` returns `200 image/png`; `/assets/..%2Fpackage.json`, `/assets/../../secret.png`, and `/assets/BAD-NAME.png` return `400`/`404`.
- `GET /api/state` returns sanitized snapshot omitting raw `webhookUrl` and raw `os.homedir()`.
- `GET /api/logs?limit=999` clamps `limit` cleanly to `200` and returns redacted lines.
- `POST /api/config` global save, workspace save (valid tracked key + atomic `0o600`), unknown `workspaceKey` (`400`), workspace `webhookUrl`/`logEnabled` (`400`), and invalid `webhookUrl` (`400`).
- `POST /api/actions/reconnect`, `/api/actions/clear`, and `/api/actions/test-webhook` invoke handler and return expected JSON.
- `RpcDaemon` integration: starts `WebUiServer` only when `webUiPort !== undefined` (headless `sidecarMode: false` without `webUiPort` keeps `webUiEnabled: false`), exposes `webUiEnabled: true` in `getStatusSnapshot()`, and closes the HTTP port cleanly on `daemon.stop()`.

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test tests/web-ui.test.ts`
Expected: FAIL (`Cannot find module '../src/web-ui-server.js'`).

- [ ] **Step 3: Implement `src/web-ui-server.ts` and wire into `src/daemon.ts`**

- `src/web-ui-server.ts`:
  - `server.listen(this.requestedPort, "127.0.0.1")`.
  - Generate `this.csrfToken = options.csrfToken ?? crypto.randomBytes(24).toString("hex")`; compare with `crypto.timingSafeEqual` over equal-length UTF-8 buffers.
  - Enforce `Host`, `Origin`, `Sec-Fetch-Site`, CSRF on `POST`, `MAX_BODY_BYTES = 16_384`, security headers on all responses, and allowlist `/^[a-z0-9_]+\.png$/` + `assertNoSymlinkInChainSync` on `GET /assets/:name`.
- `src/daemon.ts`:
  - Resolve `webUiPort`: explicit `options.webUiPort` when defined (if `enableWebUi !== false`), or in `runStandaloneDaemon()` set `webUiPort: sidecarMode ? resolveSidecarWebPort(env) : undefined`.
  - Resolve `assetsDir` via `path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "discord-rpc")`.
  - Start `WebUiServer` after `claimLockAndBindIpc()` succeeds; on startup error, log warning and continue running Discord RPC cleanly (or handle cleanly without leaking socket). Stop `WebUiServer` in `RpcDaemon.stop()`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx tsx --test tests/web-ui.test.ts tests/ipc.test.ts && npx tsc --noEmit`
Expected: All PASS, exit `0`.

- [ ] **Step 5: Commit**

```bash
git add src/web-ui-server.ts src/daemon.ts tests/web-ui.test.ts
git commit -m "feat: add loopback Sidecar Web UI server and wire into RpcDaemon lifecycle"
```

---

### Task 6: Sidecar Manifest (`has_web_ui: true`), Bundled Skill, & Zero Runtime Dependencies

**Files:**
- Modify: `sidecars/daemon/sidecar.json`
- Modify: `skills/discord-rpc/SKILL.md`
- Modify: `package.json`, `package-lock.json`
- Modify: `src/daemon.ts` (`DEFAULT_FALLBACK_VERSION = "2.0.0"`)
- Verify/Modify: `tests/e2e.test.ts` (only if any mock depended on `@xhayper/discord-rpc` internals)

**Interfaces:**
- Consumes: Task 1–5 complete runtime.
- Produces: `package.json#dependencies: {}`, `sidecars/daemon/sidecar.json` with `has_web_ui: true` + `ui_config`, updated `skills/discord-rpc/SKILL.md`, freshly built `bin/*.js` with `bin/daemon.js <= 358,400` bytes.

- [ ] **Step 1: Uninstall `@xhayper/discord-rpc` and update manifests**

1. Run: `npm uninstall @xhayper/discord-rpc` (removes dependency from `package.json` & `package-lock.json` so `dependencies` becomes `{}` or absent — set `"dependencies": {}` explicitly in `package.json` so tools/gates see an empty object).
2. Update `sidecars/daemon/sidecar.json`:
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
3. Update `skills/discord-rpc/SKILL.md`: add a concise **Control Center UI** section instructing the agent to surface `[Discord Presence Control Center](sidecar://<plugin-dir>/daemon/)` when the user wants to open the visual live preview, privacy switcher, button/webhook studio, or live log viewer.
4. Update `DEFAULT_FALLBACK_VERSION` in `src/daemon.ts` from `"1.6.0"` to `"2.0.0"`.

- [ ] **Step 2: Rebuild bundles and verify E2E + bundle size**

Run: `npm run build && node -e "const fs=require('fs'); for (const f of ['bin/daemon.js','bin/dispatch.js','bin/cli.js']) console.log(f, fs.statSync(f).size, 'bytes')" && npx tsx --test tests/e2e.test.ts`
Expected: Build succeeds, `bin/daemon.js <= 358,400` bytes, `bin/dispatch.js <= 25,600` bytes, `bin/cli.js <= 122,880` bytes, E2E tests PASS.

- [ ] **Step 3: Commit**

```bash
git add package.json package-lock.json sidecars/daemon/sidecar.json skills/discord-rpc/SKILL.md src/daemon.ts bin/
git commit -m "feat: remove @xhayper/discord-rpc, enable sidecar Web UI manifest, and update skill"
```

---

### Task 7: Governance Docs, ADRs & Tightened Fitness Gates

**Files:**
- Modify: `docs/adr/ADR-004-discord-rpc-dependency-and-roadmap.md`
- Create: `docs/adr/ADR-005-sidecar-web-ui-and-loopback-security.md`
- Modify: `AGENTS.md`
- Modify: `tests/gates/architecture-fitness.test.ts`
- Modify: `tests/gates/bundle-budget.test.ts`
- Modify: `tests/gates/security-redteam.test.ts`

**Interfaces:**
- Consumes: Task 1–6 codebase and build artifacts.
- Produces: Automated gates enforcing `dependencies: {}`, updated `L0`–`L3` DAG, `bin/daemon.js <= 358,400` bytes, `0` `@xhayper/discord-rpc` references, `has_web_ui: true` + `ui_config` Aux Pane contract, and loopback Web UI security redteam checks.

- [ ] **Step 1: Update ADRs and `AGENTS.md`**

- `docs/adr/ADR-004-discord-rpc-dependency-and-roadmap.md`: add `v2.0.0` Addendum recording that `@xhayper/discord-rpc` has been replaced by zero-dependency `src/discord-ipc.ts` (`dependencies: {}`, `bin/daemon.js <= 350 KB`).
- `docs/adr/ADR-005-sidecar-web-ui-and-loopback-security.md`: document unified sidecar Web UI (`ANTIGRAVITY_SIDECAR_WEB_PORT`), `127.0.0.1` loopback binding, `Host`/`Origin`/`Sec-Fetch-Site`/CSRF security model, relative proxy-safe fetches, workspace-key write restriction, and `yield_to_sidecar` takeover (plus cold-reset & `v1.6.0` upgrade restart note).
- `AGENTS.md`: update `L0`–`L3` DAG table (`discord-ipc`, `web-ui-html` in `L1`; `web-ui-server` in `L2`), update `bin/daemon.js` ceiling (`<= 358,400` bytes / `350 KB`), update runtime dependencies rule (`{}` — zero runtime npm dependencies), add Web UI loopback security redline, and link `ADR-005`.

- [ ] **Step 2: Update the 3 fitness gate suites**

- `tests/gates/architecture-fitness.test.ts`:
  - Add `"discord-ipc"` and `"web-ui-html"` to `LAYER_L1`; add `"web-ui-server"` to `LAYER_L2`.
  - Update `src/cli.ts` forbidden-imports test to also forbid `discord-ipc`, `web-ui-server`, and `web-ui-html`.
  - Update `package.json#dependencies` assertion to `assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [])`.
  - Update `sidecars/daemon/sidecar.json` test to assert `has_web_ui === true`, `ui_config.display_name` is non-empty string, and `ui_config.views` has at least one entry with `entrypoint === "SIDECAR_UI_ENTRYPOINT_AUX_PANE"`, non-empty `title`, and non-empty `path`.
- `tests/gates/bundle-budget.test.ts`:
  - Lower `bin/daemon.js` `maxBytes` from `1_750_000` to `358_400`.
  - Add test asserting `bin/daemon.js` has `0` occurrences of `@xhayper/discord-rpc`.
  - Add `"NativeDiscordIpcClient"` and `"WebUiServer"` to `CLI_FORBIDDEN_SYMBOLS`.
- `tests/gates/security-redteam.test.ts`:
  - Add test asserting `src/web-ui-server.ts` calls `.listen(..., "127.0.0.1")`, contains no `"0.0.0.0"` or `"::"` listen binding, and references `timingSafeEqual`, `X-Agy-Csrf-Token` (case-insensitive), `sec-fetch-site`, `origin`, and `host`.

- [ ] **Step 3: Run fitness gates**

Run: `npm run test:gates`
Expected: All 4 gate suites PASS, exit `0`.

- [ ] **Step 4: Commit**

```bash
git add docs/adr/ AGENTS.md tests/gates/
git commit -m "docs: add ADR-005, update ADR-004/AGENTS, and tighten Phase C fitness gates"
```

---

### Task 8: README, Version Bump (`2.0.0`), Full Verification & Live Smoke Check

**Files:**
- Modify: `README.md`
- Modify: `package.json`, `plugin.json` (via `npm run version:bump 2.0.0`)

**Interfaces:**
- Consumes: Tasks 1–7 complete implementation & passing gates.
- Produces: Synchronized `v2.0.0` release ready for PR/merge to `development` and `main`.

- [ ] **Step 1: Update `README.md` and bump version to `2.0.0`**

1. Update `README.md` with concise sections for the **Discord Presence Control Center** (Aux Pane pill `sidecar://<plugin-dir>/daemon/`, live preview, privacy switcher, global-only webhook studio, sanitized logs), **Zero-Dependency Native Discord IPC (`discord-ipc-0..9`)**, and the one-time sidecar restart note when upgrading from `v1.6.0`.
2. Run: `node scripts/bump-version.mjs 2.0.0 --dry-run && npm run version:bump 2.0.0 && npm run build`

- [ ] **Step 2: Run full standard verification suite**

Run:
```bash
npx tsc --noEmit && npm run build && npm run version:check && npm test && npm run test:gates && npm ls --prod
```
Expected: All checks exit `0`, zero failures, `npm ls --prod` reports `(empty)`.

- [ ] **Step 3: Run live loopback smoke check**

Start sidecar temporarily with an isolated `AGY_IPC_PATH` / `PLUGIN_DATA` temp dir, `ANTIGRAVITY_SIDECAR_WEB_PORT=43127`, and `AGY_DISABLE_HOST_CONFIG_CHECK=1`, then verify:
- `GET http://127.0.0.1:43127/` returns `200` with CSP and CSRF meta tag.
- `GET http://127.0.0.1:43127/api/state` returns `200` with `webUiEnabled: true` and zero leaked `webhookUrl` or raw home path.
- `node bin/cli.js --status` (with same `AGY_IPC_PATH`) reports `RUNNING` and `webUiEnabled: true`.
- Stop the smoke-test process cleanly and remove the temp dir.
- **Post-install visual check:** Note for the user to open `[Discord Presence Control Center](sidecar://<plugin-dir>/daemon/)` in Antigravity's Aux Pane (~360px viewport, light & dark modes) to confirm proxied requests (`Host`/`Origin`/`Sec-Fetch-Site`/`X-Agy-Csrf-Token`) and layout rendering end-to-end.

- [ ] **Step 4: Commit final `v2.0.0` changes**

```bash
git add README.md package.json plugin.json bin/
git commit -m "chore: bump version to v2.0.0 and document Phase C Control Center"
```
