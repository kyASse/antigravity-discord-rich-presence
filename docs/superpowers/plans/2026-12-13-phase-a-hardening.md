# Phase A — Security, Reliability & Observability Hardening (`v1.5.0`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden security, process lifecycle, observability, and global config hot-reload under the hood for `v1.5.0` using modular TypeScript subsystems without altering Discord Rich Presence card visuals or Stage 5 webhook trigger rules.

**Architecture:** Extract 5 small, single-purpose modules (`src/fs-atomic.ts`, `src/circuit-breaker.ts`, `src/pid-lock.ts`, `src/logger.ts`, `src/config-schema.ts`) following a strict acyclic `L0` → `L3` DAG. Wire them into `src/sanitizer.ts`, `src/git.ts`, `src/types.ts`, `src/config.ts`, `src/webhook.ts`, `src/state.ts`, `src/dispatch.ts`, and `src/daemon.ts` while keeping `src/dispatch.ts` free of heavy daemon modules (`< 50ms` cold-start budget).

**Tech Stack:** TypeScript 5.7 (`ES2022`/`ESNext` ESM), Node.js `>= 20` built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:child_process`, `node:net`, `node:test`, `node:assert/strict`), `tsx`, `esbuild`, `@xhayper/discord-rpc` (existing only).

**Spec:** [Phase A Hardening Design Spec](../specs/2026-12-13-phase-a-hardening-design.md)

## Global Constraints
- Target runtime: Node.js `>= 20.0.0`, TypeScript `ES2022`/`ESNext` ESM (`tsconfig.json`), bundled via `npm run build` (`scripts/build.mjs`) to `bin/daemon.js` and `bin/dispatch.js`.
- Zero new runtime npm dependencies (`package.json#dependencies` stays solely `@xhayper/discord-rpc`).
- Strict acyclic `L0` → `L3` DAG (`L0: config-schema, sanitizer, fs-atomic, circuit-breaker` → `L1: types, logger, pid-lock, git, techstack, webhook, ipc` → `L2: config, state` → `L3: dispatch, daemon`).
- `src/dispatch.ts` MUST import ONLY `node:*`, `./ipc.js`, and `./types.js` (never `fs-atomic`, `pid-lock`, `logger`, `circuit-breaker`, or `fs.watch`) to keep `< 50ms` cold-start hook budget.
- Zero visual/text changes to Discord Rich Presence cards and zero changes to Stage 5 webhook trigger rules (`WAITING_REVIEW` only).
- 100% backward-compatible exports in `src/types.ts`, `src/config.ts`, `src/sanitizer.ts`, `src/git.ts`, `src/webhook.ts`, `src/state.ts`, `src/daemon.ts`, `src/dispatch.ts`.
- Never log unredacted secrets, webhook tokens, or raw user home paths; never pollute real `~/.gemini/` during `npm test`.
- Final verification gate: `npx tsc --noEmit && npm run build && npm test`.

## Review Focus
1. **Non-atomic editor saves (empty/truncated/partial JSON) on `~/.gemini/antigravity-discord-rpc.json`:** `GlobalConfigWatcher` must log a warning and keep the previous valid global config instead of resetting user settings to defaults. *(Pinned in Task 6 — `tests/config.test.ts`)*
2. **Windows backslash/mixed-case sensitive paths & home-dir redaction without plugin false positives:** `isSensitiveFilename()` and `sanitizeHomeDirPaths()` must catch `C:\Users\Alice\.ssh\id_rsa`, `c:/users/alice/.gemini/config/config.json`, and JSON-escaped `C:\\Users\\Alice`, while NOT flagging `C:\Users\Alice\.gemini\config\plugins\my-plugin\src\index.ts`. *(Pinned in Task 2 — `tests/sanitizer.test.ts`)*
3. **Recycled OS PID after reboot in stale `daemon.pid`:** When `daemon.pid` holds a live PID belonging to an unrelated process (`isPidAlive === true`, `probeSocketActive === false`), `RpcDaemon.start()` must NOT fail with exit code 1 or kill that PID—it must let `ipcServer.start()` arbitrate and atomically reclaim `daemon.pid` when IPC binds cleanly. *(Pinned in Task 8 — `tests/ipc.test.ts`)*
4. **Multi-line log forging & webhook token leakage in error paths:** Errors containing `\r\n`, raw Discord webhook URLs, or `Bearer` tokens must be collapsed to single-line redacted entries in `daemon.log`, and `WebhookDeliveryResult.reason` must use fixed codes with zero URL/token content. *(Pinned in Task 5 — `tests/logger.test.ts` & Task 7 — `tests/webhook.test.ts`)*
5. **Startup `clientId` stability & precedence preservation on global config hot-reload:** Updating `~/.gemini/antigravity-discord-rpc.json` with a new `clientId` and `privacyProfile` must apply `privacyProfile` immediately, preserve startup `clientId`, and continue honoring higher-precedence `AGY_DISCORD_*` env overrides and `.agents/discord-rpc.json` workspace overrides. *(Pinned in Task 7 — `tests/state.test.ts`)*

## File Structure

