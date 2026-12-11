# Stage 4: Contextual Tech Stack Detection & Dual-Action Interactive Buttons Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement contextual tech stack detection (`src/techstack.ts`), upstream-aware smart Git branch URLs (`src/git.ts`), dual interactive RPC buttons + layered config/env support (`src/types.ts`, `src/config.ts`, `src/state.ts`), and updated `README.md` documentation + bundle rebuild for `v1.3.0`.

**Architecture:** `src/types.ts` and `src/config.ts` add 5 optional layered settings (`techStackIcons`, `techStackIconSlot`, `showBranchUrl`, `customButtonLabel`, `customButtonUrl`) with `Env > Workspace > Global > DEFAULT_CONFIG` precedence. `src/techstack.ts` maps active tool file paths and workspace manifests (cached per `WorkspaceContext` with 30s TTL) to curated Discord asset keys while suppressing sensitive targets and respecting custom `clientId` `"auto"` fallback. `src/git.ts` checks `@{u}` tracking in parallel inside `getGitInfo()` and exposes `buildBranchUrl()`, which `PresenceStateMachine` (`src/state.ts`) combines with Button 2 inside a 2-button, `stealth`-aware `getButtons()` builder.

**Tech Stack:** Node.js 20+ ESM, TypeScript, `node:test`, `node:assert/strict`, `tsx`, `esbuild`.

**Spec:** `docs/superpowers/specs/2026-12-10-stage4-techstack-dual-buttons-design.md`

## Global Constraints
- Runtime & Bundler: Node.js 20+ ESM (`"type": "module"`), compiled into `bin/daemon.js` and `bin/dispatch.js` via `npm run build` (`scripts/build.mjs`).
- Discord RPC Limits: `largeImageKey` / `smallImageKey` <= 32 chars (min 2 chars); `largeImageText` / `smallImageText` 2–128 chars via `truncateRpcText()`; `buttons` max 2 items, `label` 2–32 chars via `truncateRpcText()`, `url` <= 512 chars with `http:` or `https:` scheme via `validateRpcButtonUrl()`.
- Config Precedence: `Env Vars > Workspace Config (.agents/discord-rpc.json) > Global Config (~/.gemini/antigravity-discord-rpc.json) > DEFAULT_CONFIG`.
- Zero-Crash Hook Contract: Missing/unreadable manifests, non-git directories, missing upstream remotes, or malformed config values must never throw or delay hook dispatch.
- Backward Compatibility: New `PluginConfig` fields are optional at the TypeScript type level with defaults in `DEFAULT_CONFIG` and `loadConfigFromEnv()`, preserving existing callers constructing partial/legacy `PluginConfig` objects.

## Review Focus
1. **Sensitive file edit in a typed workspace must not leak workspace manifest stack:** Editing `.env` or `id_rsa` inside a workspace containing `tsconfig.json` must suppress both file-level and workspace-manifest detection, falling back to `smallImageKey: "gear"` / `smallImageText: "Executing tool"` and `largeImageKey: "antigravity"`. (Pinned in Task 5).
2. **Branch names with slashes and URL-special characters + >512-char URL fallback:** Branches like `feat/issue#42 space%test` must preserve `/` while `encodeURIComponent`-encoding each segment, and URLs exceeding 512 chars must return `undefined` from `buildBranchUrl()` so Button 1 falls back to root repository URL. (Pinned in Task 4).
3. **C language files (`.c`, `.h`) vs Discord RPC 2-char minimum:** `.c` / `.h` must resolve to `assetKey: "c_lang"` and `label: "C Language"` so `truncateRpcText()` never discards them as < 2 chars. (Pinned in Task 3).
4. **Partial or invalid Button 2 configuration:** Setting `customButtonUrl` without `customButtonLabel`, setting a 1-char label `"X"`, or passing a `javascript:` URL must omit Button 2 cleanly without breaking Button 1. (Pinned in Task 5).
5. **Omitted `cwd` (`DEFAULT_WORKSPACE_KEY`) must not scan `process.cwd()`:** `getWorkspaceTechStack()` must strictly skip `DEFAULT_WORKSPACE_KEY` so sessions without `cwd` never pick up the daemon's own working directory manifest. (Pinned in Task 5).

