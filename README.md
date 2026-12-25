# Antigravity Discord Rich Presence

A high-performance, privacy-conscious Discord Rich Presence plugin for **Antigravity App** (Antigravity 2.0).

This plugin displays your real-time agent activity, current project, Git branch, active tool calls, concurrent subagents, and elapsed workspace time on your Discord profile.

---

## Features

- **Native Sidecar & Smart Hybrid Architecture**:
  - **Native Antigravity Sidecar ([`sidecars/daemon/sidecar.json`](./sidecars/daemon/sidecar.json))**: Allows Antigravity to manage the persistent daemon directly (`restart_policy: "on_failure"`), exposing the **Discord Presence Control Center** Aux Pane Web UI (`has_web_ui: true`), clearing Discord presence on idle without triggering restart loops, and exiting cleanly if disabled in host config.
  - **Lightweight Dispatcher (`bin/dispatch.js`)**: Executes synchronously on Antigravity lifecycle hooks, transmitting state changes over an IPC socket in under 50ms. Never stalls agent turns or tool execution, and automatically spawns the background daemon as a fallback for workspace-scoped or standalone installs.
  - **Persistent Background Daemon (`bin/daemon.js`)**: Connects directly to Discord via a zero-dependency native IPC client (`discord-ipc-0..9`), handles sleep/wake heartbeats and auto-reconnection with backoff, throttles presence updates to Discord's rate limits (2s window), enforces single-instance PID locking, hot-reloads global preferences, monitors host plugin enablement read-only, and manages idle timers.
- **Self-Service CLI Diagnostics & Bundled Skill**:
  - Dedicated CLI (`bin/cli.js` / `antigravity-discord-rpc`) with `--status`, `--doctor`, and `--test-webhook` (with `--json` support and automatic secret/home-path redaction).
  - Bundled Antigravity skill ([`skills/discord-rpc/SKILL.md`](./skills/discord-rpc/SKILL.md)) for troubleshooting, privacy profile adjustments, and safe webhook verification via chat.
- **Subagent Arbitration**:
  - Dynamically tracks concurrent subagents and reflects their activity in your presence status (e.g. `Working with 2 subagents`).
  - Subagent completions do not prematurely clear the primary agent session.
- **Git Metadata & Smart Links**:
  - Automatically detects Git repository name and active branch using hardened Git invocations (`core.fsmonitor=false`, `protocol.ext.allow=never`, `submodule.recurse=false`) with per-workspace timeout circuit breaking.
  - Generates clickable Discord buttons pointing to your repository (GitHub, GitLab, Bitbucket).
- **Privacy, Security & Observability**:
  - Automatic scrubbing of sensitive tokens, bearer secrets, passwords, private credentials, and `<USER_HOME>` paths from tool arguments, Git URLs, and rotating daemon logs (`daemon.log`).
  - 3-tier privacy profiles (`stealth`, `balanced`, `showcase`) with automatic redaction of sensitive filenames (`.env*`, `*.pem`, `*secret*`, `*credentials*`, `id_rsa`, `.ssh/`, `.aws/`, etc.).
- **Idle Inactivity Detection**:
  - Transitions to `Idle (awaiting instructions)` after a configurable timeout (default: 5 minutes) when waiting for user review.
- **Long-Running Task Notifier (`/goal` Companion)**:
  - Optionally sends a Discord Webhook notification when a long-running agent turn (`>= 180s` by default) finishes and awaits review (`WAITING_REVIEW`).
  - Fire-and-forget HTTPS delivery with a 2.5s timeout that never stalls hooks or exposes webhook secrets in workspace configs.

---

## Presence States

| State | Status Text | Discord Activity Details |
| :--- | :--- | :--- |
| `THINKING` | Thinking... | Reasoning & planning next action |
| `EXECUTING_TOOL` | Executing tool | Running command / reading file / tool name |
| `WAITING_REVIEW` | Waiting for review | Finished turn, awaiting user review |
| `IDLE` | Idle | Inactive in workspace |

---

## Installation

