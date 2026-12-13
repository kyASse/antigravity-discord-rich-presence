# Design Document: Phase A — Security, Reliability & Observability Hardening (`v1.5.0`)

- **Date:** 2026-12-13
- **Branch:** `feat/phase-a-hardening` (from `main`)
- **Target Version:** `1.5.0`
- **Status:** Approved
- **Related Docs:**
  - [Obsidian Prism Learnings & Development Analysis](../../2026-12-13-obsidian-prism-learnings-and-development-analysis.md)
  - [Stage 5 Webhook Notifier Spec](./2026-12-10-stage5-webhook-notifier-design.md)
  - [Stage 4 Tech Stack & Dual Buttons Spec](./2026-12-10-stage4-techstack-dual-buttons-design.md)
  - [Stage 3 Privacy Profiles & Config Spec](./2026-11-27-stage3-privacy-profiles-config-design.md)

---

## 1. Intent & The Why

Following the completion of Stage 1–5 (`v1.4.0`), `antigravity-discord-rich-presence` delivers full Rich Presence states, multi-workspace isolation, subagent arbitration, 3-tier privacy profiles, contextual tech stack badges, dual buttons, and non-blocking `/goal` webhook alerts. However, a comparative engineering audit against `obsidian-prism` (`v1.0.9-beta.2`) exposed several under-the-hood reliability, security, observability, and maintainability gaps:

1. **Untrusted-Repo Git Exposure & Privacy Gaps:** `src/git.ts` invokes `git` without defensive `-c` flags (`core.fsmonitor=false`, `protocol.ext.allow=never`, `submodule.recurse=false`), and `src/sanitizer.ts` inspects only basenames rather than sensitive directory trees (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.azure`), modern AI/database/auth artifacts, modern API token formats (`sk-`, `AIza`, `xai-`, `github_pat_`), or user home directory paths.
2. **Process & Cold-Start Fragility:** `spawnDaemon()` in `src/dispatch.ts` omits `windowsHide: true` and child `error` listeners; `src/daemon.ts` lacks a PID lock against concurrent cold-start spawns and only traps `SIGINT`/`SIGTERM` (omitting `SIGHUP`/`SIGBREAK`).
3. **Zero Runtime Observability:** Errors in `src/daemon.ts`, `src/ipc.ts`, and `src/webhook.ts` are silently swallowed with `catch {}`, leaving users and maintainers blind during troubleshooting.
4. **Duplicated Config Parsing & Missing Global Hot-Reload:** Config schema definitions and parsers are split across `src/types.ts` and `src/config.ts`, while changes to `~/.gemini/antigravity-discord-rpc.json` require manually restarting the daemon.
5. **Unbounded Transient Failure Retries:** Repeatedly unreachable/misconfigured webhook URLs or hung Git probes on slow/corrupt workspaces retry on every turn or cache expiry without circuit breaking.

**Phase A (`v1.5.0`)** is strictly an **under-the-hood hardening release**. It adapts battle-tested defensive patterns from `obsidian-prism` into clean, modular TypeScript subsystems that preserve existing Discord Rich Presence visuals and Stage 5 webhook semantics while preparing reusable building blocks (`fs-atomic`, `pid-lock`, `logger`, `circuit-breaker`, `config-schema`) for Phase B (`sidecar.json`, CLI diagnostics, atomic installer, fitness gates) and Phase C.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Hardened Git Execution (`src/git.ts`):** Prepend `-c protocol.ext.allow=never -c submodule.recurse=false -c core.fsmonitor=false` to every `execFile("git", ...)` invocation, and distinguish process timeouts (`timedOut: true`) from normal non-git exit codes via `getGitInfoWithMeta()`.
- **Dispatcher Process Hygiene & Hook Fallback (`src/dispatch.ts`):** Add `windowsHide: true` and `child.on("error", () => {})` to `spawnDaemon()`, and fall back to `data.hookEventName` in `parseStdin()` when `data.event` is absent, while keeping `bin/dispatch.js` free of heavy daemon modules.
- **Full Shutdown Signal Coverage (`src/pid-lock.ts`, `src/daemon.ts`):** Trap `SIGINT`, `SIGTERM`, `SIGHUP`, and `SIGBREAK` idempotently so graceful `clearActivity()`, IPC shutdown, log flush, and lock release occur across Windows, macOS, and Linux.
- **Expanded Privacy & Secret Sanitization (`src/sanitizer.ts`):** Catch sensitive directories, system paths, host config files (`/.gemini/config/config.json`), AI/auth/DB artifacts, modern API token formats, Discord webhook URLs, sensitive URL query parameters, and `<USER_HOME>` paths without introducing false positives on normal plugin/workspace source paths.
- **Atomic File I/O & Safe Watch Path Normalization (`src/fs-atomic.ts`):** Provide symlink/hardlink-refusing exclusive atomic file writes (`openSync(..., "wx", 0o600)`, best-effort `fsyncSync`, Windows transient lock retries) and `resolveSafeWatchDir()` using `fs.realpathSync.native`.
- **Cold-Start Race Protection (`src/pid-lock.ts`, `src/daemon.ts`):** Implement `PidLockManager` storing `{ pid, token, startedAt }` at `0o600` inside `PLUGIN_DATA` (fallback `~/.gemini/antigravity-discord-rpc/daemon.pid`). Yield cleanly when another live daemon owns the lock and answers IPC, rather than killing a healthy daemon.
- **Rotating Redacted Logging (`src/logger.ts`, `src/daemon.ts`):** Add `DaemonLogger` (`512 KB` max + 1 `.1` backup, `0o600`, buffered async flush + sync flush on `[boot]`/`WARN`/`ERROR` + `process.once("exit")` flush, every line run through `sanitizeLogLine()`). Enabled by default in standalone `isDirectRun` (`logEnabled: true`, disableable via `AGY_DISCORD_LOG_ENABLED=false` or Global Config).
- **Per-Subsystem Circuit Breakers (`src/circuit-breaker.ts`, `src/state.ts`, `src/daemon.ts`):** Generic `CircuitBreaker` (`failThreshold = 3`, `30s`–`300s` exponential cooldown) protecting Webhook delivery (keyed per webhook URL SHA-256 hash) and Git metadata probing (keyed per workspace, tripping **only** on `timedOut`).
- **Declarative Config SSOT & Global Hot-Reload (`src/config-schema.ts`, `src/types.ts`, `src/config.ts`, `src/state.ts`, `src/daemon.ts`):** Consolidate config metadata, defaults, env/JSON parsing, and scopes into `CONFIG_SCHEMA` (100% backward-compatible re-exports from `src/types.ts` and `src/config.ts`), plus `GlobalConfigWatcher` (`fs.watch` + canonical SHA-256 `ConfigFingerprintTracker`) hot-reloading runtime global config keys without daemon restarts.

### Non-Goals
- Changing Discord Rich Presence card text, assets, buttons, or displaying `modelName`.
- Changing Stage 5 webhook trigger rules (no failure/cancellation/error webhooks).
- Hot-reconnecting the Discord RPC `Client` if `clientId` changes in global config (`clientId`, `watchdogTimeoutSeconds`, and `subagentTtlSeconds` remain startup-only).
- Adding `sidecars/daemon/sidecar.json`, read-only `isPluginEnabledInHostConfig`, bundled `skills/`, CLI `--status`/`--doctor`/`--test-webhook`, atomic installer, `bump-version.mjs`, or `tests/gates/` (deferred to Phase B).
- Building a Sidecar Web UI or MCP App panel, or migrating `@xhayper/discord-rpc` to native IPC (deferred to Phase C).
- CDP injection, shortcut patching, or accessing `app.asar` / `state.vscdb` / live `conversations/*.db`.

### Anti-Goals
- Introducing any new runtime npm dependencies (must remain solely `@xhayper/discord-rpc` in `package.json#dependencies`).
- Importing `fs-atomic`, `pid-lock`, `logger`, `circuit-breaker`, or `fs.watch` into `src/dispatch.ts` (must preserve the `< 50ms` cold-start hook budget).
- Introducing circular module dependencies in `src/`.
- Breaking any existing exported symbols, types, or function signatures in `src/types.ts`, `src/config.ts`, `src/sanitizer.ts`, `src/git.ts`, `src/webhook.ts`, `src/state.ts`, `src/daemon.ts`, or `src/dispatch.ts`.
- Writing unredacted secrets, webhook tokens, or raw user home paths into `daemon.log`.
- Mutating or polluting the user's real `~/.gemini/` directory during `npm test`.

---

## 3. Approaches Considered

### Approach 1 (Selected): Modular Hardening Subsystems
Extract each cross-cutting foundation into a small, single-purpose module in `src/`:
- `src/fs-atomic.ts`
- `src/pid-lock.ts`
- `src/logger.ts`
- `src/circuit-breaker.ts`
- `src/config-schema.ts`

Wire them cleanly into `src/types.ts`, `src/config.ts`, `src/sanitizer.ts`, `src/git.ts`, `src/webhook.ts`, `src/state.ts`, `src/dispatch.ts`, and `src/daemon.ts`.

- **Pros:** Keeps `src/daemon.ts` (581 lines) and `src/state.ts` (1,002 lines) focused and readable; isolates unit tests for atomic I/O, PID locking, rotation/redaction, and circuit breaking; keeps `bin/dispatch.js` minimal; and builds the exact primitives needed for Phase B (`sidecar.json`, CLI `--doctor`, atomic installer) without rework.
- **Trade-offs:** Adds 5 new source modules and 4 new test files in one release (`v1.5.0`).

### Approach 2 (Rejected): Minimal In-Place Patches in Existing Files
Embed atomic writes, logging, PID checks, and circuit state directly inside `src/daemon.ts` and `src/state.ts`, and poll `~/.gemini/antigravity-discord-rpc.json` every 5 seconds instead of using `fs.watch`.
- **Pros:** Smaller file count diff.
- **Cons:** Bloats `src/daemon.ts` and `src/state.ts`, introduces unnecessary periodic disk polling, complicates unit testing, and forces extraction rework when Phase B begins.

### Approach 3 (Rejected): Split Modular Subsystems Across Two Sub-Releases (`v1.5.0-a` & `v1.5.0-b`)
Adopt the same modular design as Approach 1 but ship security/process fixes first and logger/circuit-breaker/SSOT hot-reload in a follow-up patch.
- **Pros:** Smaller per-PR diff.
- **Cons:** `PidLockManager`, `DaemonLogger`, `GlobalConfigWatcher`, and `CircuitBreaker` share `fs-atomic.ts`, `sanitizer.ts`, and `config-schema.ts`; splitting them doubles the spec/plan/release cycle unnecessarily.

---

## 4. Constraints & Acyclic Module DAG

- **Target Runtime & Build:** TypeScript `ES2022` / `ESNext` ESM (`tsconfig.json`), Node.js `>= 20.0.0`, bundled to `bin/daemon.js` and `bin/dispatch.js` via `scripts/build.mjs` (`esbuild`).
- **Zero New Runtime Dependencies:** Use only Node.js built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:child_process`, `node:net`) alongside existing `@xhayper/discord-rpc`.
- **Strict Acyclic Layering (`L0` -> `L3`):**

| Layer | Modules | Allowed Imports |
| :--- | :--- | :--- |
| **`L0` (Pure Primitives & Contracts)** | `src/config-schema.ts`, `src/sanitizer.ts`, `src/fs-atomic.ts`, `src/circuit-breaker.ts` | Node built-ins only; zero cross-imports between L0 modules except `config-schema` / `sanitizer` independence |
| **`L1` (Domain Leaf Services)** | `src/types.ts`, `src/logger.ts`, `src/pid-lock.ts`, `src/git.ts`, `src/techstack.ts`, `src/webhook.ts`, `src/ipc.ts` | `L0` + `src/types.ts` (never `config.ts`, `state.ts`, `daemon.ts`, `dispatch.ts`) |
| **`L2` (Config & State Orchestration)** | `src/config.ts`, `src/state.ts` | `L0` + `L1` (`config.ts` imports `config-schema`, `types`, `fs-atomic`; `state.ts` imports `types`, `config`, `sanitizer`, `git`, `techstack`, `circuit-breaker`) |
| **`L3` (Entrypoints)** | `src/dispatch.ts`, `src/daemon.ts` | `dispatch.ts` imports **only** `ipc.ts` & `types.ts`; `daemon.ts` orchestrates `L0`–`L2` |

- **Bundle Parity:** Every source change must compile cleanly with `npx tsc --noEmit`, bundle cleanly via `npm run build`, and pass `npm test`.

---

## 5. Detailed Component Design

### 5.1 Atomic File I/O & Safe Watch Directory (`src/fs-atomic.ts`)

Provides symlink-safe, `0o600`-permission file writes and Windows-safe `fs.watch` directory resolution:

1. **Symlink & Hardlink Guards:**
   - `assertNotSymlinkSync(targetPath: string, label = "path"): fs.Stats | null`: Uses `fs.lstatSync(targetPath)`. Returns `null` on `ENOENT`, throws if `isSymbolicLink()`, and returns `fs.Stats` otherwise.
   - `assertNoSymlinkInChainSync(targetPath: string, { expectDir = false, stopRoot?: string } = {}): string`: Walks segments downward from a trusted `stopRoot` to `resolved` using `fs.lstatSync`:
     - **Trusted `stopRoot` resolution (macOS `/var` -> `/private/var` & `/tmp` -> `/private/tmp` compatibility):** If `stopRoot` is provided, walks from `path.resolve(stopRoot)`. Otherwise, if `resolved` is inside `os.tmpdir()` or `os.homedir()` (comparing both raw and `fs.realpathSync` forms on `darwin` so `/var/folders/...` maps cleanly to `/private/var/folders/...`), sets `stopRoot` to the realpath-resolved `tmpdir` or `homedir`; otherwise falls back to `path.parse(resolved).root`. This ensures OS-managed ancestor symlinks on macOS (`/var`, `/tmp`) never fail legitimate calls/tests while any symlink created inside `homedir`, `~/.gemini/`, `PLUGIN_DATA`, or a test's temp subdirectory is strictly rejected.
     - Throws if any checked segment from `stopRoot` down to `resolved` is a symbolic link.
     - For `resolved` itself (when it exists): if `expectDir`, requires `isDirectory()`; otherwise requires `isFile()` and `nlink <= 1` (rejecting hardlinks).
     - Stops walking when a non-existent segment returns `ENOENT` (allowing parent creation before atomic write).
2. **`writeFileAtomicSync(targetPath: string, content: string | Buffer, options?: { mode?: number }): void`:**
   - Defaults `mode` to `0o600`.
   - Verifies `assertNoSymlinkInChainSync(dir, { expectDir: true })` after `fs.mkdirSync(dir, { recursive: true })` and `assertNoSymlinkInChainSync(resolvedTarget)` before writing.
   - Creates an exclusive temp file in the same directory (`wx` flag, `mode`) named `.${basename}.${process.pid}.${randomHex}.tmp`.
   - Writes `content`, calls best-effort `fs.fsyncSync(fd)` and `fs.chmodSync(tmpPath, mode)`, then closes `fd`.
   - Renames `tmpPath` -> `resolvedTarget` with bounded retry (`[15, 30, 60]` ms synchronous `Atomics.wait` sleep) on Windows transient errors (`EBUSY`, `EPERM`, `EACCES`, `EEXIST`), re-checking `assertNotSymlinkSync(resolvedTarget)` before each rename attempt.
   - Always unlinks `tmpPath` in `catch` / cleanup on failure.
3. **`resolveSafeWatchDir(dirPath: string): string`:**
   - Resolves Windows 8.3 short path segments (e.g., `ADMINI~1` -> full directory name) via `fs.realpathSync.native(dirPath)` (falling back to `fs.realpathSync(dirPath)`, then `path.resolve(dirPath)`) before passing directories to `fs.watch()`, avoiding Node 24/libuv short-path assertion crashes.

---

### 5.2 Expanded Privacy & Secret Sanitization (`src/sanitizer.ts`)

Extends existing functions without altering their signatures and adds log-redaction helpers:

1. **`isSensitiveFilename(filePath: string): boolean`:**
   - Normalizes slashes to POSIX (`/`), trims, and lowercases a normalized path copy for path/segment matching while preserving existing checks.
   - **Sensitive Directory Segments:** Returns `true` if any path segment matches `.ssh`, `.aws`, `.gnupg`, `.kube`, or `.azure`.
   - **Sensitive System & Host Subpaths:** Returns `true` for:
     - `/etc/shadow`, `/etc/gshadow`, `/etc/master.passwd`, `/etc/sudoers`
     - `/windows/system32/config/sam`, `/windows/system32/config/system`, `/windows/system32/config/security`
     - `/.config/gcloud/`, `/.config/gh/`, `/library/keychains/`
     - Host Antigravity config/state files: `/.gemini/config/config.json`, `/.gemini/config/mcp_config.json`, `/.gemini/antigravity/state.vscdb`, or any path containing `/.gemini/antigravity/conversations/`. *(Note: intentionally does **not** blanket-block `/.gemini/config/plugins/` so developing plugins in that tree still reports normal source filenames unless the file itself is sensitive.)*
   - **Sensitive Basenames (exact lowercase):** `.npmrc`, `.pypirc`, `.netrc`, `.htpasswd`, `.pgpass`, `.git-credentials`, `.claude.json`, `kubeconfig`, `mcp_config.json`, `oauth_creds.json`, `google_accounts.json`, `secrets.json`, `credentials.json`, `auth.json`, `token.json`, `keys.txt`, `state.vscdb`, `transcript.jsonl`, `transcript_full.jsonl`, `cookies`, `cookies-journal`, `login data`, `login data-journal`, `local state`, `web data`, `antigravity-discord-rpc.json`.
   - **Sensitive Extensions:** `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`, `.kdbx`, `.ovpn`, `.vscdb`, `.sqlite`, `.sqlite3`, `.db`.
   - **Preserved Patterns:** `.env` / `.env.*`, `id_(rsa|ed25519|ecdsa|dsa)(_sk)?` (excluding `.pub`), `*secret*`, `*credential*`, `service[-_]?account*.json`.

2. **`sanitizeCommand(command: string, privacyMode = false): string` & `sanitizeSecretText(text: string): string`:**
   - Shared secret scrubbing logic used by both `sanitizeCommand(..., false)` and `sanitizeSecretText()`:
     - Inline URL credentials (`https://user:pass@host` / `https://token@host` -> `https://***@` or stripped credentials preserving `sanitizeCommand` existing contract).
       - *Compatibility note:* `sanitizeCommand()` currently strips `user:pass@` to `$1` (`https://example.com`) and tests assert that exact output; keep `sanitizeCommand()`'s existing URL-credential replacement (`$1`) intact while `sanitizeSecretText()` masks credentials/webhooks thoroughly!
     - Discord webhook URLs (`https://(ptb.|canary.)?discord(app)?.com/api(/v\d+)?/webhooks/\d+/[^\s"']+` -> `https://discord.com/api/webhooks/***/***`).
     - Sensitive URL query parameters (`([?&](?:token|auth|signature|key|secret)=)[^&\s#"']+` -> `$1***`).
     - Key/value pairs and CLI flags (`--token`, `--password`, `--secret`, `--api-key`, `token=...`, etc.).
     - `Bearer <token>` headers.
     - Token prefixes: `sk-[A-Za-z0-9_-]{6,}`, `AIza[A-Za-z0-9_-]{12,}`, `xai-[A-Za-z0-9_-]{8,}`, `github_pat_[A-Za-z0-9_]{12,}`, `gh[pousr]_[A-Za-z0-9_]{12,}`, `glpat-[A-Za-z0-9_-]{20,}`.

3. **`sanitizeHomeDirPaths(text: string, homeDir: string = os.homedir()): string`:**
   - Escapes regex metacharacters and replaces all variants of `homeDir` (original, forward-slash `/`, backslash `\`, and JSON-escaped `\\`, sorted longest-first, case-insensitive on `win32`) with `<USER_HOME>`, skipping replacements when `homeDir.length < 4`.

4. **`sanitizeLogLine(text: string, homeDir: string = os.homedir()): string`:**
   - Collapses `\r` and `\n` into single spaces (preventing multi-line log forging), applies `sanitizeSecretText()`, and applies `sanitizeHomeDirPaths()`.

---

### 5.3 Hardened Git Execution & Timeout Classification (`src/git.ts`)

1. **Defensive Git Flags:**
   - Define `HARDENED_GIT_FLAGS = ["-c", "protocol.ext.allow=never", "-c", "submodule.recurse=false", "-c", "core.fsmonitor=false"] as const`.
   - `execGit()` always invokes `execFile("git", [...HARDENED_GIT_FLAGS, ...args], { cwd, timeout: timeoutMs, windowsHide: true, encoding: "utf-8", maxBuffer: 1024 * 64 }, ...)`.
2. **Distinguishing Timeouts from Non-Git Errors:**
   - `execGit()` internally distinguishes `{ value?: string; timedOut: boolean }`, where `timedOut` is `true` only when `error && (error.killed === true || error.code === "ETIMEDOUT")`. Normal exit code `128` ("not a git repository") returns `{ value: undefined, timedOut: false }`.
   - Export `getGitInfoWithMeta(dirPath: string): Promise<{ info: GitInfo; timedOut: boolean }>` (running the 4 git subcommands in parallel; `timedOut` is `true` if any subcommand timed out).
   - Keep `getGitInfo(dirPath: string): Promise<GitInfo>` delegating to `getGitInfoWithMeta(dirPath)` and returning `result.info` for 100% backward compatibility.

---

### 5.4 Generic Circuit Breaker (`src/circuit-breaker.ts`)

Provides deterministic failure dampening with zero timers or external state:

```ts
export interface CircuitBreakerOptions {
    failThreshold?: number;     // default: 3
    baseCooldownMs?: number;    // default: 30_000
    maxCooldownMs?: number;     // default: 300_000
    now?: () => number;         // default: () => Date.now()
}
```

- **State & Transitions:**
  - `failCount = 0`, `cooldownUntil = 0`, `lastError?: string`, `lastFailureAt = 0`.
  - `canAttempt()`:
    - If `cooldownUntil === 0`: returns `true` (closed).
    - If `now() < cooldownUntil`: returns `false` (open / cooling down).
    - If `now() >= cooldownUntil`: returns `true` (half-open probe allowed).
  - `recordSuccess()`: resets `failCount = 0`, `cooldownUntil = 0`, `lastError = undefined`.
  - `recordFailure(reason?: string)`: increments `failCount`, updates `lastFailureAt` and sanitized `lastError`; if `failCount >= failThreshold`, sets `cooldownUntil = ts + Math.min(maxCooldownMs, baseCooldownMs * Math.pow(2, Math.min(4, failCount - failThreshold)))`.
  - `reset()`: clears all counters and cooldowns.
  - `getSnapshot()`: returns `{ open: boolean; failCount: number; cooldownUntil: number; remainingMs: number; lastError?: string }`.

- **Wiring:**
  - **Git Probe (`src/state.ts`):** Each `WorkspaceContext` owns `gitBreaker = new CircuitBreaker({ now: this.now })`. When `gitBreaker.canAttempt()` is `false`, `handleHook` skips `getGitInfoWithMeta()` and retains cached `gitInfo` until cooldown expires. Only `timedOut === true` calls `gitBreaker.recordFailure("git_timeout")`; non-git or successful reads call `gitBreaker.recordSuccess()`.
  - **Webhook Delivery (`src/daemon.ts`):** `RpcDaemon` maintains a bounded `Map<string, CircuitBreaker>` (max 16 entries, oldest evicted) keyed by `sha256(webhookUrl)` (never storing raw webhook URLs as keys in logs/snapshots). Before calling `sendTaskCompletedWebhookDetailed()`, checks `breaker.canAttempt()`; on `ok: true` calls `recordSuccess()`; on `ok: false` calls `recordFailure(result.reason)` and logs a sanitized warning.

---

### 5.5 Runtime Data Directory, `PidLockManager`, & Shutdown Signals (`src/pid-lock.ts`)

1. **`resolvePluginDataDir(options?: { env?: NodeJS.ProcessEnv; homedir?: string }): string`:**
   - Checks `options?.env?.PLUGIN_DATA` (defaulting to `process.env.PLUGIN_DATA`); if non-empty after `.trim()`, returns `path.resolve(trimmed)`.
   - Otherwise returns `path.join(options?.homedir ?? os.homedir(), ".gemini", "antigravity-discord-rpc")`.
   - `resolveDefaultPidFilePath(options?)`: `env.AGY_DISCORD_PID_FILE?.trim()` or `path.join(resolvePluginDataDir(options), "daemon.pid")`.

2. **`PidLockManager`:**
   - Constructor options: `{ pidFile: string; ownerToken?: string; processNamePattern?: RegExp }`. (`ownerToken` defaults to `crypto.randomBytes(16).toString("hex")`.)
   - Lock payload format written via `writeFileAtomicSync(..., { mode: 0o600 })`:
     ```json
     { "pid": 12345, "token": "a1b2...", "startedAt": 1797130800000 }
     ```
   - `isPidAlive(pid: number): boolean`: checks positive integer `pid` via `process.kill(pid, 0)`, returning `true` on success or `err.code === "EPERM"`.
   - `claimOwnership(options?: { probeIpc?: () => Promise<boolean>; recheckDelayMs?: number; forceOverwriteStale?: boolean }): Promise<{ acquired: boolean; existingPid?: number; reason: "acquired" | "already_running" | "unresponsive_pid" | "security_error" }>`
     - Inspects existing `pidFile` via `assertNoSymlinkInChainSync`: if a symlink or unsafe target is detected, refuses and returns `{ acquired: false, reason: "security_error" }` (fail-closed).
     - If an existing valid lock has `prevPid !== process.pid && isPidAlive(prevPid)` and `!options?.forceOverwriteStale`:
       - Calls `probeIpc()` if provided. If `true`, yields immediately with `{ acquired: false, existingPid: prevPid, reason: "already_running" }` (protects healthy running daemon during cold-start race).
       - If `probeIpc()` is `false`, waits `recheckDelayMs` (default `80ms`, bounded) once to allow an in-flight sibling spawn to bind its IPC server, then calls `probeIpc()` again; if `true`, returns `already_running`.
       - If `probeIpc()` is still `false` while `prevPid` is alive, returns `{ acquired: false, existingPid: prevPid, reason: "unresponsive_pid" }` (never blindly killing an unverified PID, e.g., an unrelated OS process that recycled the PID after a reboot).
     - If no lock exists, `prevPid` is dead (`!isPidAlive`), lock JSON is corrupt, or `forceOverwriteStale` is `true`, atomically writes our lockfile (`0o600`) and returns `{ acquired: true, reason: "acquired" }`.
   - `releaseOwnership(): void`:
     - Uses `fs.lstatSync`: returns immediately if missing, symlink, or non-file.
     - Reads JSON and unlinks `pidFile` **only** if `parsed.token === this.ownerToken` (prevents a shutting-down process from deleting a newer owner's lockfile).

3. **Full Shutdown Signal Registration:**
   - `export const DAEMON_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const;`
   - `registerDaemonShutdownSignals(onShutdown: () => Promise<void> | void, proc?: NodeJS.EventEmitter): () => void`
     - Registers an idempotent shutdown handler on all 4 signals (`try/catch` per signal in case a platform/emitter rejects a signal) and returns a `dispose()` cleanup function.

---

### 5.6 Rotating Redacted `DaemonLogger` (`src/logger.ts`)

1. **Configuration & File Location:**
   - `resolveDefaultLogFilePath(options?)`: `env.AGY_DISCORD_LOG_FILE?.trim()` or `path.join(resolvePluginDataDir(options), "daemon.log")`.
   - Options: `{ logFile?: string; silent?: boolean; maxBytes?: number; homeDir?: string }`.
   - `maxBytes` defaults to `512 * 1024` (`524_288` bytes).
   - **Activation rule:**
     - Programmatic `new RpcDaemon(...)` (e.g., tests) defaults to `silent: true` unless `options.logger` or `options.logFile` is explicitly passed.
     - Standalone `isDirectRun` passes `logFile: resolveDefaultLogFilePath()` and `silent: loaded.config.logEnabled === false`.
2. **Write, Rotation, & Flushing Semantics:**
   - Every message goes through `sanitizeLogLine(msg, homeDir)` and is formatted as `[ISO_TIMESTAMP] [LEVEL] sanitizedText\n`.
   - **Rotation (`_rotateLogFile`):** When `_logBytes > 0 && _logBytes + lineBytes > maxBytes`, flushes pending lines synchronously, verifies neither `logFile` nor `${logFile}.1` is a symlink (`lstatSync`), rotates `logFile` -> `${logFile}.1` (with Windows unlink+rename / copy fallback), writes empty `logFile` at `mode: 0o600`, and resets `_logBytes = 0`.
   - **Buffering:** Normal `INFO` lines buffer in memory and flush asynchronously via `fs.promises.appendFile(..., { mode: 0o600 })` after `120ms` (`timer.unref()`) or immediately when buffer reaches `4096` bytes.
   - **Immediate Sync Flush:** Lines with `level === "ERROR"`, `level === "WARN"`, containing `[boot]`, cold first line (`_lastLogAt === 0`), or `opts.sync === true` call `flush()` (`fs.appendFileSync` with `mode: 0o600`) immediately so crash/startup diagnostics are never lost.
   - **Exit Flush:** Registers `WeakRef(this)` on a single `process.once("exit")` hook (matching `obsidian-prism/src/daemon/logger.mjs`) so active loggers flush without retaining memory across tests.
   - **Resilience:** All `fs` calls inside `DaemonLogger` are wrapped in `try/catch`; logger failures never throw or terminate the daemon. Supports `setSilent(silent: boolean)` for live `logEnabled` hot-reload.

---

### 5.7 Declarative Config SSOT & Global Config Hot-Reload (`src/config-schema.ts`, `src/types.ts`, `src/config.ts`)

1. **Single Source of Truth (`src/config-schema.ts`):**
   - Defines `CONFIG_SCHEMA` declaratively for all 15 keys:
     - **Daemon/Global-only keys (`scope: "daemon"` or `"global"`):**
       - `clientId` (`string`, default `"1568484776703299726"`, env `AGY_DISCORD_CLIENT_ID`, `scope: "daemon"`)
       - `watchdogTimeoutSeconds` (`posInt`, default `1800`, env `AGY_DISCORD_WATCHDOG_TIMEOUT`, `scope: "daemon"`)
       - `subagentTtlSeconds` (`posInt`, default `600`, env `AGY_DISCORD_SUBAGENT_TTL`, `scope: "daemon"`)
       - `webhookUrl` (`string`, optional, env `AGY_DISCORD_WEBHOOK_URL`, `scope: "global"`)
       - `logEnabled` (`boolean`, default `true`, env `AGY_DISCORD_LOG_ENABLED`, `scope: "global"`)
     - **Workspace-overridable keys (`scope: "workspace"`):**
       - `privacyProfile` (`"stealth" | "balanced" | "showcase"`, default `"balanced"`, env `AGY_DISCORD_PRIVACY_PROFILE`)
       - `privacyMode` (`boolean`, default `false`, env `AGY_DISCORD_PRIVACY_MODE`, legacy alias mapped to `stealth`/`balanced`)
       - `idleTimeoutSeconds` (`posNumber` in JSON / `posInt` in env, default `300`, env `AGY_DISCORD_IDLE_TIMEOUT`)
       - `showRepoButton` (`boolean`, default `true`, env `AGY_DISCORD_SHOW_REPO_BUTTON`)
       - `techStackIcons` (`"auto" | boolean`, default `"auto"`, env `AGY_DISCORD_TECH_STACK_ICONS`)
       - `techStackIconSlot` (`"small" | "large"`, default `"small"`, env `AGY_DISCORD_TECH_STACK_ICON_SLOT`)
       - `showBranchUrl` (`boolean`, default `true`, env `AGY_DISCORD_SHOW_BRANCH_URL`)
       - `customButtonLabel` (`string`, optional, env `AGY_DISCORD_CUSTOM_BUTTON_LABEL`)
       - `customButtonUrl` (`string`, optional, env `AGY_DISCORD_CUSTOM_BUTTON_URL`)
       - `notifyMinSeconds` (`posInt`, default `180`, env `AGY_DISCORD_NOTIFY_MIN_SECONDS`)
   - Derives `DEFAULT_CONFIG`, `WORKSPACE_OVERRIDE_KEYS`, `GLOBAL_PLUGIN_OVERRIDE_KEYS`, `loadConfigFromEnv()`, `parseConfigOverridesFromEnv()`, and `parseConfigObject()` from this single declarative map—eliminating duplicated field lists and parsers across `src/types.ts` and `src/config.ts`.
   - `src/types.ts` continues exporting `DEFAULT_CONFIG`, `DEFAULT_SUBAGENT_TTL_MS`, `loadConfigFromEnv`, `loadWatchdogTimeoutMsFromEnv`, `loadSubagentTtlMsFromEnv`, `parsePrivacyProfile`, `parseTechStackIcons`, `parseTechStackIconSlot`, `resolveEffectivePrivacyProfile`, `encodeInitialPayload`, `decodeInitialPayload`, and all TypeScript interfaces/enums unchanged.
   - `logEnabled?: boolean` is added to `PluginConfig` (`DEFAULT_CONFIG.logEnabled = true`), and explicitly excluded from `WORKSPACE_OVERRIDE_KEYS` so a workspace repo cannot disable the user's global daemon logging.

2. **Canonical SHA-256 Fingerprinting & `GlobalConfigWatcher` (`src/config.ts`):**
   - `computeConfigFingerprint(objOrRaw: unknown): string`: Recursively sorts object keys canonically (`_canonicalizeValue`) and hashes the serialized JSON with `sha256` (returning `""` for invalid/empty input).
   - `ConfigFingerprintTracker`: Tracks `_lastKnownHash` and `_selfWrittenHash` cleanly (reusable in Phase B/C when UI/CLI writes config).
   - `GlobalConfigWatcher`:
     - Watches `resolveSafeWatchDir(path.dirname(globalConfigPath))` with `fs.watch(dir, { persistent: false }, ...)` (if the parent `~/.gemini` directory does not exist yet, degrades cleanly to a no-op without crashing).
     - Filters events where `filename` is absent or matches `path.basename(globalConfigPath)` (case-insensitive on `win32`).
     - Debounces bursts by `150ms` (`timer.unref()`).
     - On trigger, reads the raw file safely:
       - If file was deleted (`ENOENT`), treats effective global overrides as `{}` and emits `onChange({})` if the fingerprint changed from the previous state.
       - If file exists and is valid JSON object, parses via `toPluginOverrides(loadConfigFileStrict(...))`, hashes via `ConfigFingerprintTracker`, and invokes `onChange(overrides)` **only** if the canonical fingerprint changed.
       - If file is temporarily empty or malformed JSON (e.g., mid-write by an editor), logs a warning via optional `onWarning` callback and **keeps the previous valid config** rather than clobbering active preferences.
     - Exposes `start()` and `stop()` (closing `fs.FSWatcher` and clearing pending debounce timer).

---

### 5.8 Integration Wiring (`src/dispatch.ts`, `src/webhook.ts`, `src/state.ts`, `src/daemon.ts`)

1. **`src/dispatch.ts`:**
   - `parseStdin()`: Extract `const rawEvent = data.event ?? data.hookEventName;` so standard Antigravity stdin payloads that only populate `hookEventName` (without CLI `--event`) resolve accurately; CLI `--event` continues to take precedence.
   - `spawnDaemon()`: Add `windowsHide: true` to `child_process.spawn` options and attach `child.on("error", () => {})` before `child.unref()`.
   - Keep imports strictly limited to `node:*`, `./ipc.js`, and `./types.js` (zero heavy imports).

2. **`src/webhook.ts`:**
   - Add `WebhookDeliveryResult = { ok: boolean; statusCode?: number; reason?: string }` and `sendTaskCompletedWebhookDetailed(summary, options?)`.
   - Keep `sendTaskCompletedWebhook(summary, options?): Promise<boolean>` delegating to `sendTaskCompletedWebhookDetailed()` and returning `result.ok`.
   - `reason` uses safe fixed codes (`"invalid_url"`, `"fetch_unavailable"`, `"http_4xx"`, `"http_5xx"`, `"timeout"`, `"network_error"`)—never embedding the webhook URL, token, or raw `Error.message` from `fetch` if it could contain URLs.

3. **`src/state.ts`:**
   - Add `gitBreaker: CircuitBreaker` to `WorkspaceContext` and call `getGitInfoWithMeta(workspace.cwd)` when `gitBreaker.canAttempt()` allows; call `recordFailure("git_timeout")` on `timedOut`, `recordSuccess()` otherwise.
   - Add `updateGlobalConfig(newGlobalConfig: Partial<PluginConfig>): PresenceActivity | null`:
     - Updates `this.baseConfig` using `{ ...DEFAULT_CONFIG, ...newGlobalConfig, clientId: this.baseConfig.clientId }` (explicitly preserving startup `clientId` so Discord RPC client identity never drifts mid-session).
     - Updates `this.config = { ...this.baseConfig, ...this.envOverrides }` (note: `this.config` remains `readonly` reference or is updated via `Object.assign(this.config, ...)` / internal mutable field—preserve `public readonly config: PluginConfig` property contract by mutating its properties in-place or replacing via getter; mutating `Object.assign` on a dedicated object initialized in constructor keeps `readonly config` type-safe and reference-stable!).
     - Rebuilds and returns `this.buildActivity()` so `RpcDaemon` can immediately push updated privacy/button/icon settings to Discord.

4. **`src/daemon.ts`:**
   - Extend `DaemonOptions` with optional:
     - `pidFile?: string`
     - `logFile?: string`
     - `logger?: DaemonLogger`
     - `globalConfigPath?: string`
     - `enableGlobalConfigWatch?: boolean`
   - In `RpcDaemon`:
     - Initialize `this.logger` (defaults to `new DaemonLogger({ silent: true })` unless `options.logger` or `options.logFile` is provided).
     - Initialize `this.pidLock` when `options.pidFile` is set.
     - In `start()`:
       - **Startup Ordering (Bind IPC Before Git Warm-Up):** Bind `this.ipcServer.start()` immediately after `claimOwnership()` and *before* `handleHook({ event: "Init", ... })` / `applyHookToState(initialPayload)` / `connectDiscord()`. This ensures a cold-started daemon accepts IPC connections in `< 5ms` instead of blocking behind a `<= 2000ms` Git probe, keeping sibling cold-start `probeIpc` checks fast and deterministic.
       - **PID Lock Handling:** If `this.pidLock` is configured, call `claimOwnership({ probeIpc: () => probeSocketActive(this.ipcServer.path, 50) })`:
         - If `reason === "security_error"`: throw an error (fail-closed on symlink/unsafe lock path) without touching Discord activity.
         - If `reason === "already_running"`: forward `initialPayload` (if decoded from `AGY_INITIAL_PAYLOAD`) to the winning daemon via `sendIpcMessage(initialPayload, 200, this.ipcServer.path)` (zero-loss cold-start guarantee), log info, and return/signal `already_running` **without calling `clearActivity()`**, so the healthy running daemon is undisturbed.
         - If `reason === "unresponsive_pid"`: attempt `this.ipcServer.start()` as the final arbiter. If `ipcServer.start()` fails with `EADDRINUSE`, treat it as `already_running` (forward `initialPayload` if present and exit cleanly without `clearActivity()`). If `ipcServer.start()` succeeds, no daemon was actually listening (stale recycled OS PID after reboot), so log a warning and call `claimOwnership({ forceOverwriteStale: true })` to claim the lock atomically and continue startup.
       - Log `[boot] Starting RPC daemon`, Discord connection/reconnection events (with sanitized error message), config hot-reload events, Git/Webhook circuit breaker openings, and graceful shutdown.
       - If `options.enableGlobalConfigWatch` is true, start `GlobalConfigWatcher`. On change:
         - Recompute effective daemon log setting (`envOverrides.logEnabled ?? newGlobal.logEnabled ?? DEFAULT_CONFIG.logEnabled`) and update `this.logger.setSilent(!effectiveLogEnabled)`.
         - Call `const refreshed = this.stateMachine.updateGlobalConfig(newGlobal)`.
         - If `this.stateMachine.getCurrentStatus() === PresenceStatus.WAITING_REVIEW`, call `this.resetIdleTimer()` so an updated `idleTimeoutSeconds` applies immediately.
         - Call `this.schedulePresenceUpdate(refreshed)`.
     - In `onTurnCompleted`:
       - Check webhook `CircuitBreaker` for `sha256(summary.webhookUrl)`. If `!breaker.canAttempt()`, skip delivery and log debug/info.
       - Otherwise run `sendTaskCompletedWebhookDetailed(...)` and record `recordSuccess()` or `recordFailure(result.reason)` + `this.logger.warn(...)`.
     - In `stop()`:
       - Stop `GlobalConfigWatcher`, flush `this.logger`, and call `this.pidLock?.releaseOwnership()` cleanly.
   - In `isDirectRun`:
     - Pass `pidFile: resolveDefaultPidFilePath()`, `logFile: resolveDefaultLogFilePath()`, `enableGlobalConfigWatch: true`, and `globalConfigPath: getGlobalConfigPath()`.
     - Register `registerDaemonShutdownSignals(() => shutdown())` covering `SIGINT`, `SIGTERM`, `SIGHUP`, `SIGBREAK`.
     - If `claimOwnership` yields `already_running`, exit `0` cleanly without clearing Discord activity.

---

## 6. Testing & Verification Plan

### New Unit Test Suites
1. **`tests/fs-atomic.test.ts`:** Atomic file creation (`0o600` on POSIX), rejection of symlinked target/subdirectories (while allowing OS-managed ancestors like macOS `/var` -> `/private/var`), rejection of hardlinked targets (`nlink > 1`), temp-file cleanup on failure, and `resolveSafeWatchDir()` behavior.
2. **`tests/pid-lock.test.ts`:** Lock acquisition & JSON `{ pid, token, startedAt }` format, yielding `already_running` when live PID + active IPC probe returns `true`, returning `unresponsive_pid` when live PID + inactive IPC probe, `forceOverwriteStale` recovery, reclaiming stale lock when PID is dead or corrupt, returning `security_error` on symlinked lockfiles, and `releaseOwnership()` refusing to delete a lock owned by a different token.
3. **`tests/logger.test.ts`:** `0o600` file creation, secret & `<USER_HOME>` redaction + newline log-forging sanitization, size-based `.1` rotation, symlink safety on rotation, immediate sync flush on `[boot]`/`ERROR`, and async buffered flush + `flush()` completion.
4. **`tests/circuit-breaker.test.ts`:** Closed -> Open transition at `failThreshold`, exponential cooldown capping at `maxCooldownMs`, half-open single-probe recovery on `recordSuccess()`, and cooldown re-extension on `recordFailure()`.

### Updates to Existing Test Suites
- **`tests/git.test.ts`:** Verify hardened `-c` flags are passed (using a stub/wrapper or inspecting git execution behavior), verify `getGitInfoWithMeta()` returns `timedOut: false` on non-git directories and `timedOut: true` when timeout occurs.
- **`tests/sanitizer.test.ts`:** Cover `.ssh`, `.aws`, `.kube`, `.gemini/config/config.json`, `mcp_config.json`, `state.vscdb`, `.db`, `.kdbx`, non-sensitive plugin path preservation (`~/.gemini/config/plugins/my-plugin/src/index.ts`), `sk-`/`AIza`/`xai-`/`github_pat_`, query parameter masking, Discord webhook masking, `sanitizeHomeDirPaths()`, and `sanitizeLogLine()`.
- **`tests/types.test.ts` & `tests/config.test.ts`:** Verify `logEnabled` parsing (global/env only, ignored in workspace `.agents/discord-rpc.json`), SSOT parity, `computeConfigFingerprint` key-order invariance, and `GlobalConfigWatcher` behavior on update, malformed JSON preservation, creation, and deletion.
- **`tests/state.test.ts`:** Verify `updateGlobalConfig()` preserves startup `clientId`, preserves `envOverrides` & workspace overrides precedence, and refreshes activity; verify Git `CircuitBreaker` only trips on `timedOut` and recovers after cooldown.
- **`tests/webhook.test.ts`:** Verify `sendTaskCompletedWebhookDetailed()` status/reason classification and ensure webhook URLs/tokens never appear in `reason`.
- **`tests/ipc.test.ts`:** Verify `RpcDaemon` with isolated `pidFile`, `logFile`, concurrent cold-start race forwarding `AGY_INITIAL_PAYLOAD` to the winning daemon before yielding, `unresponsive_pid` recovery when IPC is unbound, webhook circuit breaker (stubbed failing HTTP server trips breaker after 3 failures), and `GlobalConfigWatcher` hot-reload end-to-end.
- **`tests/dispatch.test.ts`:** Verify `parseStdin()` `hookEventName` fallback and `spawnDaemon()` `windowsHide: true` behavior.

### Verification Commands (Run After Final Edit)
```bash
npx tsc --noEmit
npm run build
npm test
```

---

## 7. Design Calls Made & What's Left to the Builder

### Design Calls Settled
1. **Default-On Redacted Logging in Standalone Mode:** `DaemonLogger` is enabled by default (`logEnabled: true`) in `isDirectRun` writing to `PLUGIN_DATA/daemon.log` (or `~/.gemini/antigravity-discord-rpc/daemon.log`), while programmatic `new RpcDaemon()` instances in unit tests default to `silent: true` unless explicitly configured.
2. **`clientId` Startup-Only on Hot-Reload:** Changing `clientId` in `~/.gemini/antigravity-discord-rpc.json` does not tear down and recreate the Discord RPC client mid-session; runtime keys (`privacyProfile`, `idleTimeoutSeconds`, buttons, `techStackIcons`, `webhookUrl`, `notifyMinSeconds`, `logEnabled`) apply immediately.
3. **Cold-Start Race Yields & Forwards Initial Payload:** When two hooks race to spawn the daemon, `ipcServer.start()` binds *before* Git warm-up so IPC is ready in `< 5ms`; a losing daemon probes IPC, forwards its `AGY_INITIAL_PAYLOAD` via `sendIpcMessage` to preserve Stage 1's zero-loss cold-start guarantee, and exits `0` without clearing Discord activity.
4. **Recycled-PID Stale Lock Recovery vs Symlink Fail-Closed:** `PidLockManager` separates `security_error` (symlink/hardlink detected -> abort startup) from `unresponsive_pid` (live recycled PID with no active IPC server -> `ipcServer.start()` arbitrates and atomically reclaims the lock if unbound).
5. **Trusted `stopRoot` for `assertNoSymlinkInChainSync`:** Validates symlinks downward from a realpath-resolved `tmpdir` / `homedir` (or explicit `stopRoot`) so macOS `/var` -> `/private/var` and `/tmp` -> `/private/tmp` ancestors do not fail while user/test symlinks remain strictly blocked.
6. **Git Circuit Breaker Trips Only on Timeouts:** Normal non-git directories (exit code `128`) do not trip the Git circuit breaker; only `timedOut` (`killed`/`ETIMEDOUT`) increments failure count.
7. **Scoped `.gemini` Sensitivity Rule:** `/.gemini/config/config.json`, `mcp_config.json`, `oauth_creds.json`, `state.vscdb`, and `conversations/` are flagged sensitive, while normal source files inside `~/.gemini/config/plugins/<name>/` are not falsely redacted.

### Left to the Builder
- Exact internal helper names, regex organization, and map eviction mechanics inside `src/circuit-breaker.ts` / `src/daemon.ts` / `src/config-schema.ts`, provided all public exports, DAG boundaries, and behavior contracts above are honored.
- Choosing clean temporary directories (`os.tmpdir()`) in all new and updated tests so `~/.gemini/` is never touched during test runs.