### New Files
- `src/fs-atomic.ts` (`L0`): `resolvePluginDataDir`, `assertNotSymlinkSync`, `assertNoSymlinkInChainSync`, `writeFileAtomicSync`, `resolveSafeWatchDir`.
- `src/circuit-breaker.ts` (`L0`): `CircuitBreaker`, `CircuitBreakerOptions`, `CircuitBreakerSnapshot`.
- `src/config-schema.ts` (`L0`): Declarative `CONFIG_SCHEMA`, derived `DEFAULT_CONFIG`, override key lists, env/JSON parsers, `computeConfigFingerprint`, `ConfigFingerprintTracker`.
- `src/pid-lock.ts` (`L1`): `resolveDefaultPidFilePath`, `isPidAlive`, `PidLockClaimResult`, `PidLockManager`, `DAEMON_SHUTDOWN_SIGNALS`, `registerDaemonShutdownSignals`.
- `src/logger.ts` (`L1`): `DAEMON_LOG_MAX_BYTES`, `LogLevel`, `resolveDefaultLogFilePath`, `DaemonLogger`.
- `tests/fs-atomic.test.ts`, `tests/circuit-breaker.test.ts`, `tests/pid-lock.test.ts`, `tests/logger.test.ts`.

### Modified Files
- `src/sanitizer.ts` (`L0`) & `tests/sanitizer.test.ts`: Expanded path/secret rules + `sanitizeSecretText`, `sanitizeHomeDirPaths`, `sanitizeLogLine`.
- `src/git.ts` (`L1`) & `tests/git.test.ts`: `HARDENED_GIT_FLAGS`, `getGitInfoWithMeta()` with `timedOut` classification.
- `src/types.ts` (`L1`) & `tests/types.test.ts`: Re-export SSOT config primitives + add `PluginConfig.logEnabled`.
- `src/config.ts` (`L2`) & `tests/config.test.ts`: Delegate parsing to `config-schema.ts`, add `loadConfigFileStrict` and `GlobalConfigWatcher`.
- `src/webhook.ts` (`L1`) & `tests/webhook.test.ts`: Add `WebhookDeliveryResult` and `sendTaskCompletedWebhookDetailed()`.
- `src/state.ts` (`L2`) & `tests/state.test.ts`: Add per-workspace `gitBreaker` and `updateGlobalConfig()`.
- `src/dispatch.ts` (`L3`) & `tests/dispatch.test.ts`: Add `windowsHide: true`, child `error` listener, and `hookEventName` fallback.
- `src/daemon.ts` (`L3`) & `tests/ipc.test.ts`: Wire `PidLockManager`, `DaemonLogger`, webhook `CircuitBreaker` map, `GlobalConfigWatcher`, `DAEMON_SHUTDOWN_SIGNALS`, and IPC-first startup ordering.
- `README.md`, `package.json`, `plugin.json`: Document new config/env keys (`logEnabled`, `PLUGIN_DATA`, hot-reload) and bump version to `1.5.0`.

---

### Task 1: Atomic File I/O, Safe Watch Dir, & Plugin Data Dir (`src/fs-atomic.ts`)

**Files:**
- Create: `src/fs-atomic.ts`
- Test: `tests/fs-atomic.test.ts`

**Interfaces:**
- Consumes: Node built-ins (`node:fs`, `node:path`, `node:os`, `node:crypto`).
- Produces (`src/fs-atomic.ts`):
  - `resolvePluginDataDir(options?: { env?: NodeJS.ProcessEnv; homedir?: string }): string`
  - `assertNotSymlinkSync(targetPath: string, label?: string): fs.Stats | null`
  - `assertNoSymlinkInChainSync(targetPath: string, options?: { expectDir?: boolean; stopRoot?: string }): string`
  - `writeFileAtomicSync(targetPath: string, content: string | Buffer, options?: { mode?: number; stopRoot?: string }): void`
  - `resolveSafeWatchDir(dirPath: string): string`

- [ ] **Step 1: Write the failing tests in `tests/fs-atomic.test.ts`**

```ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    resolvePluginDataDir,
    assertNotSymlinkSync,
    assertNoSymlinkInChainSync,
    writeFileAtomicSync,
    resolveSafeWatchDir
} from "../src/fs-atomic.js";

describe("fs-atomic", () => {
    it("resolves PLUGIN_DATA when set and falls back to ~/.gemini/antigravity-discord-rpc", () => {
        assert.equal(
            resolvePluginDataDir({ env: { PLUGIN_DATA: "  /custom/plugin-data  " }, homedir: "/home/alice" }),
            path.resolve("/custom/plugin-data")
        );
        assert.equal(
            resolvePluginDataDir({ env: {}, homedir: "/home/alice" }),
            path.join("/home/alice", ".gemini", "antigravity-discord-rpc")
        );
    });

    it("writes files atomically with 0o600 mode and leaves no .tmp leftovers", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fs-atomic-"));
        try {
            const target = path.join(tmpRoot, "nested", "state.json");
            writeFileAtomicSync(target, '{"ok":true}\n', { mode: 0o600 });
            assert.equal(fs.readFileSync(target, "utf8"), '{"ok":true}\n');
            if (process.platform !== "win32") {
                assert.equal(fs.statSync(target).mode & 0o777, 0o600);
            }
            const leftover = fs.readdirSync(path.dirname(target)).filter((f) => f.endsWith(".tmp"));
            assert.deepEqual(leftover, []);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("rejects hardlinked targets (nlink > 1) and symlinked files or subdirectories", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fs-sec-"));
        try {
            const realFile = path.join(tmpRoot, "real.txt");
            const hardLink = path.join(tmpRoot, "hard.txt");
            fs.writeFileSync(realFile, "secret", "utf8");
            fs.linkSync(realFile, hardLink);
            assert.throws(() => writeFileAtomicSync(hardLink, "overwrite"), /hardlink|non-regular/i);

            const symFile = path.join(tmpRoot, "sym.txt");
            const symType = process.platform === "win32" ? "file" : undefined;
            try {
                fs.symlinkSync(realFile, symFile, symType);
            } catch (err: any) {
                if (process.platform === "win32" && err?.code === "EPERM") return;
                throw err;
            }
            assert.throws(() => assertNotSymlinkSync(symFile, "sym"), /symbolic link/i);
            assert.throws(() => assertNoSymlinkInChainSync(symFile), /symbolic link/i);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("normalizes watch directory paths via realpathSync.native without throwing on missing dirs", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fs-watch-"));
        try {
            const resolved = resolveSafeWatchDir(tmpRoot);
            assert.equal(resolved, fs.realpathSync.native(tmpRoot));
            const missing = path.join(tmpRoot, "does-not-exist");
            assert.equal(resolveSafeWatchDir(missing), path.resolve(missing));
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/fs-atomic.test.ts`
Expected: FAIL (`Cannot find module '../src/fs-atomic.js'`).

