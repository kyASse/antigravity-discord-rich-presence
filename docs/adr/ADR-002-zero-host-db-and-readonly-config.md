# ADR-002: Zero Host DB Access & Read-Only Host Config

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

Desktop IDE plugins sometimes inspect internal host databases (`state.vscdb`, `conversations/*.db`) or bundle archives (`app.asar`) to infer session state. Doing so creates fragile coupling to undocumented internal schemas, risks SQLite lock contention, and touches private conversation history.

Conversely, when a user disables this plugin inside Antigravity's Customizations UI, Antigravity records the disabled state in `~/.gemini/config/config.json`. Without observing that toggle, a running daemon or sidecar would leave Discord Rich Presence stuck until timeout. However, mutating `~/.gemini/config/config.json` from a plugin or installer risks corrupting user settings or overriding explicit user controls.

## Decision

1. **Physical Isolation from Host Internals:** Never open, read, or parse host `app.asar`, `state.vscdb`, or `conversations/*.db`. Derive all agent activity strictly from Antigravity's official lifecycle hook payloads ([`hooks.json`](../../hooks.json)) and user-configured JSON/environment settings.
2. **Strictly Read-Only Host Toggle Detection ([`src/host-config.ts`](../../src/host-config.ts)):**
   - `isPluginEnabledInHostConfig()` reads `~/.gemini/config/config.json` strictly read-only (`fs.statSync` + `fs.readFileSync`) with a bounded `statSync`-validated cache, UTF-8 BOM stripping, `2 MB` size cap, and fail-open `true` on missing, non-regular, oversized, or malformed files.
   - `inferInstalledPluginDirName()` extracts the active `<dir>` segment following `plugins` in the runtime module path ahead of `DEFAULT_PLUGIN_DIR_NAMES` fallbacks (`antigravity-discord-presence`, `antigravity-discord-rich-presence`), supporting custom folders and Marketplace numeric IDs.
   - When host config sets `enabled: false`, [`src/daemon.ts`](../../src/daemon.ts) refuses startup (`PluginDisabledError`, `exit 0`) or stops cleanly during runtime polling (`clearActivity()`, `stop()`, `onHostDisabledExit()`).
3. **Zero Host Config Mutations:** Neither `src/`, [`tools/install-plugin.cjs`](../../tools/install-plugin.cjs), nor [`skills/discord-rpc/SKILL.md`](../../skills/discord-rpc/SKILL.md) ever writes to `~/.gemini/config/config.json`. Enable/disable instructions surface `customization://<dir>` links for the host UI.

## Consequences

- Zero exposure to host database schema changes, lock contention, or private host DB contents.
- Clean, immediate Discord presence teardown when the user disables the plugin in Antigravity.
- Marketplace directory naming differences are handled automatically without hardcoding a single folder name.
- Automated tests must isolate from the user's real `~/.gemini/config/config.json` (e.g. `AGY_DISABLE_HOST_CONFIG_CHECK: "1"` in [`tests/e2e.test.ts`](../../tests/e2e.test.ts)).