### Prerequisites
1. **Node.js**: Version 20+ (`>= 20.0.0`) must be installed and available in your `PATH`.
2. **Discord Desktop**: The native Discord desktop app (Windows, macOS, or Linux) must be running.
3. **Discord Activity Privacy**: In Discord, go to **User Settings** (`⚙`) → **Activity Privacy** → turn on **"Display current activity as a status message"**.

---

### Atomic Installer (Recommended from Local Clone)

From a cloned repository (with built `bin/*.js` bundles), use [`tools/install-plugin.cjs`](./tools/install-plugin.cjs) (`npm run install:plugin`):

```bash
# Global install (~/.gemini/config/plugins/antigravity-discord-presence)
npm run install:plugin

# Project-scoped install (<workspace>/.agents/plugins/antigravity-discord-presence)
npm run install:plugin -- --workspace

# Custom target directory, dry-run preview, JSON output, or clean uninstall
node tools/install-plugin.cjs --target /path/to/plugin-dir --dry-run
node tools/install-plugin.cjs --uninstall --json
```

The installer runs a 4-phase atomic pipeline (staging + SHA-256 verification → rollback snapshot → bounded-retry swap with automatic rollback on failure → `install-manifest.json` + obsolete file cleanup), preserves user config/runtime files (`PROTECTED_USER_PATHS`), rejects symlinks/`..` traversal, and **never** reads or modifies `~/.gemini/config/config.json`.

### Quick Install (Manual Clone, Zero Build Required)

Because production binaries in `bin/` are pre-bundled, you **do not** need `npm install` or `npm run build` to use the plugin.

#### Option 1: Global Plugin (Recommended for All Projects)
Makes Discord Rich Presence active across all your Antigravity workspaces.

* **On Windows (PowerShell):**
  ```powershell
  git clone https://github.com/kyASse/antigravity-discord-rich-presence.git "$HOME\.gemini\config\plugins\antigravity-discord-presence"
  ```

* **On macOS / Linux (Bash):**
  ```bash
  git clone https://github.com/kyASse/antigravity-discord-rich-presence.git ~/.gemini/config/plugins/antigravity-discord-presence
  ```

#### Option 2: Project-Scoped Plugin
Activate the plugin only for a specific repository:

* **On Windows (PowerShell):**
  ```powershell
  New-Item -ItemType Directory -Force -Path ".agents\plugins"
  git clone https://github.com/kyASse/antigravity-discord-rich-presence.git ".agents\plugins\antigravity-discord-presence"
  ```

* **On macOS / Linux (Bash):**
  ```bash
  mkdir -p .agents/plugins
  git clone https://github.com/kyASse/antigravity-discord-rich-presence.git .agents/plugins/antigravity-discord-presence
  ```

After installing or cloning, **restart Antigravity App** (or start a new conversation session). For global installs, Antigravity can launch the native sidecar ([`sidecars/daemon/sidecar.json`](./sidecars/daemon/sidecar.json) → [`sidecars/daemon/main.mjs`](./sidecars/daemon/main.mjs)); for workspace-scoped or standalone installs, hooks auto-spawn `bin/daemon.js` automatically. Disabling the plugin in Antigravity Customizations is detected read-only via `~/.gemini/config/config.json`, clearing Discord activity and shutting down cleanly.

### Upgrading from `v1.6.0`

When upgrading an existing `v1.6.0` installation to `v2.0.0`, perform a **one-time restart of Antigravity App** (or restart the sidecar) so the old `v1.6.0` sidecar releases the single-instance IPC lock and Antigravity launches the `v2.0.0` sidecar with the Control Center Web UI (`ANTIGRAVITY_SIDECAR_WEB_PORT`).

---

## Discord Presence Control Center

When launched as an Antigravity sidecar with `ANTIGRAVITY_SIDECAR_WEB_PORT`, the daemon hosts an embedded local Control Center accessible from the Aux Pane pill (`[Discord Presence Control Center](sidecar://<plugin-dir>/daemon/)`, configured in [`sidecars/daemon/sidecar.json`](./sidecars/daemon/sidecar.json)):