- [ ] **Step 3: Implement `src/fs-atomic.ts`**

Implement the 5 exported functions per Spec Section 5.1 & 5.5:
- `assertNoSymlinkInChainSync`: resolve `stopRoot` via `realpathSync` when `targetPath` falls inside `os.tmpdir()` or `os.homedir()` (supporting macOS `/var` → `/private/var` and `/tmp` → `/private/tmp`), walk segments downward checking `lstatSync(cur).isSymbolicLink()`, and validate `isFile()` + `nlink <= 1` (or `isDirectory()` when `expectDir: true`) on existing final target.
- `writeFileAtomicSync`: `mkdirSync(..., { recursive: true })`, verify chain, write exclusive `.${base}.${pid}.${randomHex}.tmp` via `openSync(..., "wx", mode)` + best-effort `fsyncSync`, rename with `[15, 30, 60]` ms `Atomics.wait` backoff on Windows `EBUSY`/`EPERM`/`EACCES`/`EEXIST`, and always unlink `.tmp` in `catch`.
- `resolveSafeWatchDir`: prefer `fs.realpathSync.native(dirPath)`, fallback `fs.realpathSync`, fallback `path.resolve`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/fs-atomic.test.ts`
Expected: PASS (4/4 tests passing).

- [ ] **Step 5: Commit**

```bash
git add src/fs-atomic.ts tests/fs-atomic.test.ts
git commit -m "feat: add atomic file I/O and symlink-safe path guards"
```

---

### Task 2: Expanded Privacy, Secret & Log Redaction (`src/sanitizer.ts`)

**Files:**
- Modify: `src/sanitizer.ts`
- Modify: `tests/sanitizer.test.ts`

**Interfaces:**
- Consumes: Node built-ins (`node:os`, `node:path`).
- Produces (`src/sanitizer.ts`):
  - Existing exports preserved (`sanitizeGitUrl`, `sanitizeCommand`, `isSensitiveFilename`, `mapToolToAction`, `truncateRpcText`, `validateRpcButtonUrl`)
  - New exports: `sanitizeSecretText(text: string): string`, `sanitizeHomeDirPaths(text: string, homeDir?: string): string`, `sanitizeLogLine(text: string, homeDir?: string): string`

- [ ] **Step 1: Write failing tests in `tests/sanitizer.test.ts`** *(pins Review Focus #2)*

Add tests asserting:
- `isSensitiveFilename()` returns `true` for:
  - `C:\Users\Alice\.ssh\id_rsa`, `/home/alice/.aws/credentials`, `~/.gnupg/secring.gpg`, `~/.kube/config`, `~/.azure/accessTokens.json`
  - `/etc/shadow`, `/etc/sudoers`, `C:\Windows\System32\config\SAM`, `/Users/alice/Library/Keychains/login.keychain-db`, `/home/alice/.config/gh/hosts.yml`
  - `c:/users/alice/.gemini/config/config.json`, `~/.gemini/config/mcp_config.json`, `~/.gemini/antigravity/state.vscdb`, `~/.gemini/antigravity/conversations/abc.db`
  - `oauth_creds.json`, `google_accounts.json`, `transcript.jsonl`, `vault.kdbx`, `vpn.ovpn`, `app.sqlite3`
- `isSensitiveFilename()` returns `false` (no false positive) for:
  - `C:\Users\Alice\.gemini\config\plugins\my-plugin\src\index.ts`
  - `/workspace/project/src/config.json` (project-local `config.json` outside `/.gemini/config/`)
- `sanitizeCommand("curl https://generativelanguage.googleapis.com?key=AIzaSyDummyToken123456 -H 'x-api-key: sk-proj-secret123456'", false)` masks `AIza...` and `sk-...`, and masks `github_pat_1234567890abcdef`, `xai-1234567890`, `?token=secret`, and Discord webhook URLs.
- `sanitizeSecretText("POST https://discord.com/api/webhooks/123456/abc-TOKEN_xyz failed")` masks the webhook token (`https://discord.com/api/webhooks/***/***`).
- `sanitizeHomeDirPaths()` replaces Windows (`C:\Users\Alice`), forward-slash (`C:/Users/Alice`), and JSON-escaped (`C:\\Users\\Alice`) home paths case-insensitively on `win32` with `<USER_HOME>`, and skips replacement if `homeDir.length < 4`.
- `sanitizeLogLine("line1\r\nAuthorization: Bearer mysecret99 in C:\\Users\\Alice\\file", "C:\\Users\\Alice")` collapses `\r\n` to spaces and masks both `Bearer` and `<USER_HOME>`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/sanitizer.test.ts`
Expected: FAIL on missing exports (`sanitizeSecretText`, `sanitizeHomeDirPaths`, `sanitizeLogLine`) and new path/token cases.

- [ ] **Step 3: Update `src/sanitizer.ts`**

Implement the exact rules from Spec Section 5.2:
- Expand `isSensitiveFilename()` for sensitive directory segments (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.azure`), system/host subpaths, basenames, and extensions while keeping `/.gemini/config/plugins/` unflagged for normal source files and project `config.json` unflagged.
- Keep `sanitizeCommand()` backward-compatible on inline URL credentials (`$1`) while adding Discord webhook masking, query param secret masking (`token|auth|signature|key|secret`), and modern token patterns (`sk-`, `AIza`, `xai-`, `github_pat_`, `gh[pousr]_`).
- Export `sanitizeSecretText()`, `sanitizeHomeDirPaths()`, and `sanitizeLogLine()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/sanitizer.test.ts`
Expected: PASS (all existing + new sanitizer tests passing).

