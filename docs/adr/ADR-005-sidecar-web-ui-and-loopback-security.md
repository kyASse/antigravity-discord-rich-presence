# ADR-005: Sidecar Web UI & Loopback Security

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

In `v1.6.0`, the plugin ran exclusively headless (`has_web_ui: false`), requiring users to inspect daemon state via CLI flags (`--status`, `--doctor`, `--test-webhook`) or manually edit `~/.gemini/antigravity-discord-rpc.json` and `<workspace>/.agents/discord-rpc.json`. In `v2.0.0`, Antigravity's native sidecar host allocates a loopback port via `ANTIGRAVITY_SIDECAR_WEB_PORT` and embeds the sidecar's Web UI inside an auxiliary pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`). Exposing an HTTP control center on a local TCP port introduces browser-originated threats (DNS rebinding, cross-site request forgery, cross-site `fetch`, payload exhaustion, and secret leakage) and creates upgrade transition edge cases when a pre-`v2.0.0` daemon or headless hook daemon already holds the PID lock.

## Decision

1. **Unified Sidecar Web UI Architecture:**
   - [`sidecars/daemon/sidecar.json`](../../sidecars/daemon/sidecar.json) declares `"has_web_ui": true` and configures `ui_config.views[0]` with `"entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE"`, `"path": "/"`, and `"title": "Discord Presence"`.
   - [`src/daemon.ts`](../../src/daemon.ts) parses `ANTIGRAVITY_SIDECAR_WEB_PORT` strictly as a decimal integer in `1..65535` (ephemeral port `0` only applies when `DaemonOptions.webUiPort: 0` is explicitly passed, not when `ANTIGRAVITY_SIDECAR_WEB_PORT` is unset in `runStandaloneDaemon()`) and hosts [`WebUiServer`](../../src/web-ui-server.ts) (`L2`), serving a self-contained HTML/CSS/JS control center rendered by [`src/web-ui-html.ts`](../../src/web-ui-html.ts) (`L1`) with zero external runtime dependencies.
   - All client-side asset and API requests use relative, proxy-safe paths (`assets/<key>.png`, `api/state`, `api/logs`, `api/config`, `api/actions/reconnect`, `api/actions/clear`, `api/actions/test-webhook`) so requests work seamlessly through Antigravity's sidecar webview proxy as well as direct loopback access.

2. **Strict Loopback & Browser-Threat Hardening:**
   - **Loopback Binding Only:** `WebUiServer` calls `.listen(..., "127.0.0.1")` exclusively and never binds `0.0.0.0` or `::`.
   - **Request Header & CSRF Validation:** Every request validates `Host` (`127.0.0.1` or `localhost` with optional port, mitigating DNS rebinding), validates `Origin` (rejecting non-loopback `http://`/`https://` origins while allowing non-HTTP webview origins), rejects `Sec-Fetch-Site: cross-site`, and validates a per-boot 32-byte random `X-Agy-Csrf-Token` header on all `POST` requests using `crypto.timingSafeEqual`.
   - **CSP, Body Cap & Asset Safety:** HTML responses enforce `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'` alongside `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. Request bodies are capped at `16 KB` (`16,384` bytes, returning `413 payload_too_large`), and `/assets/<name>.png` rejects path traversal, encoded separators, and symlinks.

3. **Secret Redaction & Workspace-Key Write Restriction:**
   - `/api/state` and `/api/config` responses strip `webhookUrl` (exposing only `webhookConfigured` boolean status) and redact `os.homedir()` paths and secret tokens in `ipcPath`, `connectedPipe`, and `/api/logs` output.
   - `saveConfigFromUi` in [`src/daemon.ts`](../../src/daemon.ts) rejects unknown schema keys, blocks global-only keys (`webhookUrl`, `logEnabled`, etc.) in `workspace` scope via `WORKSPACE_OVERRIDE_KEY_SET`, and restricts `workspace` writes to active tracked `workspaceKey`s held in memory rather than accepting arbitrary filesystem paths from HTTP clients.

4. **Cold-Reset Sidecar Takeover & `v1.6.0` Upgrade Behavior:**
   - When a Web UI-enabled sidecar starts while a headless hook daemon (`sidecarMode === false`) or legacy sidecar (`sidecarMode === true && !webUiEnabled`) owns the PID lock, it issues `{ __command: "yield_to_sidecar" }` over local IPC ([`src/ipc.ts`](../../src/ipc.ts)) so the incumbent releases the lock and IPC socket cleanly for a cold-reset takeover.
   - **One-Time Restart Note (`v1.6.0` -> `v2.0.0`):** Because a running `v1.6.0` sidecar predates `yield_to_sidecar` and returns `unsupported_command`, [`src/daemon.ts`](../../src/daemon.ts) logs a clear warning advising a one-time Antigravity or sidecar restart after upgrading from `v1.6.0`.

## Consequences

- Users gain an embedded, zero-dependency Aux Pane Control Center for live status, config editing, log tailing, and diagnostics without leaving Antigravity.
- Loopback HTTP exposure is protected against DNS rebinding, CSRF, cross-site requests, symlink traversal, oversized payloads, and secret exfiltration.
- Automated fitness gates ([`tests/gates/`](../../tests/gates)) verify `127.0.0.1`-only binding, security header/CSRF checks, `L0`–`L3` isolation, and the `350 KB` daemon bundle ceiling.