- **Live Discord Preview Card**: Mirrors your active presence state (`THINKING`, `EXECUTING_TOOL`, `WAITING_REVIEW`, `IDLE`), details, tech stack / status badge icons, elapsed timer, and repository or custom buttons in real time.
- **Privacy Profile Switcher**: Toggle `stealth`, `balanced`, or `showcase` profiles, idle timeout, repository/branch button settings, and custom companion buttons without restarting the daemon.
- **Global-Only Webhook Studio**: Configure `webhookUrl` and `notifyMinSeconds` in Global Config (`~/.gemini/antigravity-discord-rpc.json`) and trigger test deliveries safely without exposing webhook secrets or mutating workspace configs.
- **Sanitized Log Viewer**: Tail recent `daemon.log` entries with webhook tokens, credentials, and `<USER_HOME>` paths automatically redacted.
- **`127.0.0.1` Loopback Security**: Binds strictly to `127.0.0.1` (never `0.0.0.0`), validates `Host`, `Origin`, `Sec-Fetch-Site`, and per-boot `X-Agy-Csrf-Token` via `crypto.timingSafeEqual`, enforces strict CSP (`default-src 'none'`) and a 16 KB body cap, and strips `webhookUrl` and raw home paths from all API responses.

---

## Zero-Dependency Native Discord IPC

Starting in `v2.0.0`, the daemon communicates directly with Discord Desktop via [`src/discord-ipc.ts`](./src/discord-ipc.ts):

- **Cross-Platform Transport Discovery (`discord-ipc-0..9`)**: Probes Windows named pipes (`\\?\pipe\discord-ipc-*`), macOS/Linux `$XDG_RUNTIME_DIR` / `$TMPDIR` / `/tmp`, Snap (`snap.discord`), and Flatpak (`app/com.discordapp.Discord`, `DiscordCanary`, `DiscordPTB`, `dev.vencord.Vesktop`) sockets.
- **Sleep/Wake `PING`/`PONG` Heartbeat**: Sends periodic IPC `PING` frames (`15s` interval, `30s` timeout) to detect stale sockets after OS sleep/wake and reconnect automatically with bounded backoff and a `1 MiB` frame cap.
- **Zero Runtime Dependencies**: [`package.json`](./package.json) maintains `"dependencies": {}` (`npm ls --prod` is empty) and keeps `bin/daemon.js <= 350 KB`.

---

## CLI Diagnostics & Bundled Skill

### CLI Diagnostics (`bin/cli.js` / `antigravity-discord-rpc`)

Run diagnostics directly from the plugin directory (pass `--json` for machine-readable output):

```bash
# Query live daemon state, PID, mode (sidecar/hook), uptime, and Discord connection
npm run status
node bin/cli.js --status --json

# Run 6 read-only environment & safety checks (Node, Discord IPC, configs, host toggle, daemon/logs)
npm run doctor
node bin/cli.js --doctor --cwd /path/to/workspace

# Send a test embed to your Global Config / env webhook (workspace webhookUrl keys are ignored)
npm run test-webhook
node bin/cli.js --test-webhook --json
```

All CLI outputs redact webhook URLs (`https://discord.com/api/webhooks/***/***` in free-form text, and `"configured (redacted)"` / `"configured (invalid format, redacted)"` / `"not configured"` in `--doctor`) and home directory paths (`<USER_HOME>`).

### Bundled Agent Skill

[`skills/discord-rpc/SKILL.md`](./skills/discord-rpc/SKILL.md) equips Antigravity agents to check daemon status, run `--doctor`, test webhooks safely without exposing secrets, update privacy profiles (`stealth`, `balanced`, `showcase`), and surface `customization://<dir>` links without editing `~/.gemini/config/config.json`.

---

## Configuration

The plugin works out of the box with zero configuration. Settings are resolved using the following precedence (highest to lowest):

`Environment Variables > Workspace Config (.agents/discord-rpc.json) > Global Config (~/.gemini/antigravity-discord-rpc.json) > Defaults`

### Privacy Profiles (`privacyProfile`)