- [ ] **Step 5: Commit**

```bash
git add src/sanitizer.ts tests/sanitizer.test.ts
git commit -m "feat: expand sensitive path rules and log secret redaction"
```

---

### Task 3: Generic Circuit Breaker & Hardened Git Probe (`src/circuit-breaker.ts`, `src/git.ts`)

**Files:**
- Create: `src/circuit-breaker.ts`
- Test: `tests/circuit-breaker.test.ts`
- Modify: `src/git.ts`
- Modify: `tests/git.test.ts`

**Interfaces:**
- Consumes: `src/sanitizer.ts` (`sanitizeGitUrl`, `validateRpcButtonUrl`).
- Produces:
  - `src/circuit-breaker.ts`: `CircuitBreakerOptions`, `CircuitBreakerSnapshot`, `CircuitBreaker` (`canAttempt()`, `recordSuccess()`, `recordFailure(reason?: string)`, `reset()`, `getSnapshot()`).
  - `src/git.ts`: `HARDENED_GIT_FLAGS`, `GitInfoResult` (`{ info: GitInfo; timedOut: boolean }`), `isGitTimeoutError(error: unknown): boolean`, `getGitInfoWithMeta(dirPath: string, options?: { timeoutMs?: number; execGitFn?: (args: string[], cwd: string, timeoutMs: number) => Promise<{ value?: string; timedOut: boolean }> }): Promise<GitInfoResult>`, and unchanged `getGitInfo(dirPath: string): Promise<GitInfo>`.

- [ ] **Step 1: Write failing tests in `tests/circuit-breaker.test.ts` and `tests/git.test.ts`**