---

### Task 1: Stage 4 Config Types & Env Parsers (`src/types.ts`, `tests/types.test.ts`)

**Files:**
- Modify: `src/types.ts:30-150`
- Modify: `tests/types.test.ts:1-132`

**Interfaces:**
- Consumes: `PluginConfig`, `DEFAULT_CONFIG`, `loadConfigFromEnv` (`src/types.ts`)
- Produces:
  - `export type TechStackIconsSetting = "auto" | boolean`
  - `export type TechStackIconSlot = "small" | "large"`
  - Optional `PluginConfig` fields: `techStackIcons?: TechStackIconsSetting`, `techStackIconSlot?: TechStackIconSlot`, `showBranchUrl?: boolean`, `customButtonLabel?: string`, `customButtonUrl?: string`
  - `DEFAULT_CONFIG` defaults: `techStackIcons: "auto"`, `techStackIconSlot: "small"`, `showBranchUrl: true`
  - `export function parseTechStackIcons(raw: unknown): TechStackIconsSetting | undefined`
  - `export function parseTechStackIconSlot(raw: unknown): TechStackIconSlot | undefined`

- [ ] **Step 1: Write failing tests in `tests/types.test.ts`**

Import `parseTechStackIcons` and `parseTechStackIconSlot` in `tests/types.test.ts`, update the `custom` `assert.deepEqual` expectation (which currently checks only the 5 Stage 3 keys) to include `techStackIcons: "auto"`, `techStackIconSlot: "small"`, and `showBranchUrl: true`, and add a new test block:
```typescript
    it("parses Stage 4 tech stack, branch URL, and custom button env settings with safe fallbacks", () => {
        assert.equal(DEFAULT_CONFIG.techStackIcons, "auto");
        assert.equal(DEFAULT_CONFIG.techStackIconSlot, "small");
        assert.equal(DEFAULT_CONFIG.showBranchUrl, true);

        assert.equal(parseTechStackIcons(" AUTO "), "auto");
        assert.equal(parseTechStackIcons("true"), true);
        assert.equal(parseTechStackIcons("1"), true);
        assert.equal(parseTechStackIcons("false"), false);
        assert.equal(parseTechStackIcons("0"), false);
        assert.equal(parseTechStackIcons(true), true);
        assert.equal(parseTechStackIcons("invalid"), undefined);
        assert.equal(parseTechStackIcons(123), undefined);

        assert.equal(parseTechStackIconSlot(" LARGE "), "large");
        assert.equal(parseTechStackIconSlot("Small"), "small");
        assert.equal(parseTechStackIconSlot("medium"), undefined);
        assert.equal(parseTechStackIconSlot(null), undefined);

        const loaded = loadConfigFromEnv({
            AGY_DISCORD_TECH_STACK_ICONS: "true",
            AGY_DISCORD_TECH_STACK_ICON_SLOT: "large",
            AGY_DISCORD_SHOW_BRANCH_URL: "false",
            AGY_DISCORD_CUSTOM_BUTTON_LABEL: "  Docs  ",
            AGY_DISCORD_CUSTOM_BUTTON_URL: " https://example.com/docs "
        });
        assert.equal(loaded.techStackIcons, true);
        assert.equal(loaded.techStackIconSlot, "large");
        assert.equal(loaded.showBranchUrl, false);
        assert.equal(loaded.customButtonLabel, "Docs");
        assert.equal(loaded.customButtonUrl, "https://example.com/docs");

        const blankCustom = loadConfigFromEnv({
            AGY_DISCORD_TECH_STACK_ICONS: "bad",
            AGY_DISCORD_TECH_STACK_ICON_SLOT: "bad",
            AGY_DISCORD_SHOW_BRANCH_URL: "bad",
            AGY_DISCORD_CUSTOM_BUTTON_LABEL: "   ",
            AGY_DISCORD_CUSTOM_BUTTON_URL: ""
        });
        assert.equal(blankCustom.techStackIcons, "auto");
        assert.equal(blankCustom.techStackIconSlot, "small");
        assert.equal(blankCustom.showBranchUrl, true);
        assert.equal("customButtonLabel" in blankCustom, false);
        assert.equal("customButtonUrl" in blankCustom, false);
    });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/types.test.ts`
