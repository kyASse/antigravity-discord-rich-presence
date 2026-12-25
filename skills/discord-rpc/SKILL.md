---
name: discord-rpc
description: >-
  Diagnose Antigravity Discord Rich Presence status, configure privacy profiles
  (stealth, balanced, showcase), test Discord webhooks safely without secret
  exposure, and manage plugin activation or removal via customization links.
---

# Antigravity Discord Rich Presence Skill

Use this skill when the user wants to inspect, troubleshoot, configure, enable,
disable, or uninstall the **Antigravity Discord Rich Presence** plugin.

---

## 1. CLI Diagnostics & Webhook Testing

Run the bundled CLI entrypoint (`bin/cli.js` inside the installed plugin
directory) with `--json` when structured parsing is helpful, or plain text for
human summaries:

- **Live Daemon Status:**
  ```bash
  node "<plugin-dir>/bin/cli.js" --status
  ```
- **Read-Only Safety & Environment Diagnostics (6 checks):**
  ```bash
  node "<plugin-dir>/bin/cli.js" --doctor --cwd "<workspace-dir>"
  ```
- **Test Discord Webhook Notification:**
  ```bash
  node "<plugin-dir>/bin/cli.js" --test-webhook
  ```

### Strict Zero-Secret-Echo Rule

- **NEVER** print, echo, quote, log, or read back raw `webhookUrl` values,
  Discord webhook tokens, or raw user home directory paths in your response or
  shell output.
- The CLI automatically redacts secrets (`https://discord.com/api/webhooks/***/***`
  in free-form text and `"configured (redacted)"` / `"configured (invalid format, redacted)"` /
  `"not configured"` in `--doctor`) and home paths (`<USER_HOME>`). Do not bypass
  it by inspecting or printing raw config secret values in chat.

---

## 2. Privacy Profiles & Configuration Rules

Settings follow this precedence (highest to lowest):

1. Environment variables (`AGY_DISCORD_*`)
2. Workspace config: `<workspace>/.agents/discord-rpc.json`
3. Global user config: `~/.gemini/antigravity-discord-rpc.json`
4. Built-in defaults (`balanced`)

### Available Privacy Profiles (`privacyProfile`)

| Profile | Workspace & Branch | Action Details | Repo Buttons & Party |
| :--- | :--- | :--- | :--- |
| `stealth` | Hidden | `"Working in Antigravity"` + timer only | Hidden |
| `balanced` *(default)* | Shown | Non-sensitive filenames & base command | Shown |
| `showcase` | Shown | Non-sensitive filenames & full sanitized summary | Shown |

Sensitive paths (`.env*`, `*.pem`, `*secret*`, `*credentials*`, `id_rsa`,
`.ssh/`, `.aws/`) are redacted across all profiles.

### Global-Only Keys Warning

- `webhookUrl` (`AGY_DISCORD_WEBHOOK_URL`), `logEnabled`
  (`AGY_DISCORD_LOG_ENABLED`), `clientId`, `watchdogTimeoutSeconds`, and
  `subagentTtlSeconds` are **global-only / env-only**.
- **NEVER** write `webhookUrl` into `<workspace>/.agents/discord-rpc.json` —
  workspace configs are ignored for `webhookUrl` and `logEnabled` by design so
  repositories cannot steal or override webhook secrets. Put `webhookUrl` only
  in `~/.gemini/antigravity-discord-rpc.json` or `AGY_DISCORD_WEBHOOK_URL`.

---

## 3. Control Center UI (Sidecar Web UI)

When the user wants to visually preview their Discord Rich Presence card,
toggle privacy profiles (`stealth`, `balanced`, `showcase`), configure custom
buttons or global webhooks, or inspect live sanitized daemon logs, surface the
sidecar UI link directly (replace `<plugin-dir>` with the installed plugin
folder name or plugin directory identifier):

- `[Discord Presence Control Center](sidecar://<plugin-dir>/daemon/)`

The Control Center binds strictly to `127.0.0.1`, enforces CSRF and origin
checks, never echoes raw `webhookUrl` tokens or unredacted home paths, and
never mutates `~/.gemini/config/config.json`.

---

## 4. Enabling, Disabling, & Uninstalling the Plugin

- **Toggle in Antigravity UI:** Surface the native customization link so the
  user can enable, disable, or inspect the plugin directly (replace `<dir>`
  with the actual installed plugin folder name, e.g.
  `antigravity-discord-presence`):
  - `[Antigravity Discord Rich Presence](customization://<dir>)`
- **NEVER edit `~/.gemini/config/config.json`:** Host configuration is strictly
  read-only for plugins and agents. Never write, patch, or delete entries in
  `~/.gemini/config/config.json`.
- **Clean Uninstall:** To uninstall managed plugin files while preserving user
  configs and runtime logs, run:
  ```bash
  node "<plugin-dir>/tools/install-plugin.cjs" --uninstall
  ```
  (Use `--workspace [dir] --uninstall` or `--target "<plugin-dir>" --uninstall`
  when removing a project-scoped or custom-target install.)