| Profile | Repo & Branch | Action Details | Sensitive Files (`.env*`, `*.pem`, `id_rsa`, etc.) | Repo Button & Party |
| :--- | :--- | :--- | :--- | :--- |
| `stealth` | Hidden | `"Working in Antigravity"` + timer only | Hidden | Hidden |
| `balanced` *(Default)* | Shown | Non-sensitive filenames + base command (`Running: npm`) | Redacted (`Reading/Editing sensitive file`) | Shown |
| `showcase` | Shown | Non-sensitive filenames + full sanitized command/summary | Redacted (`Reading/Editing sensitive file`) | Shown |

> [!TIP]
> Setting `AGY_DISCORD_PRIVACY_MODE=true` (or `"privacyMode": true` in JSON) automatically maps to the `stealth` profile for backward compatibility.

### Environment Variables

| Variable | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `AGY_DISCORD_CLIENT_ID` | `string` | `1568484776703299726` | Custom Discord Application Client ID *(daemon-level)* |
| `AGY_DISCORD_PRIVACY_PROFILE` | `string` | `"balanced"` | Privacy preset: `"stealth"`, `"balanced"`, or `"showcase"` |
| `AGY_DISCORD_PRIVACY_MODE` | `boolean` | `false` | Legacy flag: when `true` (and profile unset), maps to `"stealth"` |
| `AGY_DISCORD_IDLE_TIMEOUT` | `number` | `300` | Inactivity idle timeout in seconds (default: 5 minutes) |
| `AGY_DISCORD_WATCHDOG_TIMEOUT` | `number` | `1800` | Watchdog inactivity shutdown timeout in seconds *(daemon-level)* |
| `AGY_DISCORD_SUBAGENT_TTL` | `number` | `600` | Orphaned subagent expiry TTL in seconds *(daemon-level, default: 10 minutes)* |
| `AGY_DISCORD_SHOW_REPO_BUTTON` | `boolean` | `true` | Show clickable Git action button (`"View Branch"` or `"View Repository"`) |
| `AGY_DISCORD_SHOW_BRANCH_URL` | `boolean` | `true` | Link Button 1 directly to the tracked branch (`"View Branch"`) when an upstream exists on GitHub, GitLab, or Bitbucket; falls back to root `"View Repository"` otherwise |
| `AGY_DISCORD_CUSTOM_BUTTON_LABEL` | `string` | *(optional)* | Companion Button 2 label (2–32 chars, truncated to 32); requires `AGY_DISCORD_CUSTOM_BUTTON_URL` |
| `AGY_DISCORD_CUSTOM_BUTTON_URL` | `string` | *(optional)* | Companion Button 2 destination URL (`http:`/`https:`, max 512 chars); requires `AGY_DISCORD_CUSTOM_BUTTON_LABEL` |
| `AGY_DISCORD_TECH_STACK_ICONS` | `"auto" \| boolean` | `"auto"` | Contextual tech stack icons (`"auto"` enables for default `clientId` and disables for custom `clientId`; `true`/`false` force on/off) |
| `AGY_DISCORD_TECH_STACK_ICON_SLOT` | `"small" \| "large"` | `"small"` | Where to display detected tech stack icons (`"small"` badge during tool execution, or `"large"` main image) |
| `AGY_DISCORD_WEBHOOK_URL` | `string` | *(optional)* | Discord Webhook URL (`https://discord.com/api/webhooks/...`) for long-running task completion alerts *(Global Config & Env Var only)* |
| `AGY_DISCORD_NOTIFY_MIN_SECONDS` | `number` | `180` | Minimum active turn duration in seconds before dispatching a webhook notification |
| `AGY_DISCORD_LOG_ENABLED` | `boolean` | `true` | Enable or disable rotating redacted daemon logs (`daemon.log`) *(Global Config & Env Var only)* |
| `AGY_DISCORD_LOG_FILE` | `string` | `$PLUGIN_DATA/daemon.log` | Custom file path for rotating daemon logs (`512 KB` max + `.1` backup, secrets & home paths redacted) |
| `AGY_DISCORD_PID_FILE` | `string` | `$PLUGIN_DATA/daemon.pid` | Custom file path for the single-instance daemon PID lockfile |
| `PLUGIN_DATA` | `string` | `~/.gemini/antigravity-discord-rpc` | Base directory for persistent daemon runtime files (`daemon.pid`, `daemon.log`) |
| `AGY_AUTO_SPAWN` | `boolean` | `true` | Set to `false` to disable auto-spawning the daemon |
| `AGY_IPC_PATH` | `string` | Auto-detected | Custom IPC pipe or socket path |