In `tests/circuit-breaker.test.ts`:
- Assert breaker stays closed for 2 failures (`canAttempt() === true`), opens on 3rd failure (`canAttempt() === false`, `remainingMs === 30_000`), doubles cooldown on subsequent half-open failure (`60_000`, capped at `300_000`), and resets `failCount = 0` on `recordSuccess()`.
In `tests/git.test.ts`:
- Assert `HARDENED_GIT_FLAGS` equals `["-c", "protocol.ext.allow=never", "-c", "submodule.recurse=false", "-c", "core.fsmonitor=false"]`.
- Assert `isGitTimeoutError({ killed: true }) === true`, `isGitTimeoutError({ code: "ETIMEDOUT" }) === true`, and `isGitTimeoutError({ code: 128 }) === false`.
- Assert `getGitInfoWithMeta(nonGitTmpDir)` returns `{ info: {}, timedOut: false }`.
- Assert `getGitInfoWithMeta(repoDir, { execGitFn })` forwards `HARDENED_GIT_FLAGS` (when using real `execGit`, verified via a temp repo with a malicious `core.fsmonitor` hook that is never executed) and returns `timedOut: true` when `execGitFn` reports `{ timedOut: true }`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx tsx --test tests/circuit-breaker.test.ts tests/git.test.ts`
Expected: FAIL (`Cannot find module '../src/circuit-breaker.js'` and missing `HARDENED_GIT_FLAGS` / `getGitInfoWithMeta`).

- [ ] **Step 3: Implement `src/circuit-breaker.ts` and update `src/git.ts`**

- Implement `CircuitBreaker` per Spec Section 5.4 (`failThreshold = 3`, `baseCooldownMs = 30_000`, `maxCooldownMs = 300_000`, `now = Date.now`).
- In `src/git.ts`: export `HARDENED_GIT_FLAGS`, `isGitTimeoutError(error)` (`Boolean(error && (error.killed === true || error.code === "ETIMEDOUT"))`), prepend `HARDENED_GIT_FLAGS` in `execGit()`, export `getGitInfoWithMeta(dirPath, options?)`, and delegate `getGitInfo(dirPath)` to `getGitInfoWithMeta(dirPath)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx tsx --test tests/circuit-breaker.test.ts tests/git.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/circuit-breaker.ts tests/circuit-breaker.test.ts src/git.ts tests/git.test.ts
git commit -m "feat: add CircuitBreaker and harden git execution flags"
```

---

### Task 4: `PidLockManager` & Full Shutdown Signals (`src/pid-lock.ts`)

**Files:**
- Create: `src/pid-lock.ts`
- Test: `tests/pid-lock.test.ts`

**Interfaces:**
- Consumes: `src/fs-atomic.ts` (`resolvePluginDataDir`, `assertNoSymlinkInChainSync`, `writeFileAtomicSync`).
- Produces (`src/pid-lock.ts`):
  - `resolveDefaultPidFilePath(options?: { env?: NodeJS.ProcessEnv; homedir?: string }): string`
  - `isPidAlive(pid: number): boolean`
  - `PidLockClaimResult` (`{ acquired: boolean; existingPid?: number; reason: "acquired" | "already_running" | "unresponsive_pid" | "security_error" }`)
  - `PidLockManager` (`pidFile`, `ownerToken`, `claimOwnership(options?)`, `releaseOwnership()`)
  - `DAEMON_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const`
  - `registerDaemonShutdownSignals(onShutdown: () => Promise<void> | void, proc?: NodeJS.EventEmitter): () => void`

- [ ] **Step 1: Write the failing tests in `tests/pid-lock.test.ts`**

Test cases:
- `claimOwnership()` writes `{ pid: process.pid, token, startedAt }` at `0o600` (POSIX) and returns `{ acquired: true, reason: "acquired" }`.
- When lock holds a live PID (`pid !== process.pid`, spawned short-lived sleep child) and `probeIpc()` returns `true`, returns `{ acquired: false, existingPid, reason: "already_running" }` without overwriting the lockfile.
- When `probeIpc()` returns `false` first then `true` on recheck after `recheckDelayMs`, yields `already_running`.
- When live PID exists and `probeIpc()` stays `false`, returns `{ acquired: false, existingPid, reason: "unresponsive_pid" }` without killing that PID; calling `claimOwnership({ forceOverwriteStale: true })` reclaims it atomically.
- Reclaims dead-PID (`pid: 99999999`) or malformed-JSON lockfiles automatically.
- Returns `{ acquired: false, reason: "security_error" }` when `pidFile` is a symlink.
- `releaseOwnership()` removes `pidFile` only when `token === ownerToken`, leaving a newer owner's lockfile untouched.
- `registerDaemonShutdownSignals()` invokes `onShutdown` at most once across repeated signals (`SIGINT`, `SIGHUP`) and removes listeners on `dispose()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/pid-lock.test.ts`
Expected: FAIL (`Cannot find module '../src/pid-lock.js'`).

- [ ] **Step 3: Implement `src/pid-lock.ts`**

Implement `resolveDefaultPidFilePath`, `isPidAlive`, `PidLockManager`, `DAEMON_SHUTDOWN_SIGNALS`, and `registerDaemonShutdownSignals` per Spec Section 5.5.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/pid-lock.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/pid-lock.ts tests/pid-lock.test.ts
git commit -m "feat: add atomic PidLockManager and full shutdown signal handler"
```

---

### Task 5: Rotating Redacted `DaemonLogger` (`src/logger.ts`)

**Files:**
- Create: `src/logger.ts`
- Test: `tests/logger.test.ts`

**Interfaces:**
- Consumes: `src/fs-atomic.ts` (`resolvePluginDataDir`, `assertNoSymlinkInChainSync`), `src/sanitizer.ts` (`sanitizeLogLine`).
- Produces (`src/logger.ts`):
  - `DAEMON_LOG_MAX_BYTES = 524_288` (`512 * 1024`)
  - `LogLevel = "INFO" | "WARN" | "ERROR"`
  - `resolveDefaultLogFilePath(options?: { env?: NodeJS.ProcessEnv; homedir?: string }): string`
  - `DaemonLogger` (`new DaemonLogger(options?)`, `info(msg, opts?)`, `warn(msg, opts?)`, `error(msg, opts?)`, `log(level, msg, opts?)`, `setSilent(silent: boolean)`, `isSilent(): boolean`, `flush()`, `flushAsync()`)

