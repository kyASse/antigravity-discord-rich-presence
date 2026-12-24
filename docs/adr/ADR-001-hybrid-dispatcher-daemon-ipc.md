# ADR-001: Hybrid Dispatcher, Persistent Daemon & Native Sidecar IPC

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

Antigravity lifecycle hooks ([`hooks.json`](../../hooks.json)) execute synchronously on every agent turn and tool call (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`). Connecting to Discord's local RPC pipe, executing hardened Git metadata queries, scanning workspace tech stacks, watching global/workspace configuration files, and sending Discord webhooks cannot occur synchronously inside hook invocations without stalling agent execution.

At the same time, Antigravity supports native plugin sidecars via [`sidecars/daemon/sidecar.json`](../../sidecars/daemon/sidecar.json), while standalone and workspace-scoped installs still rely on hook-driven auto-spawn. Diagnostics (`--status`, `--doctor`, `--test-webhook`) also need read-only visibility into the live daemon without bloating the hook dispatcher or duplicating Discord RPC dependencies.

## Decision

1. **Three Isolated Entrypoints:**
   - **Hook Dispatcher ([`src/dispatch.ts`](../../src/dispatch.ts) -> `bin/dispatch.js`):** Imports only `node:*`, [`src/ipc.ts`](../../src/ipc.ts), and [`src/types.ts`](../../src/types.ts). Delivers hook payloads over local IPC with a `50ms` timeout (`<= 25 KB` bundle ceiling), auto-spawning `bin/daemon.js` detached (`windowsHide: true`) only when offline and `AGY_AUTO_SPAWN !== "false"`.
   - **Background Daemon ([`src/daemon.ts`](../../src/daemon.ts) -> `bin/daemon.js`):** Maintains the persistent `@xhayper/discord-rpc` connection, single-instance PID lock ([`src/pid-lock.ts`](../../src/pid-lock.ts)), IPC server (handling hook events and `__query: "status"`), state machine ([`src/state.ts`](../../src/state.ts)), config hot-reload, idle/watchdog timers, and webhook notifications.
   - **Diagnostics CLI ([`src/cli.ts`](../../src/cli.ts) -> `bin/cli.js`):** Isolated entrypoint (`<= 120 KB` bundle ceiling) barred from importing `daemon.ts`, `dispatch.ts`, or `@xhayper/discord-rpc`. Queries daemon status via `sendIpcRequest({ __query: "status" })`.
2. **Native Sidecar & Hook Coexistence:**
   - [`sidecars/daemon/sidecar.json`](../../sidecars/daemon/sidecar.json) configures `"restart_policy": "on_failure"` and launches [`sidecars/daemon/main.mjs`](../../sidecars/daemon/main.mjs), which calls `runStandaloneDaemon({ sidecarMode: true })`.
   - Under `sidecarMode: true`, the idle watchdog clears stale Discord activity (`clearActivity()`) instead of stopping the daemon and exiting, preventing host restart loops.
   - `PidLockManager` + `IpcServer` arbitrate between sidecar-first and hook-first startup orders; duplicate instances yield cleanly with `exit 0` (`DaemonAlreadyRunningError` / `PluginDisabledError`), avoiding `on_failure` restarts.

## Consequences

- Hook executions remain fast (`< 50ms`) and never block Antigravity turns.
- Native sidecar lifecycle and hook-based fallback coexist seamlessly across global and workspace-scoped installs.
- `bin/cli.js` remains lightweight and avoids bundling `@xhayper/discord-rpc`.
- Three separate `esbuild` bundles must be kept in sync via `npm run build` and verified by `tests/gates/` bundle-budget checks.