### Persistent JSON Configuration

Instead of environment variables, you can persist settings in optional JSON files:

- **Global User Config** *(daemon-level & default preferences, hot-reloaded automatically on save)*: `~/.gemini/antigravity-discord-rpc.json` (Windows: `%USERPROFILE%\.gemini\antigravity-discord-rpc.json`)
- **Workspace Config** *(per-project overrides, refreshed every 5s)*: `<workspace>/.agents/discord-rpc.json`

Example JSON configuration:

```json
{
  "clientId": "1568484776703299726",
  "privacyProfile": "balanced",
  "idleTimeoutSeconds": 300,
  "showRepoButton": true,
  "showBranchUrl": true,
  "customButtonLabel": "Docs",
  "customButtonUrl": "https://example.com/docs",
  "techStackIcons": "auto",
  "techStackIconSlot": "small",
  "webhookUrl": "https://discord.com/api/webhooks/123456789/your-token",
  "notifyMinSeconds": 180,
  "logEnabled": true,
  "watchdogTimeoutSeconds": 1800,
  "subagentTtlSeconds": 600
}
```

> [!NOTE]
> **Daemon-Level vs. Workspace-Level Keys & Hot-Reload:** `clientId`, `watchdogTimeoutSeconds`, and `subagentTtlSeconds` apply at daemon startup (from Global Config and Environment Variables) and are ignored if placed in `.agents/discord-rpc.json`. Likewise, `webhookUrl` (`AGY_DISCORD_WEBHOOK_URL`) and `logEnabled` (`AGY_DISCORD_LOG_ENABLED`) are **only** supported in Environment Variables and Global Config (`~/.gemini/antigravity-discord-rpc.json`), and are **ignored** in `.agents/discord-rpc.json` so workspace repositories cannot expose webhook secrets or disable global daemon logging. Both Global Config (`~/.gemini/antigravity-discord-rpc.json`) and Workspace Configs (`.agents/discord-rpc.json`) support `privacyProfile`, `privacyMode`, `idleTimeoutSeconds`, `showRepoButton`, `showBranchUrl`, `customButtonLabel`, `customButtonUrl`, `techStackIcons`, `techStackIconSlot`, and `notifyMinSeconds`, allowing per-repository customization. Saving `~/.gemini/antigravity-discord-rpc.json` automatically hot-reloads all runtime keys (`privacyProfile`, `privacyMode`, `idleTimeoutSeconds`, buttons, `techStackIcons`, `techStackIconSlot`, `webhookUrl`, `notifyMinSeconds`, `logEnabled`) without restarting the daemon, while missing or malformed JSON files are safely ignored without clobbering active settings.

### Long-Running Task Notifications (`/goal` Companion)

When running autonomous or `/goal` workflows, configure `AGY_DISCORD_WEBHOOK_URL` (or `"webhookUrl"` in `~/.gemini/antigravity-discord-rpc.json`) to receive a Discord embed notification as soon as a long-running task finishes and waits for your review:

- **Per-Workspace Turn Tracking**: An active turn starts on the first `PreInvocation` or `PreToolUse` event in a workspace, accumulating elapsed duration, `PreToolUse` step counts, and peak concurrent agents.
- **Trigger & Reset Rules**: A notification dispatches when the active turn transitions to `WAITING_REVIEW` (including when the last subagent completes or expires via TTL recovery) and `duration >= notifyMinSeconds` (default `180`s, configurable across `Env > Workspace > Global > Default`). Explicit cancellations (`Stop` without `NO_TOOL_CALL`) and `SessionEnd` reset turn metrics without notifying.
- **Privacy-Aware Embeds**:
  - `stealth`: Sends only `"Antigravity Task Ready for Review"` with `Duration` and `Status` (`Waiting for review`)—no project name, branch, tool count, or URL.
  - `balanced`: Includes `Project`, `Branch`, `Duration`, and `Steps` (`toolCalls`).
  - `showcase`: Includes everything in `balanced`, plus `Agents` (`peakAgents` when `> 1`) and a clickable repository title link (`url`) when available.