Expected: FAIL with missing `parseTechStackIcons` / `parseTechStackIconSlot` exports and missing `DEFAULT_CONFIG` fields.

- [ ] **Step 3: Implement Stage 4 types, defaults, parsers, and `loadConfigFromEnv` updates in `src/types.ts`**

Add `TechStackIconsSetting`, `TechStackIconSlot`, optional fields on `PluginConfig`, defaults on `DEFAULT_CONFIG`, `parseTechStackIcons(raw: unknown)`, `parseTechStackIconSlot(raw: unknown)`, and update `loadConfigFromEnv(env)` (only attaching `customButtonLabel` / `customButtonUrl` properties when trimmed non-empty strings are present so `assert.deepEqual(loadConfigFromEnv({}), DEFAULT_CONFIG)` remains exact).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/types.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/types.ts tests/types.test.ts
git commit -m "feat(types): add Stage 4 tech stack, branch URL, and custom button config types"
```

---

### Task 2: Layered Persistent Config Support (`src/config.ts`, `tests/config.test.ts`)

**Files:**
- Modify: `src/config.ts:1-258`
- Modify: `tests/config.test.ts:1-188`

**Interfaces:**
- Consumes: `parseTechStackIcons`, `parseTechStackIconSlot`, `PluginConfig` (`src/types.ts`)
- Produces:
  - Updated `loadConfigFile(filePath: string): ConfigOverrides` supporting `techStackIcons`, `techStackIconSlot`, `showBranchUrl`, `customButtonLabel`, `customButtonUrl`
  - Updated `parseConfigOverridesFromEnv(env): ConfigOverrides` supporting `AGY_DISCORD_TECH_STACK_ICONS`, `AGY_DISCORD_TECH_STACK_ICON_SLOT`, `AGY_DISCORD_SHOW_BRANCH_URL`, `AGY_DISCORD_CUSTOM_BUTTON_LABEL`, `AGY_DISCORD_CUSTOM_BUTTON_URL`
  - Updated `toWorkspaceOverrides(overrides): Partial<PluginConfig>` propagating all 5 fields

- [ ] **Step 1: Write failing tests in `tests/config.test.ts`**

Add two tests to `tests/config.test.ts`:
```typescript
    it("parses and validates Stage 4 fields in JSON config files without dropping valid siblings", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-stage4-json-"));
        try {
            const validPath = path.join(tmpDir, "valid.json");
            fs.writeFileSync(
                validPath,
                JSON.stringify({
                    techStackIcons: false,
                    techStackIconSlot: "LARGE",
                    showBranchUrl: false,
                    customButtonLabel: "  Project Docs  ",
                    customButtonUrl: " https://docs.example.com "
                }),
                "utf-8"
            );
            assert.deepEqual(loadConfigFile(validPath), {
                techStackIcons: false,
                techStackIconSlot: "large",
                showBranchUrl: false,
                customButtonLabel: "Project Docs",
                customButtonUrl: "https://docs.example.com"
            });

            const partialPath = path.join(tmpDir, "partial.json");
            fs.writeFileSync(
                partialPath,
                JSON.stringify({
                    techStackIcons: "invalid",
                    techStackIconSlot: 42,
                    showBranchUrl: "yes",
                    customButtonLabel: "   ",
                    customButtonUrl: "https://valid.example.com"
                }),
                "utf-8"
            );
            assert.deepEqual(loadConfigFile(partialPath), {
                customButtonUrl: "https://valid.example.com"
            });
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("enforces Env > Workspace > Global > DEFAULT_CONFIG precedence for Stage 4 fields", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-stage4-prec-"));
        try {
            const globalPath = path.join(tmpDir, "global.json");
            const workspaceDir = path.join(tmpDir, "workspace");
            const workspaceConfigPath = getWorkspaceConfigPath(workspaceDir);
            fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });

            fs.writeFileSync(
                globalPath,
                JSON.stringify({
                    techStackIcons: false,
                    techStackIconSlot: "large",
                    showBranchUrl: false,
                    customButtonLabel: "Global Docs",
                    customButtonUrl: "https://global.example.com"
                }),
                "utf-8"
            );
            fs.writeFileSync(
                workspaceConfigPath,
                JSON.stringify({
                    techStackIcons: "auto",
                    showBranchUrl: true,
                    customButtonLabel: "Workspace Docs"
                }),
                "utf-8"
            );

            const daemonLoaded = loadDaemonConfig({
                globalConfigPath: globalPath,
                env: {
                    AGY_DISCORD_TECH_STACK_ICON_SLOT: "small",
                    AGY_DISCORD_CUSTOM_BUTTON_URL: "https://env.example.com",
                    AGY_DISCORD_SHOW_BRANCH_URL: "invalid"
                }
            });

            const effective = resolveWorkspaceConfig({
                baseConfig: daemonLoaded.config,
                cwd: workspaceDir,
                envOverrides: daemonLoaded.envOverrides
            });

            assert.equal(effective.techStackIcons, "auto");
            assert.equal(effective.techStackIconSlot, "small");
            assert.equal(effective.showBranchUrl, true);
            assert.equal(effective.customButtonLabel, "Workspace Docs");
            assert.equal(effective.customButtonUrl, "https://env.example.com");
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/config.test.ts`
Expected: FAIL because `loadConfigFile`, `parseConfigOverridesFromEnv`, and `toWorkspaceOverrides` do not yet handle the 5 Stage 4 properties.

- [ ] **Step 3: Update `src/config.ts` for Stage 4 fields**

Update `loadConfigFile`, `parseConfigOverridesFromEnv`, and `toWorkspaceOverrides` in `src/config.ts` using `parseTechStackIcons`, `parseTechStackIconSlot`, `parseOptionalBoolean`, and trimmed non-empty string checks for `customButtonLabel` / `customButtonUrl`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/config.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/config.ts tests/config.test.ts
git commit -m "feat(config): support Stage 4 fields in JSON config and env overrides"
```

---

### Task 3: Language & Ecosystem Tech Stack Detector (`src/techstack.ts`, `tests/techstack.test.ts`)

**Files:**
- Create: `src/techstack.ts`
- Create: `tests/techstack.test.ts`

**Interfaces:**
- Consumes: `isSensitiveFilename` (`src/sanitizer.ts`), `DEFAULT_CONFIG`, `PluginConfig`, `PrivacyProfile` (`src/types.ts`)
- Produces:
  - `export interface TechStackInfo { assetKey: string; label: string }`
  - `export const TECH_STACK_ASSETS: ReadonlyArray<TechStackInfo>`
  - `export function extractToolFilePath(args?: Record<string, unknown>): string | undefined`
  - `export function detectTechStackFromFilePath(filePath: string | undefined): TechStackInfo | undefined`
  - `export function detectWorkspaceTechStack(cwd: string | undefined): TechStackInfo | undefined`
  - `export function shouldUseTechStackIcons(config: Pick<PluginConfig, "clientId" | "techStackIcons">, profile: PrivacyProfile): boolean`

- [ ] **Step 1: Write failing tests in `tests/techstack.test.ts`**

Create `tests/techstack.test.ts` covering:
- `extractToolFilePath` for `Path`, `path`, `filePath`, `file_path`, blank/non-string values.
- `detectTechStackFromFilePath` for extensions across the 24 curated stacks (`.ts`, `.tsx`, `.js`, `.py`, `.rs`, `.go`, `.java`, `.kt`, `.dart`, `.cs`, `.cpp`, `.c` -> `{ assetKey: "c_lang", label: "C Language" }`, `.h` -> `c_lang`, `.rb`, `.php`, `.swift`, `.html`, `.css`, `.scss`, `.vue`, `.svelte`, `.json`, `.yaml`, `.md`, `.sh`, `.ps1`, `.sql`), special basenames (`Dockerfile`, `Dockerfile.prod`, `docker-compose.yml`, `compose.yaml`), case-insensitivity, and sensitive files (`.env`, `.env.local`, `id_rsa`, `cert.pem`, `secrets.json`, `credentials.yaml`) returning `undefined`.
- `TECH_STACK_ASSETS` invariant: every entry has unique `assetKey` matching `/^[a-z0-9_]{2,32}$/` and `label` length between 2 and 128 chars.
- `detectWorkspaceTechStack` manifest priority (`Cargo.toml` > `package.json`, `tsconfig.json` > `package.json`, `pyproject.toml`, `go.mod`, `pubspec.yaml`, `build.gradle.kts` -> `kotlin`, `pom.xml` -> `java`, `Dockerfile`) using temp dirs, plus empty/non-existent directory safety.
- `shouldUseTechStackIcons` across `"stealth"` (always `false`), `"balanced"`/`"showcase"` with `"auto"` + default `clientId` (`true`), `"auto"` + custom `clientId` (`false`), explicit `true` + custom `clientId` (`true`), and explicit `false` + default `clientId` (`false`).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/techstack.test.ts`
Expected: FAIL with module not found `../src/techstack`.

- [ ] **Step 3: Implement `src/techstack.ts`**

Implement `TechStackInfo`, `TECH_STACK_ASSETS`, extension/basename maps (including `.c`/`.h` -> `{ assetKey: "c_lang", label: "C Language" }`), `extractToolFilePath()`, `detectTechStackFromFilePath()`, `detectWorkspaceTechStack()` (ordered manifest list with `fs.existsSync` wrapped in `try/catch`), and `shouldUseTechStackIcons()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/techstack.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/techstack.ts tests/techstack.test.ts
git commit -m "feat(techstack): add language and workspace manifest detector"
```

---

### Task 4: Upstream-Aware Smart Git Branch URL (`src/git.ts`, `tests/git.test.ts`)

**Files:**
- Modify: `src/git.ts:1-96`
- Modify: `tests/git.test.ts:1-64`

**Interfaces:**
- Consumes: `sanitizeGitUrl`, `validateRpcButtonUrl` (`src/sanitizer.ts`)
- Produces:
  - `GitInfo.hasUpstream?: boolean` populated by `getGitInfo()`
  - `export function buildBranchUrl(remoteUrl?: string, branch?: string, hasUpstream?: boolean): string | undefined`

- [ ] **Step 1: Write failing tests in `tests/git.test.ts`**

Import `buildBranchUrl` in `tests/git.test.ts` and add unit + temp-repo integration tests:
```typescript
    it("builds host-aware branch URLs only when upstream tracking exists and URL is valid <= 512 chars", () => {
        assert.equal(
            buildBranchUrl("https://github.com/org/repo", "main", true),
            "https://github.com/org/repo/tree/main"
        );
        assert.equal(
            buildBranchUrl("https://github.com/org/repo", "feat/issue#42 space%test", true),
            "https://github.com/org/repo/tree/feat/issue%2342%20space%25test"
        );
        assert.equal(
            buildBranchUrl("https://gitlab.com/group/sub/repo", "feat/stage4", true),
            "https://gitlab.com/group/sub/repo/-/tree/feat/stage4"
        );
        assert.equal(
            buildBranchUrl("https://bitbucket.org/team/repo", "develop", true),
            "https://bitbucket.org/team/repo/src/develop"
        );
        // Unknown host -> undefined (caller falls back to root)
        assert.equal(buildBranchUrl("https://git.internal.corp/org/repo", "main", true), undefined);
        // No upstream or missing inputs -> undefined
        assert.equal(buildBranchUrl("https://github.com/org/repo", "local-only", false), undefined);
        assert.equal(buildBranchUrl("https://github.com/org/repo", undefined, true), undefined);
        assert.equal(buildBranchUrl("ssh://github.com/org/repo", "main", true), undefined);
        // > 512 chars -> undefined
        assert.equal(buildBranchUrl("https://github.com/org/repo", "a".repeat(500), true), undefined);
    });

    it("detects hasUpstream false for local-only branches and true when tracking a remote upstream", async () => {
        const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "git-upstream-test-"));
        try {
            const bareRemote = path.join(tmpBase, "remote.git");
            const workDir = path.join(tmpBase, "work");
            fs.mkdirSync(bareRemote);
            fs.mkdirSync(workDir);

            execFileSync("git", ["init", "--bare"], { cwd: bareRemote, stdio: "ignore" });
            execFileSync("git", ["init"], { cwd: workDir, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workDir, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test User"], { cwd: workDir, stdio: "ignore" });
            fs.writeFileSync(path.join(workDir, "README.md"), "# Test");
            execFileSync("git", ["add", "."], { cwd: workDir, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "init"], { cwd: workDir, stdio: "ignore" });
            execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: workDir, stdio: "ignore" });

            const localOnly = await getGitInfo(workDir);
            assert.equal(localOnly.hasUpstream, false);

            const branch = localOnly.branch!;
            execFileSync("git", ["push", "-u", "origin", branch], { cwd: workDir, stdio: "ignore" });
            const pushed = await getGitInfo(workDir);
            assert.equal(pushed.hasUpstream, true);
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true });
        }
    });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/git.test.ts`
Expected: FAIL with missing `buildBranchUrl` export and `hasUpstream` undefined.

- [ ] **Step 3: Implement `hasUpstream` in `getGitInfo()` and `buildBranchUrl()` in `src/git.ts`**

Add `hasUpstream?: boolean` to `GitInfo`, add `execGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], dirPath)` to the `Promise.all` in `getGitInfo()`, set `info.hasUpstream = Boolean(upstreamRaw)`, and export `buildBranchUrl(remoteUrl?: string, branch?: string, hasUpstream?: boolean): string | undefined` using `new URL`, host routing (`github` / `gitlab` / `bitbucket`), per-segment `encodeURIComponent`, and `validateRpcButtonUrl()`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/git.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/git.ts tests/git.test.ts
git commit -m "feat(git): detect upstream tracking and build smart branch URLs"
```

