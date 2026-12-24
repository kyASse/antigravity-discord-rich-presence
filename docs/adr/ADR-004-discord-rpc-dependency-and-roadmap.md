# ADR-004: `@xhayper/discord-rpc` Dependency & Roadmap

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

The plugin uses `@xhayper/discord-rpc` (`^1.2.0`) as its sole runtime dependency in [`package.json`](../../package.json), bundled into `bin/daemon.js` via [`scripts/build.mjs`](../../scripts/build.mjs). Replacing `@xhayper/discord-rpc` with a custom zero-dependency `node:net` Discord IPC client could substantially reduce `bin/daemon.js` size and eliminate all runtime npm dependencies, but introduces cross-platform Discord socket framing, handshake, and reconnection edge cases.

## Decision

1. **Retain `@xhayper/discord-rpc` Through `v1.6.x`:** Keep `@xhayper/discord-rpc` as the sole entry in `package.json#dependencies` for `v1.6.0` and the `v1.6.x` line to preserve battle-tested Discord IPC transport stability while delivering native sidecar support, CLI diagnostics, atomic installation, and governance gates.
2. **Strict Bundle Isolation:** Enforce that `@xhayper/discord-rpc` is bundled **only** into `bin/daemon.js` (`<= 1.75 MB`) and never imported (directly or transitively) by [`src/dispatch.ts`](../../src/dispatch.ts) (`bin/dispatch.js <= 25 KB`) or [`src/cli.ts`](../../src/cli.ts) (`bin/cli.js <= 120 KB`).
3. **Defer Native `node:net` IPC Evaluation to `v2.0.0`:** Evaluate a custom zero-dependency `node:net` Discord IPC client alongside Phase C (`v2.0.0`) initiatives (such as optional Sidecar Web UI / MCP App integration).

## Consequences

- Zero Discord RPC transport regressions in `v1.6.0` while keeping the dependency footprint at exactly one runtime package.
- Hook dispatchers and CLI diagnostics pay zero bundle size or startup cost for `@xhayper/discord-rpc`.
- A clear, documented migration gate exists before undertaking a custom Discord IPC protocol implementation in `v2.0.0`.

## v2.0.0 Addendum (Implemented)

In `v2.0.0`, `@xhayper/discord-rpc` was removed from [`package.json`](../../package.json) (`"dependencies": {}`) and replaced by the zero-dependency native IPC client in [`src/discord-ipc.ts`](../../src/discord-ipc.ts) (`NativeDiscordIpcClient`, `L1`):

- **Zero Runtime Dependencies:** `bin/daemon.js` bundles zero third-party npm packages and drops its size ceiling from `1.75 MB` to `358,400` bytes (`350 KB`), with `0` occurrences of `@xhayper/discord-rpc`.
- **Multi-Pipe Scanning:** Probes `discord-ipc-0` through `discord-ipc-9` across Windows named pipes and POSIX/Snap/Flatpak domain sockets, exposing the sanitized trailing pipe name (`connectedPipe`) in daemon status snapshots.
- **Keepalive & Frame Safety:** Implements Discord IPC framing (`HANDSHAKE`, `FRAME`, `CLOSE`, `PING`, `PONG`) with a `15s` `PING`/`PONG` heartbeat (`30s` pong timeout) and a `1 MiB` (`1,048,576`-byte) frame-length guard.
