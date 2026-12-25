# AGENTS.md — Engineering Governance Contract

This repository implements the **Antigravity Discord Rich Presence** plugin (`antigravity-discord-presence`) for Antigravity App (Node.js `>= 20.0.0`, TypeScript `ES2022` / `ESNext` ESM, bundled with `esbuild`).

---

## 1. Module Layering DAG (`L0` -> `L3`)

All TypeScript sources under `src/` MUST form a strict acyclic dependency graph:

| Layer | Modules | Allowed Imports |
| :--- | :--- | :--- |
| **`L0`** *(Pure Primitives & Contracts)* | [`src/config-schema.ts`](src/config-schema.ts), [`src/sanitizer.ts`](src/sanitizer.ts), [`src/fs-atomic.ts`](src/fs-atomic.ts), [`src/circuit-breaker.ts`](src/circuit-breaker.ts) | `node:*` built-ins only at runtime; zero imports (runtime or type) from `L1`–`L3`; `import type` between `L0` modules permitted |
| **`L1`** *(Domain Leaf Services)* | [`src/types.ts`](src/types.ts), [`src/logger.ts`](src/logger.ts), [`src/pid-lock.ts`](src/pid-lock.ts), [`src/host-config.ts`](src/host-config.ts), [`src/git.ts`](src/git.ts), [`src/techstack.ts`](src/techstack.ts), [`src/webhook.ts`](src/webhook.ts), [`src/ipc.ts`](src/ipc.ts), [`src/discord-ipc.ts`](src/discord-ipc.ts), [`src/web-ui-html.ts`](src/web-ui-html.ts) | `node:*`, `L0`, and `src/types.ts` only (never `L2` or `L3`) |
| **`L2`** *(Config & State Orchestration)* | [`src/config.ts`](src/config.ts), [`src/state.ts`](src/state.ts), [`src/web-ui-server.ts`](src/web-ui-server.ts) | `node:*`, `L0`, and `L1` |
| **`L3`** *(Entrypoints)* | [`src/dispatch.ts`](src/dispatch.ts), [`src/daemon.ts`](src/daemon.ts), [`src/cli.ts`](src/cli.ts) | See entrypoint isolation rules below |

### Entrypoint & Bundle Isolation Rules

- [`src/dispatch.ts`](src/dispatch.ts) -> `bin/dispatch.js`:
  - May import **ONLY** `node:*`, `./ipc.js`, and `./types.js`.
  - Must NEVER import `config.ts`, `host-config.ts`, `webhook.ts`, `sanitizer.ts`, `logger.ts`, `pid-lock.ts`, `daemon.ts`, or `cli.ts`.
  - Cold-start IPC budget: `< 50ms`.
  - Bundle size ceiling: `<= 25,600` bytes (`25 KB`).
- [`src/cli.ts`](src/cli.ts) -> `bin/cli.js`:
  - May import `L0`–`L2` helpers (`config.ts`, `host-config.ts`, `ipc.ts`, `logger.ts`, `pid-lock.ts`, `sanitizer.ts`, `webhook.ts`, `fs-atomic.ts`, `types.ts`).
  - Must NEVER import `src/daemon.ts`, `src/dispatch.ts`, `src/discord-ipc.ts`, `src/web-ui-server.ts`, `src/web-ui-html.ts`, or `@xhayper/discord-rpc`.
  - Bundle size ceiling: `<= 122,880` bytes (`120 KB`).
- [`src/daemon.ts`](src/daemon.ts) -> `bin/daemon.js`:
  - May import `node:*` and `L0`–`L2` (uses [`src/discord-ipc.ts`](src/discord-ipc.ts) with zero runtime npm dependencies).
  - Bundle size ceiling: `<= 358,400` bytes (`350 KB`).
- **Runtime Dependencies:** [`package.json`](package.json) `dependencies` MUST be `{}` (zero runtime npm dependencies). Zero runtime npm dependencies may be added without an explicit ADR update.
- **Standalone Zero-Dep Node Tooling** *(not bundled by `esbuild`)*: [`sidecars/daemon/main.mjs`](sidecars/daemon/main.mjs), [`scripts/bump-version.mjs`](scripts/bump-version.mjs), [`tools/install-manifest.cjs`](tools/install-manifest.cjs), [`tools/install-plugin.cjs`](tools/install-plugin.cjs).

---

## 2. Security, Privacy & Reliability Redlines