---

### Task 5: State Machine Tech Stack Icons & Dual Interactive Buttons (`src/state.ts`, `tests/state.test.ts`)

**Files:**
- Modify: `src/state.ts:1-665`
- Modify: `tests/state.test.ts:1-643`

**Interfaces:**
- Consumes:
  - `extractToolFilePath`, `detectTechStackFromFilePath`, `detectWorkspaceTechStack`, `shouldUseTechStackIcons`, `type TechStackInfo` (`src/techstack.ts`)
  - `buildBranchUrl` (`src/git.ts`)
  - `isSensitiveFilename`, `mapToolToAction`, `truncateRpcText`, `validateRpcButtonUrl` (`src/sanitizer.ts`)
- Produces:
  - `PresenceStateMachineOptions.techStackCacheTtlMs?: number` (default `30_000`)
  - Tech stack rendering in `small` or `large` slot + dual buttons (`View Branch` / `View Repository` + Companion button) in `PresenceStateMachine.buildActivity()`

- [ ] **Step 1: Write failing tests in `tests/state.test.ts`**

Add tests in `tests/state.test.ts` covering:
1. **Tech stack in `small` slot (default):** editing `src/app.ts` sets `smallImageKey: "typescript"`, `smallImageText: "TypeScript"`, `largeImageKey: "antigravity"`; in `THINKING` reverts `smallImageKey` to `"brain"`.
2. **Workspace manifest fallback + sensitive file suppression:** inside a temp dir with `tsconfig.json`, `run_command` falls back to `"typescript"` / `"TypeScript"`, **whereas** `read_file` on `.env` or `id_rsa` suppresses workspace fallback and emits `smallImageKey: "gear"`, `smallImageText: "Executing tool"`, `largeImageKey: "antigravity"`.
3. **`DEFAULT_WORKSPACE_KEY` isolation:** omitting `cwd` on `run_command` / `PreInvocation` never scans `process.cwd()` (so `smallImageKey` stays `"gear"` / `"brain"` and `largeImageKey` stays `"antigravity"` even with `techStackIconSlot: "large"`).
4. **Custom `clientId` `"auto"` fallback vs `true` override + `stealth` suppression:** custom `clientId` with default `"auto"` falls back to `"gear"`/`"Executing tool"`; setting `techStackIcons: true` re-enables `"typescript"`; `privacyProfile: "stealth"` suppresses all tech stack icons and buttons.
5. **`techStackIconSlot: "large"`:** sets `largeImageKey: "rust"`, `largeImageText: "Rust — Antigravity"` and keeps `smallImageKey: "gear"` / `"brain"` / `"hourglass"`, reverting `largeImageKey` to `"antigravity"` on `IDLE`.
6. **Dual Interactive Buttons & Branch URL:**
   - Git repo with `hasUpstream` true (`git push -u` to temp bare remote) emits `{ label: "View Branch", url: "https://.../tree/..." }` when `showBranchUrl` is true, and `{ label: "View Repository", url: "https://..." }` when `showBranchUrl: false` or branch is local-only.
   - Configured Button 2 (`customButtonLabel` + `customButtonUrl`) appears alongside Button 1 (2 buttons total), and appears alone when `showRepoButton: false` or in a non-git workspace.
   - `customButtonLabel` > 32 chars is truncated cleanly; partial Button 2 (missing label, 1-char label `"X"`, or `javascript:` URL) is omitted without breaking Button 1; `stealth` hides all buttons.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test tests/state.test.ts`
Expected: FAIL on missing tech stack icons and dual-button / branch URL assertions.

- [ ] **Step 3: Integrate tech stack detection and dual buttons into `src/state.ts`**

Update `PresenceStateMachineOptions`, `WorkspaceContext` (`workspaceTechStack?: TechStackInfo; lastTechStackFetchTime: number`), add `getWorkspaceTechStack(workspace, now)` (strictly skipping `DEFAULT_WORKSPACE_KEY` with `techStackCacheTtlMs` default `30_000`), update `buildActivity()` for `small`/`large` slot placement + sensitive-file suppression, and update `getButtons()` for Button 1 (`buildBranchUrl` fallback to root) + independent Button 2 (capped at 2 buttons, hidden in `stealth`).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test tests/state.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/state.ts tests/state.test.ts
git commit -m "feat(state): integrate tech stack icons and dual interactive buttons"
```