- [ ] **Step 1: Write the failing tests in `tests/logger.test.ts`** *(pins Review Focus #4)*

Test cases:
- Formats lines as `[ISO] [LEVEL] ...`, strips `\r\n` log-forging newlines, redacts Discord webhook URLs / `Bearer` tokens / `sk-` keys, and masks `homeDir` as `<USER_HOME>`.
- Creates log file with `0o600` mode (POSIX) and writes immediately on `[boot]`, `WARN`, `ERROR`, or `{ sync: true }`.
- Buffers `INFO` lines and persists them on `flushAsync()`.
- Rotates `daemon.log` → `daemon.log.1` when size would exceed `maxBytes`, keeping `.1` at `0o600` and refusing rotation if `logFile` or `logFile.1` is a symlink.
- `setSilent(true)` stops subsequent writes cleanly; unwritable paths never throw.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/logger.test.ts`
Expected: FAIL (`Cannot find module '../src/logger.js'`).

- [ ] **Step 3: Implement `src/logger.ts`**

Implement `DaemonLogger` per Spec Section 5.6 (symlink checks via `assertNoSymlinkInChainSync`, buffered async flush `120ms`/`4096 B` with `timer.unref()`, immediate sync flush for `[boot]`/`WARN`/`ERROR`, `WeakRef` `process.once("exit")` flush, all `fs` operations wrapped in `try/catch`).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/logger.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/logger.ts tests/logger.test.ts
git commit -m "feat: add rotating redacted DaemonLogger"
```

---

### Task 6: Declarative Config Schema SSOT & `GlobalConfigWatcher` (`src/config-schema.ts`, `src/types.ts`, `src/config.ts`)

**Files:**
- Create: `src/config-schema.ts`
- Modify: `src/types.ts`
- Modify: `src/config.ts`
- Modify: `tests/types.test.ts`
- Modify: `tests/config.test.ts`

**Interfaces:**
- Consumes: `src/fs-atomic.ts` (`resolveSafeWatchDir`).
- Produces:
  - `src/config-schema.ts`: `CONFIG_SCHEMA`, `DEFAULT_CONFIG`, `DEFAULT_SUBAGENT_TTL_MS`, `DEFAULT_WATCHDOG_TIMEOUT_MS`, `WORKSPACE_OVERRIDE_KEYS`, `GLOBAL_PLUGIN_OVERRIDE_KEYS`, `parseConfigObject`, `parseConfigOverridesFromEnv`, `loadConfigFromEnv`, `loadWatchdogTimeoutMsFromEnv`, `loadSubagentTtlMsFromEnv`, `computeConfigFingerprint(objOrRaw: unknown): string`, `ConfigFingerprintTracker`.
  - `src/types.ts`: Adds `logEnabled?: boolean` to `PluginConfig` (`DEFAULT_CONFIG.logEnabled = true`), re-exports all schema-derived helpers/constants cleanly with 100% backward compatibility.
  - `src/config.ts`: Preserves all existing exports, adds `loadConfigFileStrict(filePath: string): { ok: boolean; missing?: boolean; overrides: ConfigOverrides }` and `GlobalConfigWatcher` (`start()`, `stop()`).

- [ ] **Step 1: Write failing tests in `tests/types.test.ts` and `tests/config.test.ts`** *(pins Review Focus #1)*

In `tests/types.test.ts`:
- Update existing `DEFAULT_CONFIG` / `loadConfigFromEnv` expectations to include `logEnabled: true`, and test `AGY_DISCORD_LOG_ENABLED="false"` / `"0"` / invalid value fallback.
In `tests/config.test.ts`:
- Test `toWorkspaceOverrides()` strips `logEnabled` while `toPluginOverrides()` / `loadDaemonConfig()` honors `logEnabled` from Global Config and `AGY_DISCORD_LOG_ENABLED`.
- Test `computeConfigFingerprint()` produces identical SHA-256 hashes regardless of key ordering (`{ a: 1, b: { x: 2, y: 3 } }` vs `{ b: { y: 3, x: 2 }, a: 1 }`).
- Test `GlobalConfigWatcher`:
  - Emits `onChange` when global config file is created or updated with changed effective values.
  - Suppresses duplicate `onChange` when file is re-saved with identical canonical JSON or reordered keys.
  - **Review Focus #1:** When file is overwritten with malformed/truncated JSON (`"{bad`), invokes `onWarning` and does **not** invoke `onChange` (preserving previous valid config); when subsequently saved with valid changed JSON, resumes emitting `onChange`.
  - Emits `onChange({})` when the file is deleted.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx tsx --test tests/types.test.ts tests/config.test.ts`
Expected: FAIL on missing `logEnabled`, `computeConfigFingerprint`, and `GlobalConfigWatcher`.

- [ ] **Step 3: Implement `src/config-schema.ts`, update `src/types.ts` and `src/config.ts`**

- Build `src/config-schema.ts` with all 15 config keys (`scope: "workspace" | "global" | "daemon"`), `privacyMode` ↔ `privacyProfile` normalization, `computeConfigFingerprint`, and `ConfigFingerprintTracker`.
- Keep `src/types.ts` as `L1` re-exporting schema-derived functions/defaults alongside `HookPayload`, `PresenceStatus`, `PresenceActivity`, `CompletedTurnSummary`, `encodeInitialPayload`, `decodeInitialPayload`, `parsePrivacyProfile`, `parseTechStackIcons`, `parseTechStackIconSlot`, `resolveEffectivePrivacyProfile`.
- Refactor `src/config.ts` to delegate JSON/env parsing to `src/config-schema.ts`, export `loadConfigFileStrict()`, and implement `GlobalConfigWatcher` (`fs.watch` on `resolveSafeWatchDir(path.dirname(globalConfigPath))`, `persistent: false`, `150ms` unreffed debounce, safe missing-dir fallback).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx tsx --test tests/types.test.ts tests/config.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/config-schema.ts src/types.ts src/config.ts tests/types.test.ts tests/config.test.ts
git commit -m "feat: unify config schema SSOT and add GlobalConfigWatcher hot-reload"
```

---

### Task 7: Detailed Webhook Result, State Machine Hot-Reload/Git Breaker, & Dispatcher Hygiene (`src/webhook.ts`, `src/state.ts`, `src/dispatch.ts`)

**Files:**
- Modify: `src/webhook.ts`
- Modify: `src/state.ts`
- Modify: `src/dispatch.ts`
- Modify: `tests/webhook.test.ts`
- Modify: `tests/state.test.ts`
- Modify: `tests/dispatch.test.ts`

**Interfaces:**
- Consumes: `src/circuit-breaker.ts` (`CircuitBreaker`), `src/git.ts` (`getGitInfoWithMeta`), `src/config.ts`.
- Produces:
  - `src/webhook.ts`: `WebhookDeliveryReason`, `WebhookDeliveryResult` (`{ ok: boolean; statusCode?: number; reason?: WebhookDeliveryReason }`), `sendTaskCompletedWebhookDetailed(summary, options?): Promise<WebhookDeliveryResult>`, and delegating `sendTaskCompletedWebhook()`.
  - `src/state.ts`: `PresenceStateMachine.updateGlobalConfig(newGlobalConfig: Partial<PluginConfig>): PresenceActivity | null`, per-workspace `gitBreaker`, and optional `onGitCircuitOpen?: (workspaceKey: string) => void` in `PresenceStateMachineOptions`.
  - `src/dispatch.ts`: `parseStdin()` `hookEventName` fallback + `spawnDaemon(env?, initialPayload?, spawnFn?)` with `windowsHide: true` & `child.on("error", () => {})`.

- [ ] **Step 1: Write failing tests in `tests/webhook.test.ts`, `tests/state.test.ts`, and `tests/dispatch.test.ts`** *(pins Review Focus #4 & #5)*

- `tests/webhook.test.ts`: Test `sendTaskCompletedWebhookDetailed()` returns `{ ok: false, reason: "invalid_url" }`, `{ ok: false, statusCode: 404, reason: "http_4xx" }`, `{ ok: false, statusCode: 503, reason: "http_5xx" }`, `{ ok: false, reason: "timeout" }`, `{ ok: false, reason: "network_error" }`, and `{ ok: true, statusCode: 204 }`, ensuring webhook URL/token never appears in serialized result.
- `tests/state.test.ts`:
  - **Review Focus #5:** Test `updateGlobalConfig({ clientId: "999999999999999999", privacyProfile: "stealth", idleTimeoutSeconds: 60 })` updates `privacyProfile` and `idleTimeoutSeconds` immediately on `getCurrentActivity()` / `getActiveIdleTimeoutSeconds()`, preserves startup `clientId`, and continues honoring `envOverrides` and workspace `.agents/discord-rpc.json` overrides.
  - Test Git probe `CircuitBreaker` skips `getGitInfoWithMeta` during cooldown after 3 `timedOut: true` responses (via injectable `gitProbe` option on `PresenceStateMachineOptions`) and invokes `onGitCircuitOpen`, does NOT trip on normal non-git `{ info: {}, timedOut: false }`, and recovers after cooldown.
- `tests/dispatch.test.ts`: Test `parseStdin(JSON.stringify({ hookEventName: "PostToolUse", conversationId: "c1" }))` resolves `event: "PostToolUse"`, test `spawnDaemon({}, undefined, stubSpawn)` passes `windowsHide: true` and registers an `"error"` listener on the returned child, and assert `src/dispatch.ts` never imports `fs-atomic`, `pid-lock`, `logger`, `circuit-breaker`, or `config-schema`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx tsx --test tests/webhook.test.ts tests/state.test.ts tests/dispatch.test.ts`
Expected: FAIL on missing `sendTaskCompletedWebhookDetailed`, `updateGlobalConfig`, and `hookEventName` fallback.

- [ ] **Step 3: Implement updates in `src/webhook.ts`, `src/state.ts`, and `src/dispatch.ts`**

- `src/webhook.ts`: implement `sendTaskCompletedWebhookDetailed()` with fixed `WebhookDeliveryReason` codes and delegate `sendTaskCompletedWebhook()`.
- `src/state.ts`: add optional `gitProbe?: typeof getGitInfoWithMeta` and `onGitCircuitOpen?: (workspaceKey: string) => void` in `PresenceStateMachineOptions` (defaulting `gitProbe` to `getGitInfoWithMeta`), per-workspace `gitBreaker: new CircuitBreaker({ now: this.now })`, and `updateGlobalConfig(newGlobalConfig)` updating `this.baseConfig` (keeping startup `this.baseConfig.clientId`) and updating `this.config` in-place via `Object.assign(this.config, ...)` so `readonly config` reference stays valid.
- `src/dispatch.ts`: add `hookEventName` fallback in `parseStdin()`, `windowsHide: true` + `child.on("error", () => {})` in `spawnDaemon(env?, initialPayload?, spawnFn = child_process.spawn)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx tsx --test tests/webhook.test.ts tests/state.test.ts tests/dispatch.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/webhook.ts src/state.ts src/dispatch.ts tests/webhook.test.ts tests/state.test.ts tests/dispatch.test.ts
git commit -m "feat: add detailed webhook results, state hot-reload, git breaker, and dispatcher hygiene"
```

---

### Task 8: Daemon Wiring, Version Bump (`1.5.0`), Docs, & Full Verification (`src/daemon.ts`, `tests/ipc.test.ts`, `README.md`, `package.json`, `plugin.json`)

**Files:**
- Modify: `src/daemon.ts`
- Modify: `tests/ipc.test.ts`
- Modify: `README.md`
- Modify: `package.json`
- Modify: `plugin.json`

**Interfaces:**
- Consumes: `src/pid-lock.ts`, `src/logger.ts`, `src/circuit-breaker.ts`, `src/config.ts` (`GlobalConfigWatcher`), `src/webhook.ts` (`sendTaskCompletedWebhookDetailed`), `src/state.ts` (`updateGlobalConfig`), `src/ipc.ts` (`probeSocketActive`, `sendIpcMessage`).
- Produces (`src/daemon.ts`):
  - `DaemonAlreadyRunningError`
  - Extended `DaemonOptions` (`pidFile?`, `logFile?`, `logger?`, `globalConfigPath?`, `enableGlobalConfigWatch?`)
  - IPC-first startup ordering + `already_running` `AGY_INITIAL_PAYLOAD` forwarding + `unresponsive_pid` IPC arbitration & `forceOverwriteStale` recovery
  - Bounded per-webhook-hash `CircuitBreaker` map (max 16 entries) + `GlobalConfigWatcher` hot-reload wiring + `DAEMON_SHUTDOWN_SIGNALS` in `isDirectRun`.

- [ ] **Step 1: Write failing integration tests in `tests/ipc.test.ts`** *(pins Review Focus #3)*

Add tests (using isolated `os.tmpdir()` paths for `ipcPath`, `pidFile`, `logFile`, and `globalConfigPath`):
- **Concurrent Cold-Start Race Yield & Payload Forwarding:** Start `daemon1` on isolated `ipcPath` + `pidFile`; start `daemon2` with identical `pidFile` + `ipcPath` and `AGY_INITIAL_PAYLOAD` containing a `PreToolUse` event (`read_file`); assert `daemon2.start()` throws/resolves as `DaemonAlreadyRunningError` without clearing `daemon1`'s activity, AND `daemon1` receives and processes the forwarded `PreToolUse` event!
- **Review Focus #3 (`unresponsive_pid` Recovery):** Pre-write `pidFile` with a live unrelated child process PID (not listening on `ipcPath`); start `daemon` with that `pidFile` and isolated `ipcPath`; assert `daemon.start()` succeeds by binding `ipcPath` and atomically reclaiming `pidFile` with `process.pid` (while the unrelated child PID remains alive).
- **Symlink `pidFile` Fail-Closed:** Pre-create symlink at `pidFile` (skip only if Windows returns `EPERM` on `symlinkSync`); assert `daemon.start()` rejects.
- **Webhook Circuit Breaker:** Stub `webhookFetch` returning HTTP 500; trigger 4 long turns (`duration >= notifyMinSeconds`); assert `webhookFetch` is called 3 times and skipped on the 4th turn while breaker is open, and `logFile` contains sanitized warning without leaking webhook token.
- **Global Config Hot-Reload:** Start `daemon` with `enableGlobalConfigWatch: true` and `globalConfigPath`; update `globalConfigPath` on disk to `privacyProfile: "stealth"`; trigger/await reload and assert `stateMachine.getCurrentActivity()?.details === "Working in Antigravity"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/ipc.test.ts`
Expected: FAIL on missing `DaemonOptions` fields and `DaemonAlreadyRunningError`.

- [ ] **Step 3: Wire `src/daemon.ts` and update `README.md`, `package.json`, `plugin.json`**

- Update `src/daemon.ts` per Spec Section 5.8 (`start()` ordering: `claimOwnership` → `ipcServer.start()` → `unresponsive_pid` arbitration + `forceOverwriteStale` → `Init`/`initialPayload` → `connectDiscord()` → `GlobalConfigWatcher`; pass `onGitCircuitOpen` to `PresenceStateMachine` to log sanitized Git cooldown warnings; `onTurnCompleted` per-webhook-hash `CircuitBreaker` map bounded at 16; `stop()` stops watcher, flushes logger, releases `pidLock`; `isDirectRun` passes `pidFile`, `logFile`, `enableGlobalConfigWatch: true`, registers `DAEMON_SHUTDOWN_SIGNALS`, exits `0` silently on `DaemonAlreadyRunningError`).
- Document `logEnabled`, `AGY_DISCORD_LOG_ENABLED`, `AGY_DISCORD_LOG_FILE`, `AGY_DISCORD_PID_FILE`, `PLUGIN_DATA`, and global config hot-reload in `README.md`.
- Bump `version` to `"1.5.0"` in `package.json` and `plugin.json`.

- [ ] **Step 4: Run full verification suite**

Run:
```bash
npx tsc --noEmit
npm run build
npm test
```
Expected:
- `npx tsc --noEmit` exits `0` with zero errors.
- `npm run build` outputs `Successfully built bin/daemon.js and bin/dispatch.js`.
- Verify `bin/dispatch.js` does not contain `DaemonLogger`, `PidLockManager`, or `GlobalConfigWatcher`.
- `npm test` passes 100% of unit, integration, and e2e tests (including when Antigravity IDE is active).

- [ ] **Step 5: Commit**

```bash
git add src/daemon.ts tests/ipc.test.ts README.md package.json plugin.json bin/daemon.js bin/dispatch.js
git commit -m "feat: wire Phase A hardening into RpcDaemon and bump to v1.5.0"
```