- **Security & Non-Blocking Delivery**: Only official Discord `https://` webhook URLs (`discord.com`, `ptb.discord.com`, `canary.discord.com`, `discordapp.com`) without credentials or custom ports are accepted. Delivery runs fire-and-forget with a **2.5s timeout**, never stalling hook execution and never logging webhook tokens or URLs on failure.

### Custom `AGY_DISCORD_CLIENT_ID` Asset Checklist

All 29 ready-to-upload `512×512` PNG files (5 core assets + 24 colored tech stack badges) are pre-generated in [`assets/discord-rpc/`](./assets/discord-rpc/) for bulk upload, and can be regenerated anytime via `npm run assets:generate`.

If you use your own Discord Application ID via `AGY_DISCORD_CLIENT_ID` (or `"clientId"` in global config), upload the following **Rich Presence Art Asset** keys in the [Discord Developer Portal](https://discord.com/developers/applications) under **Rich Presence → Art Assets** so all status icons render properly:

#### Mandatory Core Asset Keys

- [ ] `antigravity` *(Large image — main Antigravity icon)*
- [ ] `brain` *(Small image — `THINKING` state)*
- [ ] `gear` *(Small image — `EXECUTING_TOOL` state)*
- [ ] `hourglass` *(Small image — `WAITING_REVIEW` state)*
- [ ] `zzz` *(Small image — `IDLE` state)*

#### Optional Tech Stack Asset Keys

> [!NOTE]
> When using a custom `AGY_DISCORD_CLIENT_ID` (`clientId`), `techStackIcons: "auto"` (the default) **automatically disables tech stack icons** and falls back to the core `gear` / `antigravity` assets so missing icons never render blank. After uploading the desired keys below to your custom Discord Application, explicitly set `"techStackIcons": true` in JSON config or `AGY_DISCORD_TECH_STACK_ICONS=true` in your environment to enable them.

| Uploaded | Asset Key | Label | File Extensions / Manifest Triggers |
| :---: | :--- | :--- | :--- |
| [ ] | `typescript` | `TypeScript` | `.ts`, `.tsx`, `.mts`, `.cts`, `tsconfig.json` |
| [ ] | `javascript` | `JavaScript` | `.js`, `.jsx`, `.mjs`, `.cjs`, `package.json` |
| [ ] | `python` | `Python` | `.py`, `.pyw`, `.pyi`, `pyproject.toml`, `requirements.txt`, `Pipfile`, `setup.py` |
| [ ] | `rust` | `Rust` | `.rs`, `Cargo.toml` |
| [ ] | `go` | `Go` | `.go`, `go.mod` |
| [ ] | `java` | `Java` | `.java`, `pom.xml`, `build.gradle` |
| [ ] | `kotlin` | `Kotlin` | `.kt`, `.kts`, `build.gradle.kts` |
| [ ] | `dart` | `Dart` | `.dart`, `pubspec.yaml` |
| [ ] | `csharp` | `C#` | `.cs` |
| [ ] | `cpp` | `C++` | `.cpp`, `.cc`, `.cxx`, `.hpp`, `.hh`, `.hxx`, `CMakeLists.txt` |
| [ ] | `c_lang` | `C Language` | `.c`, `.h` |
| [ ] | `ruby` | `Ruby` | `.rb`, `.rake`, `Gemfile` |
| [ ] | `php` | `PHP` | `.php`, `composer.json` |
| [ ] | `swift` | `Swift` | `.swift`, `Package.swift` |
| [ ] | `html` | `HTML` | `.html`, `.htm` |
| [ ] | `css` | `CSS` | `.css`, `.scss`, `.sass`, `.less` |
| [ ] | `vue` | `Vue` | `.vue` |
| [ ] | `svelte` | `Svelte` | `.svelte` |
| [ ] | `json` | `JSON` | `.json`, `.jsonc`, `.json5` |
| [ ] | `yaml` | `YAML` | `.yml`, `.yaml` |
| [ ] | `markdown` | `Markdown` | `.md`, `.mdx` |
| [ ] | `shell` | `Shell` | `.sh`, `.bash`, `.zsh`, `.ps1`, `.psm1`, `.bat`, `.cmd` |
| [ ] | `sql` | `SQL` | `.sql` |
| [ ] | `docker` | `Docker` | `Dockerfile`, `Dockerfile.*`, `docker-compose.yml`, `docker-compose.yaml`, `compose.yml`, `compose.yaml`, `.dockerfile` |

> [!NOTE]
> **Action Buttons on Your Own Profile:** Discord Desktop intentionally disables clicking Rich Presence action buttons—both Git links (`"View Repository"` / `"View Branch"`) and custom companion buttons (`customButtonLabel` / `customButtonUrl`)—when viewing your own profile preview. Other Discord users viewing your profile can click these buttons normally.

---

## Development & Testing

### Prerequisites
- Node.js >= 20.0.0
- npm

### Setup
If you wish to modify the source code or contribute:

```bash
git clone https://github.com/kyASse/antigravity-discord-rich-presence.git
cd antigravity-discord-rich-presence
npm install
```

### Build
Bundle the standalone executables (`bin/daemon.js`, `bin/dispatch.js`, `bin/cli.js`) using `esbuild`:

```bash
npm run build
```

### Run Tests & Governance Gates
Run type-checking, unit/E2E tests, version sync checks, and automated fitness gates:

```bash
npx tsc --noEmit
npm test
npm run test:gates      # Architecture DAG, bundle budgets, security redlines & repo hygiene (tests/gates/)
npm run version:check   # Verify package.json and plugin.json versions match
```

To bump versions across `package.json` and `plugin.json` using [`scripts/bump-version.mjs`](./scripts/bump-version.mjs):

```bash
node scripts/bump-version.mjs <version> --dry-run
npm run version:bump <version>
```

See [`AGENTS.md`](./AGENTS.md) for the full module layering contract and Architecture Decision Records:
- [ADR-001: Hybrid Dispatcher, Daemon & Native Sidecar IPC](./docs/adr/ADR-001-hybrid-dispatcher-daemon-ipc.md)
- [ADR-002: Zero Host DB Access & Read-Only Host Config](./docs/adr/ADR-002-zero-host-db-and-readonly-config.md)
- [ADR-003: Anti-AV & Security Hygiene](./docs/adr/ADR-003-anti-av-and-security-hygiene.md)
- [ADR-004: `@xhayper/discord-rpc` Dependency & Roadmap](./docs/adr/ADR-004-discord-rpc-dependency-and-roadmap.md)
- [ADR-005: Sidecar Web UI & Loopback Security](./docs/adr/ADR-005-sidecar-web-ui-and-loopback-security.md)

---

## Credits & Icon Attribution

Pre-generated Rich Presence PNG assets in [`assets/discord-rpc/`](./assets/discord-rpc/) are derived from the following open-source icon sets:

- **[Devicon](https://devicon.dev)** ([GitHub](https://github.com/devicons/devicon), MIT License) — 24 colored tech stack icons (`typescript`, `javascript`, `python`, `rust`, `go`, `java`, `kotlin`, `dart`, `csharp`, `cpp`, `c_lang`, `ruby`, `php`, `swift`, `html`, `css`, `vue`, `svelte`, `json`, `yaml`, `markdown`, `shell`, `sql`, `docker`).
- **[Tabler Icons](https://tabler.io/icons)** ([GitHub](https://github.com/tabler/tabler-icons), MIT License) — 4 core status badge icons (`brain`, `gear` from `settings`, `hourglass`, `zzz`).
- **Antigravity Logo** — `antigravity.png` is the Antigravity application icon.

---

## License

MIT License. Copyright (c) 2026 Antigravity Engineering.