---

### Task 6: Documentation, Asset Portal Checklist & Bundle Rebuild (`README.md`, `bin/daemon.js`, `bin/dispatch.js`)

**Files:**
- Modify: `README.md:85-187`
- Rebuild: `bin/daemon.js`, `bin/dispatch.js`

- [ ] **Step 1: Update `README.md` for Stage 4**

Update `README.md`:
- Add the 5 new environment variables (`AGY_DISCORD_TECH_STACK_ICONS`, `AGY_DISCORD_TECH_STACK_ICON_SLOT`, `AGY_DISCORD_SHOW_BRANCH_URL`, `AGY_DISCORD_CUSTOM_BUTTON_LABEL`, `AGY_DISCORD_CUSTOM_BUTTON_URL`) to the `Environment Variables` table.
- Update the `Persistent JSON Configuration` example JSON and note that all 5 new fields can be overridden at both Global and Workspace (`.agents/discord-rpc.json`) levels.
- Expand `Custom AGY_DISCORD_CLIENT_ID Asset Checklist` with the 24 **Optional Tech Stack Asset Keys** (including `c_lang` for `.c`/`.h`) and document that `techStackIcons: "auto"` disables tech stack icons automatically for custom `clientId` unless `techStackIcons: true` is explicitly configured.
- Retain and update the Discord Desktop self-click caveat note to cover both Git (`View Repository` / `View Branch`) and custom companion buttons.

- [ ] **Step 2: Typecheck, rebuild bundles, and run the full test suite**

Run:
```bash
npx tsc --noEmit
npm run build
npm test
```
Expected:
- `npx tsc --noEmit` exits 0 with zero errors.
- `npm run build` outputs fresh `bin/daemon.js` and `bin/dispatch.js`.
- `npm test` exits 0 with all test files and test cases passing.

- [ ] **Step 3: Commit**

```bash
git add README.md bin/daemon.js bin/dispatch.js
git commit -m "docs(readme): document Stage 4 tech stack assets and dual buttons; rebuild bundles"
```