1. **Zero Antivirus (AV) Redlines:** Never introduce `-WindowStyle Hidden`, `-EncodedCommand`, `Win32_Process`, `Get-CimInstance`, `Add-Type`, or `WScript.Shell` in `src/`, `tools/`, `scripts/`, or `sidecars/`. Always spawn background processes via Node `child_process` with `windowsHide: true`.
2. **Zero Host DB / ASAR Reads:** Never read or query host `app.asar`, `state.vscdb`, or `conversations/*.db`.
3. **Zero Host `config.json` Mutations:** `~/.gemini/config/config.json` is strictly read-only in [`src/host-config.ts`](src/host-config.ts). Never write, patch, or delete entries in `~/.gemini/config/config.json` from the daemon, CLI, skill, or installer.
4. **Hardened Git Execution:** All Git invocations in [`src/git.ts`](src/git.ts) must include `-c protocol.ext.allow=never`, `-c submodule.recurse=false`, and `-c core.fsmonitor=false`, with bounded timeouts and circuit breaking.
5. **Atomic File I/O & Installer Safety:** Persistent runtime files use `0o600` atomic writes with symlink/hardlink checks via [`src/fs-atomic.ts`](src/fs-atomic.ts). [`tools/install-manifest.cjs`](tools/install-manifest.cjs) must reject `..` path traversal and symlinks, verify SHA-256 digests, roll back on swap errors, and preserve `PROTECTED_USER_PATHS`.
6. **Zero Secret or Home-Path Leakage:** CLI commands (`--status`, `--doctor`, `--test-webhook`), logs, and webhooks must never echo raw `webhookUrl` tokens or unredacted `os.homedir()` paths. `webhookUrl` and `logEnabled` are global/env-only and must be ignored if placed in `<workspace>/.agents/discord-rpc.json`.
7. **Test Isolation:** `npm test` must never mutate the user's real `~/.gemini/` directory. [`tests/e2e.test.ts`](tests/e2e.test.ts) sets `AGY_DISABLE_HOST_CONFIG_CHECK: "1"` and never overwrites `bin/` in place.
8. **Line Endings & Encoding:** Zero UTF-8 BOM across repository text files. Strict LF (`\n`) is required on `bin/*.js`, `scripts/*.mjs`, `tools/*.cjs`, and `sidecars/**/*.mjs`, enforced via [`.gitattributes`](.gitattributes).
9. **Loopback Web UI Security:** [`src/web-ui-server.ts`](src/web-ui-server.ts) MUST bind strictly to `127.0.0.1` (zero `0.0.0.0` or `::` listen bindings), validate `Host`, `Origin`, `Sec-Fetch-Site`, and per-boot `X-Agy-Csrf-Token` via `crypto.timingSafeEqual`, enforce strict CSP (`default-src 'none'`) and a `16 KB` body cap, and redact secrets and `os.homedir()` paths in all API responses.

---

## 3. Version Synchronization Policy

- [`package.json`](package.json) `version` is the single source of truth (SSOT) and must stay in exact SemVer sync with [`plugin.json`](plugin.json) `version`.
- Validate sync before committing or releasing:
  ```bash
  npm run version:check
  ```
- Bump version across both manifests using [`scripts/bump-version.mjs`](scripts/bump-version.mjs):
  ```bash
  node scripts/bump-version.mjs <version> --dry-run
  npm run version:bump <version>
  ```
  *(Note: `npm` intercepts `--dry-run`, so pass `--dry-run` directly to `node scripts/bump-version.mjs`.)*
- If `CHANGELOG.md` exists, ensure a `## [<version>]` heading is present and avoid Markdown Setext heading glue (`---` or `===` immediately below a non-blank text line).

---

## 4. Standard Verification Commands

Run all checks after any source, manifest, tooling, or documentation change:

```bash
npx tsc --noEmit
npm run build
npm run version:check
npm test
npm run test:gates
```

- `npm run test:gates` executes the automated architecture, bundle-budget, security-redteam, and repo-hygiene fitness gates under `tests/gates/`.

---

## 5. Architecture Decision Records

- [ADR-001: Hybrid Dispatcher, Persistent Daemon & Native Sidecar IPC](docs/adr/ADR-001-hybrid-dispatcher-daemon-ipc.md)
- [ADR-002: Zero Host DB Access & Read-Only Host Config](docs/adr/ADR-002-zero-host-db-and-readonly-config.md)
- [ADR-003: Anti-AV & Security Hygiene](docs/adr/ADR-003-anti-av-and-security-hygiene.md)
- [ADR-004: `@xhayper/discord-rpc` Dependency & Roadmap](docs/adr/ADR-004-discord-rpc-dependency-and-roadmap.md)
- [ADR-005: Sidecar Web UI & Loopback Security](docs/adr/ADR-005-sidecar-web-ui-and-loopback-security.md)
