# Design Document: Stage 4 — Contextual Tech Stack Detection & Dual-Action Interactive Buttons (`v1.3.0`)

- **Date:** 2026-12-10
- **Branch:** `feat/stage4-techstack-dual-buttons` (from `development`)
- **Target Version:** `1.3.0`
- **Status:** Draft — Pending Approval
- **Related Docs:**
  - [Edge Cases & Feature Options](../../2026-11-11-edge-cases-and-feature-options.md)
  - [Development Stages Roadmap](../../2026-11-11-development-stages.md)
  - [Stage 1 Stabilization Spec](./2026-11-11-stabilization-patch-v1.0.1-design.md)
  - [Stage 2 Multi-Workspace & Party Spec](./2026-11-27-stage2-multi-workspace-party-design.md)
  - [Stage 3 Privacy Profiles & Config Spec](./2026-11-27-stage3-privacy-profiles-config-design.md)

---

## 1. Intent & The Why

With Stage 1 (`v1.0.1`) hardening, Stage 2 multi-workspace isolation + swarm `party` metrics, and Stage 3 (`v1.2.0`) 3-tier privacy profiles + layered JSON configuration in place, Stage 4 (`v1.3.0`) upgrades the visual richness and interactive utility of the Discord Rich Presence card:

1. **Contextual Tech Stack Detection (Option 2):** Currently every tool execution displays the generic `"gear"` / `"Executing tool"` small image regardless of whether the developer is editing TypeScript, Python, Rust, or Docker files. Detecting the active language/ecosystem from tool file arguments (with cached workspace manifest fallback) brings modern IDE-grade visual context to Discord while respecting `stealth` privacy, sensitive filename redaction, and safe fallback when using a custom `AGY_DISCORD_CLIENT_ID`.
2. **Smart Git Branch URL & Dual Interactive Buttons (Option 4 & Edge Case #2):** Discord RPC supports up to **2** clickable buttons. Currently only a single static `"View Repository"` button pointing to the repository root is emitted. Adding upstream-aware branch URLs (`.../tree/<branch>` when pushed to remote) and a second configurable companion link button (e.g., docs, portfolio, or plugin repo) unlocks the full interactive budget while preventing 404 links on local-only branches and documenting Discord Desktop's self-click limitation.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Language & Ecosystem Detector (`src/techstack.ts`, `src/state.ts`):**
  - Map file extensions and special filenames from active tool arguments (`Path`, `path`, `filePath`, `file_path`) to curated Discord asset keys (`<= 32` chars) and display labels (`2–128` chars).
  - Provide workspace-level manifest fallback (`Cargo.toml`, `go.mod`, `pyproject.toml`, `pubspec.yaml`, `pom.xml`, `tsconfig.json`, `package.json`, `Dockerfile`, etc.) cached per `WorkspaceContext` (`30_000` ms TTL).
  - Support `"auto" | boolean` via `techStackIcons` (`"auto"` enables tech stack icons only when `config.clientId === DEFAULT_CONFIG.clientId`; `true`/`false` explicitly force on/off) and `"small" | "large"` slot placement via `techStackIconSlot`.
  - Disable tech stack icons completely in `stealth` profile, and fall back to `"gear"` / `"Executing tool"` (never falling back to workspace manifest) when an active tool targets a sensitive file (`isSensitiveFilename()`).
- **Smart Git Branch URL (`src/git.ts`, `src/state.ts`):**
  - Check whether the active branch tracks a remote upstream (`git rev-parse --abbrev-ref --symbolic-full-name @{u}`) in parallel with existing `git` calls inside `getGitInfo()`.
  - Build host-aware branch URLs for GitHub (`.../tree/<branch>`), GitLab (`.../-/tree/<branch>`), and Bitbucket (`.../src/<branch>`) when `showBranchUrl` is enabled and `hasUpstream` is true; safely fall back to the root repository URL otherwise (unknown hosts, unpushed local branches, detached `HEAD`, or URL `> 512` chars).
- **Dual Interactive Buttons & Config Parity (`src/types.ts`, `src/config.ts`, `src/state.ts`):**
  - Support Button 1 (Smart Git Link, controlled by `showRepoButton` and `showBranchUrl`) and Button 2 (optional Companion Link via `customButtonLabel` + `customButtonUrl`).
  - Enforce strict Discord RPC validation: max 2 buttons, `label` 2–32 chars via `truncateRpcText()`, `url` `<= 512` chars with `http:`/`https:` via `validateRpcButtonUrl()`.
  - Hide all buttons in `stealth`; keep Button 2 independent of `showRepoButton` and git status.
  - Support all 5 new options across Environment Variables, Global Config (`~/.gemini/antigravity-discord-rpc.json`), and Workspace Config (`<cwd>/.agents/discord-rpc.json`) following `Env > Workspace > Global > Default`.
- **Documentation & Verification (`README.md`, `tests/*`):**
  - Document new env vars, JSON schema fields, custom `clientId` `"auto"` fallback behavior, the curated tech stack Discord Developer Portal asset checklist, and keep the Discord Desktop self-click caveat prominent.
  - Add comprehensive unit/integration tests across `tests/techstack.test.ts`, `tests/git.test.ts`, `tests/state.test.ts`, `tests/config.test.ts`, and `tests/types.test.ts`.

### Non-Goals
- Deep parsing of `package.json` `dependencies` or `pyproject.toml` frameworks (e.g., differentiating Next.js vs. Express vs. NestJS). Detection stays at the language/ecosystem level so the Discord Developer Portal asset list remains compact and maintainable.
- Automated uploading or verification of art assets against the Discord Developer Portal API.
- Long-running task Discord webhook notifications (deferred to Stage 5).
- Hot-reloading daemon-level `clientId` mid-process after startup.

### Anti-Goals
- Revealing sensitive file types (`.env`, `*.pem`, `id_rsa`, `*secret*`, `*credentials*`) through `smallImageKey` or `smallImageText` (or leaking workspace stack on sensitive file edits).
- Generating broken branch URLs (`404`) for local branches that have not been pushed to a remote upstream.
- Breaking backward compatibility for existing callers passing minimal `PluginConfig` objects (new `PluginConfig` properties are optional at the TypeScript interface level, with defaults populated in `DEFAULT_CONFIG` and `loadConfigFromEnv()`).

---

## 3. Approaches Considered

### Architecture for Tech Stack Detection, Manifest Caching, and Branch URLs
- **Approach 1 (Chosen — Dedicated `src/techstack.ts` + Workspace Cache + Upstream-Aware `src/git.ts`):**
  - Create a focused `src/techstack.ts` module for pure file-path detection, exact-filename workspace manifest fallback, and `shouldUseTechStackIcons()`. Cache the workspace manifest result inside `WorkspaceContext` (`30s` TTL). Extend `getGitInfo()` with a parallel `@{u}` check and add pure `buildBranchUrl()` in `src/git.ts`.
  - *Pros:* Clean separation of concerns; effortless unit testing in `tests/techstack.test.ts` and `tests/git.test.ts`; aligns directly with Stage 2 `WorkspaceContext` and Stage 3 `src/config.ts` patterns; keeps the Discord Developer Portal asset checklist concise (~24 icons).
  - *Trade-off:* Manifest detection operates at language/ecosystem granularity rather than framework-level inspection of dependency manifests.
- **Approach 2 (Rejected — Inline in `src/sanitizer.ts` + Deep `package.json` Parsing):**
  - Place language mapping inside `src/sanitizer.ts` and parse `package.json` dependencies to distinguish React/Vue/Next.js/etc.
  - *Cons:* Mixes sanitization and visual asset responsibilities, adds JSON parsing overhead on workspace scans, and requires maintaining dozens of framework icons in the Discord Developer Portal.
- **Approach 3 (Rejected — File Extension Only Without Manifest Cache or Upstream Check):**
  - Map only active file extensions without workspace manifest fallback and unconditionally build `.../tree/<branch>` URLs.
  - *Cons:* Leaves `THINKING`/`WAITING_REVIEW` states in `"large"` slot mode without workspace context and produces 404 links for unpushed local branches.

---

## 4. Constraints

- **Runtime & Bundler:** Node.js 20+ ESM (`"type": "module"`), bundled to `bin/daemon.js` and `bin/dispatch.js` via `npm run build` (`scripts/build.mjs`).
- **Discord RPC Limits:**
  - `largeImageKey` / `smallImageKey`: max **32** characters (lowercase ASCII alphanumeric/underscore asset keys).
  - `largeImageText` / `smallImageText`: **2–128** characters via `truncateRpcText()`.
  - `buttons`: max **2** items; `label` **2–32** characters via `truncateRpcText()`; `url` `<= 512` characters with `http:` or `https:` scheme via `validateRpcButtonUrl()`.
- **Zero-Crash Hook Contract:** Missing/unreadable manifests, non-git directories, missing upstream remotes, or malformed config values must never throw or delay hook dispatch.

---

## 5. Detailed Design

### 5.1 Types & Configuration (`src/types.ts`, `src/config.ts`)

- Define and export types in `src/types.ts`:
  ```ts
  export type TechStackIconsSetting = "auto" | boolean;
  export type TechStackIconSlot = "small" | "large";
  ```
- Extend `PluginConfig` with optional Stage 4 properties (preserving backward compatibility for callers constructing partial/legacy `PluginConfig` objects in tests) and populate defaults in `DEFAULT_CONFIG`:
  ```ts
  export interface PluginConfig {
      clientId: string;
      privacyMode: boolean;
      privacyProfile: PrivacyProfile;
      idleTimeoutSeconds: number;
      showRepoButton: boolean;
      techStackIcons?: TechStackIconsSetting;
      techStackIconSlot?: TechStackIconSlot;
      showBranchUrl?: boolean;
      customButtonLabel?: string;
      customButtonUrl?: string;
  }

  export const DEFAULT_CONFIG: PluginConfig = {
      clientId: "1441771215290372156",
      privacyMode: false,
      privacyProfile: "balanced",
      idleTimeoutSeconds: 300,
      showRepoButton: true,
      techStackIcons: "auto",
      techStackIconSlot: "small",
      showBranchUrl: true
  };
  ```
- Export parsing helpers in `src/types.ts` (reused by `src/config.ts`):
  - `parseTechStackIcons(raw: unknown): TechStackIconsSetting | undefined`: accepts `"auto"` (case-insensitive trimmed string), boolean `true`/`false`, or `"true"`/`"1"`/`"false"`/`"0"`; returns `undefined` otherwise.
  - `parseTechStackIconSlot(raw: unknown): TechStackIconSlot | undefined`: accepts `"small"` or `"large"` (case-insensitive trimmed string); returns `undefined` otherwise.
- Update `loadConfigFromEnv(env = process.env)` in `src/types.ts`:
  - Reads:
    - `AGY_DISCORD_TECH_STACK_ICONS` -> `techStackIcons` (fallback `DEFAULT_CONFIG.techStackIcons`)
    - `AGY_DISCORD_TECH_STACK_ICON_SLOT` -> `techStackIconSlot` (fallback `DEFAULT_CONFIG.techStackIconSlot`)
    - `AGY_DISCORD_SHOW_BRANCH_URL` -> `showBranchUrl` (fallback `DEFAULT_CONFIG.showBranchUrl`)
    - `AGY_DISCORD_CUSTOM_BUTTON_LABEL` -> `customButtonLabel` (trimmed non-empty string, or `undefined`)
    - `AGY_DISCORD_CUSTOM_BUTTON_URL` -> `customButtonUrl` (trimmed non-empty string, or `undefined`)
- Update `src/config.ts`:
  - `loadConfigFile(filePath)` parses and validates all 5 fields (`techStackIcons`, `techStackIconSlot`, `showBranchUrl`, `customButtonLabel`, `customButtonUrl`). Empty/whitespace-only `customButtonLabel` or `customButtonUrl` are ignored (omitted) so they don't overwrite lower layers with empty strings.
  - `parseConfigOverridesFromEnv(env)` extracts only explicitly and validly set env overrides for those 5 env vars.
  - `toWorkspaceOverrides(overrides)` includes all 5 new fields, allowing both Global Config (`~/.gemini/antigravity-discord-rpc.json`) and Workspace Config (`<cwd>/.agents/discord-rpc.json`) to customize tech stack icons, branch URLs, and companion buttons per project, with precedence `Env > Workspace > Global > Default`.

### 5.2 Tech Stack Detector (`src/techstack.ts`) & State Integration (`src/state.ts`)

- Define and export in `src/techstack.ts`:
  ```ts
  export interface TechStackInfo {
      assetKey: string;
      label: string;
  }
  ```
- **Curated Asset Key Mapping:**
  Every `assetKey` is lowercase ASCII (`<= 32` chars) and every `label` is `2–128` chars:
  | `assetKey` | `label` | File Extensions / Special Filenames |
  | :--- | :--- | :--- |
  | `typescript` | `TypeScript` | `.ts`, `.tsx`, `.mts`, `.cts` |
  | `javascript` | `JavaScript` | `.js`, `.jsx`, `.mjs`, `.cjs` |
  | `python` | `Python` | `.py`, `.pyw`, `.pyi` |
  | `rust` | `Rust` | `.rs` |
  | `go` | `Go` | `.go` |
  | `java` | `Java` | `.java` |
  | `kotlin` | `Kotlin` | `.kt`, `.kts` |
  | `dart` | `Dart` | `.dart` |
  | `csharp` | `C#` | `.cs` |
  | `cpp` | `C++` | `.cpp`, `.cc`, `.cxx`, `.hpp`, `.hh`, `.hxx` |
  | `c_lang` | `C Language` | `.c`, `.h` *(2+ chars for Discord RPC min-length compliance)* |
  | `ruby` | `Ruby` | `.rb`, `.rake` |
  | `php` | `PHP` | `.php` |
  | `swift` | `Swift` | `.swift` |
  | `html` | `HTML` | `.html`, `.htm` |
  | `css` | `CSS` | `.css`, `.scss`, `.sass`, `.less` |
  | `vue` | `Vue` | `.vue` |
  | `svelte` | `Svelte` | `.svelte` |
  | `json` | `JSON` | `.json`, `.jsonc`, `.json5` |
  | `yaml` | `YAML` | `.yml`, `.yaml` |
  | `markdown` | `Markdown` | `.md`, `.mdx` |
  | `shell` | `Shell` | `.sh`, `.bash`, `.zsh`, `.ps1`, `.psm1`, `.bat`, `.cmd` |
  | `sql` | `SQL` | `.sql` |
  | `docker` | `Docker` | `Dockerfile`, `Dockerfile.*`, `docker-compose.yml`, `docker-compose.yaml`, `compose.yml`, `compose.yaml`, `.dockerfile` |

- **Exported Functions in `src/techstack.ts`:**
  1. `extractToolFilePath(args?: Record<string, unknown>): string | undefined`: reads `args?.Path ?? args?.path ?? args?.filePath ?? args?.file_path` (trimmed non-empty string).
  2. `detectTechStackFromFilePath(filePath: string | undefined): TechStackInfo | undefined`:
     - Returns `undefined` if empty or if `isSensitiveFilename(filePath)` is `true` (imported from `./sanitizer.js`).
     - Normalizes path separators and checks special basenames first (`Dockerfile`, `Dockerfile.*`, `docker-compose.yml`/`.yaml`, `compose.yml`/`.yaml`).
     - Otherwise looks up lowercased `path.extname(basename)`.
  3. `detectWorkspaceTechStack(cwd: string | undefined): TechStackInfo | undefined`:
     - Wrapped in `try/catch`; returns `undefined` if `!cwd`.
     - Checks exact manifest filenames in `cwd` via `fs.existsSync(path.join(cwd, filename))` in priority order:
       1. `Cargo.toml` -> `rust` (`Rust`)
       2. `go.mod` -> `go` (`Go`)
       3. `pyproject.toml`, `requirements.txt`, `Pipfile`, `setup.py` -> `python` (`Python`)
       4. `pubspec.yaml` -> `dart` (`Dart`)
       5. `pom.xml`, `build.gradle.kts` -> `kotlin` / `java` (`build.gradle.kts` -> `kotlin`, `pom.xml`/`build.gradle` -> `java`)
       6. `Package.swift` -> `swift` (`Swift`)
       7. `Gemfile` -> `ruby` (`Ruby`)
       8. `composer.json` -> `php` (`PHP`)
       9. `CMakeLists.txt` -> `cpp` (`C++`)
       10. `tsconfig.json` -> `typescript` (`TypeScript`)
       11. `package.json` -> `javascript` (`JavaScript`)
       12. `Dockerfile`, `docker-compose.yml`, `docker-compose.yaml` -> `docker` (`Docker`)
  4. `shouldUseTechStackIcons(config: Pick<PluginConfig, "clientId" | "techStackIcons">, profile: PrivacyProfile): boolean`:
     - Returns `false` if `profile === "stealth"`.
     - Resolves `setting = config.techStackIcons ?? DEFAULT_CONFIG.techStackIcons` (`"auto"`).
     - If `typeof setting === "boolean"`, returns `setting`.
     - For `"auto"`, returns `config.clientId === DEFAULT_CONFIG.clientId`.

- **Integration in `src/state.ts` (`PresenceStateMachine`):**
  - Add `techStackCacheTtlMs?: number` to `PresenceStateMachineOptions` (default `30_000` ms).
  - Extend `WorkspaceContext` with `workspaceTechStack?: TechStackInfo;` and `lastTechStackFetchTime: number;` (initialized to `0`).
  - Helper `getWorkspaceTechStack(workspace: WorkspaceContext, now: number): TechStackInfo | undefined`:
    - Strictly skips `DEFAULT_WORKSPACE_KEY` (`workspace.key !== DEFAULT_WORKSPACE_KEY`, matching `getEffectiveConfig()`), so sessions omitting `cwd` never fall back to scanning the daemon's `process.cwd()`.
    - When `workspace.key !== DEFAULT_WORKSPACE_KEY` and `(workspace.lastTechStackFetchTime === 0 || now - workspace.lastTechStackFetchTime > this.techStackCacheTtlMs)`, calls `detectWorkspaceTechStack(workspace.cwd)` and updates `workspace.lastTechStackFetchTime = now`.
  - Resolution inside `buildActivity()` (only when `profile !== "stealth"` and `shouldUseTechStackIcons(effectiveConfig, profile)` is `true`):
    - Determine `slot = effectiveConfig.techStackIconSlot ?? "small"`.
    - When `status === PresenceStatus.EXECUTING_TOOL`:
      - Extract `rawPath = extractToolFilePath(activeSession?.toolArgs)`.
      - If `rawPath && isSensitiveFilename(rawPath)`: set `activeStack = undefined` and `isSensitiveTarget = true` (explicitly suppress both file-level and workspace-manifest tech stack so sensitive operations fall back to `"gear"` / `"Executing tool"`).
      - Else `activeStack = detectTechStackFromFilePath(rawPath) ?? this.getWorkspaceTechStack(workspace, now)`.
    - When `status === PresenceStatus.THINKING` or `PresenceStatus.WAITING_REVIEW`:
      - `activeStack = slot === "large" ? this.getWorkspaceTechStack(workspace, now) : undefined`.
    - Apply resolved `activeStack` according to `slot`:
      - **`slot === "small"` (default):**
        - During `EXECUTING_TOOL` with `activeStack`: `smallImageKey = truncateRpcText(activeStack.assetKey, 32) ?? "gear"`, `smallImageText = truncateRpcText(activeStack.label, 128) ?? "Executing tool"`.
        - During `THINKING` / `WAITING_REVIEW` / `IDLE`: keep status badges (`brain`/`hourglass`/`zzz`), `largeImageKey = "antigravity"`, `largeImageText = "Antigravity"`.
      - **`slot === "large"`:**
        - Keep status badge in `smallImageKey` (`brain` / `gear` / `hourglass` / `zzz`).
        - During `EXECUTING_TOOL` / `THINKING` / `WAITING_REVIEW` when `activeStack` is resolved (and not `isSensitiveTarget`):
          - `largeImageKey = truncateRpcText(activeStack.assetKey, 32) ?? "antigravity"`
          - `largeImageText = truncateRpcText(\`${activeStack.label} — Antigravity\`, 128) ?? "Antigravity"`
        - During `IDLE` or when no stack is resolved: fall back to `largeImageKey = "antigravity"`, `largeImageText = "Antigravity"`.

### 5.3 Smart Git Branch URL (`src/git.ts`)

- Extend `GitInfo`:
  ```ts
  export interface GitInfo {
      branch?: string;
      repoName?: string;
      remoteUrl?: string;
      hasUpstream?: boolean;
  }
  ```
- Inside `getGitInfo(dirPath)`:
  - Run `execGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], dirPath)` in parallel inside the existing `Promise.all([...])`.
  - Set `info.hasUpstream = Boolean(upstreamRaw)`.
- Export pure helper `buildBranchUrl(remoteUrl?: string, branch?: string, hasUpstream?: boolean): string | undefined`:
  - Returns `undefined` if `!remoteUrl || !branch || !hasUpstream`.
  - Parses `remoteUrl` via `new URL(remoteUrl)` (requires `http:` or `https:`), strips trailing slashes from `pathname`, and encodes each `/`-separated branch segment with `encodeURIComponent` (preserving `/` for feature branches like `feat/stage4`).
  - Host routing (case-insensitive hostname check):
    - `github.com` or `*.github.com` (or hostname containing `github`): `${origin}${cleanPath}/tree/${encodedBranch}`
    - `gitlab.com` or `*.gitlab.com` (or hostname containing `gitlab`): `${origin}${cleanPath}/-/tree/${encodedBranch}`
    - `bitbucket.org` or `*.bitbucket.org` (or hostname containing `bitbucket`): `${origin}${cleanPath}/src/${encodedBranch}`
    - Any other host: returns `undefined` (caller falls back to root `remoteUrl`).
  - Validates the resulting URL via `validateRpcButtonUrl(candidate)` (ensuring `<= 512` chars and valid `http:`/`https:`); returns `undefined` if validation fails.

### 5.4 Dual Interactive Buttons (`src/state.ts`)

- Update `getButtons(workspace, effectiveConfig, profile)` in `src/state.ts`:
  - If `profile === "stealth"`, return `undefined` (no buttons).
  - Initialize `buttons: Array<{ label: string; url: string }> = []`.
  - **Button 1 (Smart Git Link):**
    - If `effectiveConfig.showRepoButton && workspace.gitInfo?.remoteUrl`:
      - Check `showBranchUrl = effectiveConfig.showBranchUrl ?? true`.
      - Try `branchUrl = showBranchUrl ? buildBranchUrl(workspace.gitInfo.remoteUrl, workspace.gitInfo.branch, workspace.gitInfo.hasUpstream) : undefined`.
      - If `branchUrl` is valid, push `{ label: "View Branch", url: branchUrl }`.
      - Else validate `rootUrl = validateRpcButtonUrl(workspace.gitInfo.remoteUrl)`; if valid, push `{ label: "View Repository", url: rootUrl }`.
  - **Button 2 (Configurable Companion Link):**
    - Independent of `showRepoButton` and git status.
    - Validate `label = truncateRpcText(effectiveConfig.customButtonLabel, 32)` and `url = effectiveConfig.customButtonUrl ? validateRpcButtonUrl(effectiveConfig.customButtonUrl) : undefined`.
    - If both `label` and `url` are valid, push `{ label, url }`.
  - If `buttons.length === 0`, return `undefined`; otherwise return `buttons.slice(0, 2)`.

### 5.5 Documentation (`README.md`)

- Update `Environment Variables` table and `Persistent JSON Configuration` example in `README.md` with:
  - `AGY_DISCORD_TECH_STACK_ICONS` / `techStackIcons` (`"auto" | boolean`, default `"auto"`)
  - `AGY_DISCORD_TECH_STACK_ICON_SLOT` / `techStackIconSlot` (`"small" | "large"`, default `"small"`)
  - `AGY_DISCORD_SHOW_BRANCH_URL` / `showBranchUrl` (`boolean`, default `true`)
  - `AGY_DISCORD_CUSTOM_BUTTON_LABEL` / `customButtonLabel` (`string`, optional, max 32 chars)
  - `AGY_DISCORD_CUSTOM_BUTTON_URL` / `customButtonUrl` (`string`, optional, `http:`/`https:`, max 512 chars)
- Update the note explaining that all 5 new options are supported in both Global Config and Workspace Config (`.agents/discord-rpc.json`).
- Expand the **Custom `AGY_DISCORD_CLIENT_ID` Asset Checklist** with a dedicated **Optional Tech Stack Asset Keys** table (listing all 24 keys from Section 5.2) and clearly explain that `"auto"` automatically disables tech stack icons when using a custom `clientId` unless `techStackIcons: true` is explicitly set.
- Keep and clarify the Discord Desktop self-click caveat note for both `"View Repository"` / `"View Branch"` and the custom companion button.

### 5.6 Verification & Test Plan

- `tests/techstack.test.ts`: extension mappings, special filenames (`Dockerfile`, `docker-compose.yml`), sensitive file exclusion (`.env`, `id_rsa`, `*.pem`), `extractToolFilePath` key variants, `detectWorkspaceTechStack` manifest precedence & missing directory safety, `shouldUseTechStackIcons` across `stealth`/`balanced`/`showcase` and default vs. custom `clientId`.
- `tests/git.test.ts`: `buildBranchUrl` for GitHub, GitLab, Bitbucket, unknown hosts, slash-separated branch encoding, `hasUpstream: false`, detached `HEAD`, and `> 512` char URL fallback; `getGitInfo()` upstream detection in real temp git repos (local-only branch vs. tracked branch).
- `tests/state.test.ts`: tech stack icon integration in `EXECUTING_TOOL` (`small` and `large` slots), sensitive-file fallback to `gear` without leaking workspace stack, custom `clientId` `"auto"` vs `true` override, `stealth` suppression, Button 1 Smart Branch URL vs root fallback, Button 2 independent rendering, 32-char label truncation, invalid/long URL rejection, and max-2-buttons cap.
- `tests/config.test.ts` & `tests/types.test.ts`: parsing and layered precedence (`Env > Workspace > Global > Default`) for all 5 new config/env fields.
- Full verification gate: `npx tsc --noEmit`, `npm run build` (rebuilding `bin/daemon.js` and `bin/dispatch.js`), and `npm test` (100% pass).

---

## 6. What's Left to the Builder

- Exact internal structure of extension/manifest lookup tables in `src/techstack.ts`.
- Test fixture layout and temporary directory helper setup inside `tests/techstack.test.ts` and `tests/git.test.ts`.
- Exact formatting/wording of the updated `README.md` tables and sections.
- **Calls made during spec review:**
  - C language (`.c`, `.h`) uses `assetKey: "c_lang"` and `label: "C Language"` so both satisfy Discord RPC's >= 2 character minimum (`truncateRpcText()`) without special-casing.
  - `getWorkspaceTechStack()` strictly skips `DEFAULT_WORKSPACE_KEY` (matching `getEffectiveConfig()`) rather than scanning the daemon's `process.cwd()` when `cwd` is omitted.
