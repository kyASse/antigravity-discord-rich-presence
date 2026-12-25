import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    CONFIG_SCHEMA,
    ConfigFingerprintTracker,
    GLOBAL_PLUGIN_OVERRIDE_KEYS,
    GlobalConfigWatcher,
    WORKSPACE_OVERRIDE_KEYS,
    computeConfigFingerprint,
    getGlobalConfigPath,
    getWorkspaceConfigPath,
    loadConfigFile,
    loadConfigFileStrict,
    parseConfigObject,
    parseConfigOverridesFromEnv,
    toPluginOverrides,
    toWorkspaceOverrides,
    loadDaemonConfig,
    resolveWorkspaceConfig,
    writeGlobalConfigAtomic,
    writeWorkspaceConfigAtomic
} from "../src/config";
import { DEFAULT_CONFIG, DEFAULT_SUBAGENT_TTL_MS, type PluginConfig } from "../src/types";

async function waitForCondition(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) {
            throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

describe("Persistent Config Loader", () => {
    it("resolves canonical global and workspace config file paths", () => {
        assert.equal(
            getGlobalConfigPath("/home/alice"),
            path.join("/home/alice", ".gemini", "antigravity-discord-rpc.json")
        );
        assert.equal(
            getWorkspaceConfigPath("/projects/my-app"),
            path.join(path.resolve("/projects/my-app"), ".agents", "discord-rpc.json")
        );
    });

    it("returns empty overrides safely for missing, non-object, or malformed JSON files", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-loader-test-"));
        try {
            assert.deepEqual(loadConfigFile(path.join(tmpDir, "missing.json")), {});
            assert.deepEqual(loadConfigFile(tmpDir), {});

            const malformedPath = path.join(tmpDir, "malformed.json");
            fs.writeFileSync(malformedPath, "{ invalid json", "utf-8");
            assert.deepEqual(loadConfigFile(malformedPath), {});

            const arrayPath = path.join(tmpDir, "array.json");
            fs.writeFileSync(arrayPath, "[1, 2, 3]", "utf-8");
            assert.deepEqual(loadConfigFile(arrayPath), {});

            const nullPath = path.join(tmpDir, "null.json");
            fs.writeFileSync(nullPath, "null", "utf-8");
            assert.deepEqual(loadConfigFile(nullPath), {});

            const bomPath = path.join(tmpDir, "bom.json");
            fs.writeFileSync(bomPath, "\uFEFF" + JSON.stringify({ privacyProfile: "stealth" }), "utf-8");
            assert.deepEqual(loadConfigFile(bomPath), { privacyProfile: "stealth", privacyMode: true });
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("validates individual JSON fields without discarding valid sibling fields", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-partial-test-"));
        try {
            const partialPath = path.join(tmpDir, "partial.json");
            fs.writeFileSync(
                partialPath,
                JSON.stringify({
                    clientId: "   ",
                    privacyProfile: "invalid",
                    idleTimeoutSeconds: -10,
                    showRepoButton: false,
                    watchdogTimeoutSeconds: 0,
                    subagentTtlSeconds: "120"
                }),
                "utf-8"
            );

            assert.deepEqual(loadConfigFile(partialPath), {
                showRepoButton: false
            });
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("enforces Env > Workspace > Global > DEFAULT_CONFIG precedence and daemon vs workspace scope", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-precedence-test-"));
        try {
            const globalPath = path.join(tmpDir, "global.json");
            const workspaceDir = path.join(tmpDir, "workspace");
            const workspaceConfigPath = getWorkspaceConfigPath(workspaceDir);
            fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });

            fs.writeFileSync(
                globalPath,
                JSON.stringify({
                    clientId: "111222333",
                    privacyProfile: "stealth",
                    showRepoButton: false,
                    idleTimeoutSeconds: 200,
                    watchdogTimeoutSeconds: 900,
                    subagentTtlSeconds: 120
                }),
                "utf-8"
            );

            fs.writeFileSync(
                workspaceConfigPath,
                JSON.stringify({
                    clientId: "999-ignored-at-workspace",
                    privacyProfile: "showcase",
                    idleTimeoutSeconds: 45,
                    watchdogTimeoutSeconds: 5,
                    subagentTtlSeconds: 5
                }),
                "utf-8"
            );

            // Unset or invalid env vars must not clobber JSON values
            const invalidEnv = {
                AGY_DISCORD_PRIVACY_PROFILE: "bogus",
                AGY_DISCORD_IDLE_TIMEOUT: "abc",
                AGY_DISCORD_WATCHDOG_TIMEOUT: "-5",
                AGY_DISCORD_SUBAGENT_TTL: "invalid"
            };
            const daemonLoaded = loadDaemonConfig({ env: invalidEnv, globalConfigPath: globalPath });
            assert.equal(daemonLoaded.config.clientId, "111222333");
            assert.equal(daemonLoaded.config.privacyProfile, "stealth");
            assert.equal(daemonLoaded.config.privacyMode, true);
            assert.equal(daemonLoaded.config.showRepoButton, false);
            assert.equal(daemonLoaded.config.idleTimeoutSeconds, 200);
            assert.equal(daemonLoaded.watchdogMs, 900_000);
            assert.equal(daemonLoaded.subagentTtlMs, 120_000);

            const wsResolved = resolveWorkspaceConfig({
                baseConfig: { ...DEFAULT_CONFIG, ...daemonLoaded.globalConfig },
                cwd: workspaceDir,
                envOverrides: daemonLoaded.envOverrides
            });
            assert.equal(wsResolved.clientId, "111222333");
            assert.equal(wsResolved.privacyProfile, "showcase");
            assert.equal(wsResolved.privacyMode, false);
            assert.equal(wsResolved.showRepoButton, false);
            assert.equal(wsResolved.idleTimeoutSeconds, 45);

            // Explicit env overrides workspace showcase back to stealth via legacy AGY_DISCORD_PRIVACY_MODE
            const envOverridesLegacy = toWorkspaceOverrides(
                parseConfigOverridesFromEnv({ AGY_DISCORD_PRIVACY_MODE: "true" })
            );
            const wsWithLegacyEnv = resolveWorkspaceConfig({
                baseConfig: { ...DEFAULT_CONFIG, ...daemonLoaded.globalConfig },
                cwd: workspaceDir,
                envOverrides: envOverridesLegacy
            });
            assert.equal(wsWithLegacyEnv.privacyProfile, "stealth");
            assert.equal(wsWithLegacyEnv.privacyMode, true);

            // Explicit AGY_DISCORD_PRIVACY_PROFILE=showcase overrides global stealth & legacy env
            const daemonWithEnvProfile = loadDaemonConfig({
                env: {
                    AGY_DISCORD_PRIVACY_PROFILE: "showcase",
                    AGY_DISCORD_WATCHDOG_TIMEOUT: "300",
                    AGY_DISCORD_SUBAGENT_TTL: "30"
                },
                globalConfigPath: globalPath
            });
            assert.equal(daemonWithEnvProfile.config.privacyProfile, "showcase");
            assert.equal(daemonWithEnvProfile.config.privacyMode, false);
            assert.equal(daemonWithEnvProfile.watchdogMs, 300_000);
            assert.equal(daemonWithEnvProfile.subagentTtlMs, 30_000);

            // Workspace privacyMode: false overrides global stealth to balanced
            fs.writeFileSync(workspaceConfigPath, JSON.stringify({ privacyMode: false }), "utf-8");
            const wsResetFromGlobalStealth = resolveWorkspaceConfig({
                baseConfig: { ...DEFAULT_CONFIG, ...daemonLoaded.globalConfig },
                cwd: workspaceDir,
                envOverrides: {}
            });
            assert.equal(wsResetFromGlobalStealth.privacyProfile, "balanced");
            assert.equal(wsResetFromGlobalStealth.privacyMode, false);

            // Missing global config falls back cleanly to defaults
            const missingDaemon = loadDaemonConfig({
                env: {},
                globalConfigPath: path.join(tmpDir, "does-not-exist.json")
            });
            assert.deepEqual(missingDaemon.config, DEFAULT_CONFIG);
            assert.equal(missingDaemon.watchdogMs, 1_800_000);
            assert.equal(missingDaemon.subagentTtlMs, DEFAULT_SUBAGENT_TTL_MS);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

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

    it("parses Stage 5 webhookUrl and notifyMinSeconds in JSON config without dropping valid siblings", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-stage5-json-"));
        try {
            const validPath = path.join(tmpDir, "valid.json");
            fs.writeFileSync(
                validPath,
                JSON.stringify({
                    webhookUrl: "  https://discord.com/api/webhooks/111/secret  ",
                    notifyMinSeconds: 240
                }),
                "utf-8"
            );
            assert.deepEqual(loadConfigFile(validPath), {
                webhookUrl: "https://discord.com/api/webhooks/111/secret",
                notifyMinSeconds: 240
            });

            const partialPath = path.join(tmpDir, "partial.json");
            fs.writeFileSync(
                partialPath,
                JSON.stringify({
                    webhookUrl: "   ",
                    notifyMinSeconds: -10,
                    idleTimeoutSeconds: 120
                }),
                "utf-8"
            );
            assert.deepEqual(loadConfigFile(partialPath), {
                idleTimeoutSeconds: 120
            });
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("enforces Env > Workspace > Global > Default for notifyMinSeconds and strips webhookUrl from workspace config", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-stage5-prec-"));
        try {
            const globalPath = path.join(tmpDir, "global.json");
            const workspaceDir = path.join(tmpDir, "workspace");
            const workspaceConfigPath = getWorkspaceConfigPath(workspaceDir);
            fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });

            fs.writeFileSync(
                globalPath,
                JSON.stringify({
                    webhookUrl: "https://discord.com/api/webhooks/111/global-token",
                    notifyMinSeconds: 300
                }),
                "utf-8"
            );
            fs.writeFileSync(
                workspaceConfigPath,
                JSON.stringify({
                    webhookUrl: "https://discord.com/api/webhooks/999/injected-workspace-token",
                    notifyMinSeconds: 60
                }),
                "utf-8"
            );

            const fromGlobalAndWorkspace = loadDaemonConfig({
                globalConfigPath: globalPath,
                env: {}
            });
            const resolvedWs = resolveWorkspaceConfig({
                baseConfig: fromGlobalAndWorkspace.config,
                cwd: workspaceDir,
                envOverrides: fromGlobalAndWorkspace.envOverrides
            });
            assert.equal(resolvedWs.webhookUrl, "https://discord.com/api/webhooks/111/global-token");
            assert.equal(resolvedWs.notifyMinSeconds, 60);

            const envOverridesAll = loadDaemonConfig({
                globalConfigPath: globalPath,
                env: {
                    AGY_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/222/env-token",
                    AGY_DISCORD_NOTIFY_MIN_SECONDS: "90"
                }
            });
            const resolvedEnv = resolveWorkspaceConfig({
                baseConfig: envOverridesAll.config,
                cwd: workspaceDir,
                envOverrides: envOverridesAll.envOverrides
            });
            assert.equal(resolvedEnv.webhookUrl, "https://discord.com/api/webhooks/222/env-token");
            assert.equal(resolvedEnv.notifyMinSeconds, 90);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("derives SSOT schema keys and enforces global-only scope for logEnabled", () => {
        const schemaKeys = Object.keys(CONFIG_SCHEMA);
        assert.equal(schemaKeys.length, 15);
        assert.equal(CONFIG_SCHEMA.logEnabled.scope, "global");
        assert.equal(CONFIG_SCHEMA.clientId.scope, "daemon");
        assert.equal(CONFIG_SCHEMA.privacyProfile.scope, "workspace");

        assert.equal(WORKSPACE_OVERRIDE_KEYS.includes("logEnabled" as never), false);
        assert.equal(WORKSPACE_OVERRIDE_KEYS.includes("webhookUrl" as never), false);
        assert.equal(WORKSPACE_OVERRIDE_KEYS.includes("clientId" as never), false);
        assert.equal(WORKSPACE_OVERRIDE_KEYS.length, 10);

        assert.equal(GLOBAL_PLUGIN_OVERRIDE_KEYS.includes("logEnabled"), true);
        assert.equal(GLOBAL_PLUGIN_OVERRIDE_KEYS.includes("webhookUrl"), true);
        assert.equal(GLOBAL_PLUGIN_OVERRIDE_KEYS.includes("clientId"), true);
        assert.equal(GLOBAL_PLUGIN_OVERRIDE_KEYS.includes("watchdogTimeoutSeconds" as never), false);
        assert.equal(GLOBAL_PLUGIN_OVERRIDE_KEYS.includes("subagentTtlSeconds" as never), false);
        assert.equal(GLOBAL_PLUGIN_OVERRIDE_KEYS.length, 13);

        assert.deepEqual(
            toWorkspaceOverrides({ logEnabled: false, clientId: "123", privacyProfile: "showcase" }),
            { privacyProfile: "showcase" }
        );
        assert.deepEqual(
            toPluginOverrides({
                logEnabled: false,
                clientId: "123",
                watchdogTimeoutSeconds: 900,
                privacyProfile: "showcase"
            }),
            { logEnabled: false, clientId: "123", privacyProfile: "showcase" }
        );

        assert.deepEqual(
            parseConfigObject({ logEnabled: false, privacyProfile: "stealth", unknownKey: "ignored" }),
            { logEnabled: false, privacyProfile: "stealth", privacyMode: true }
        );
        assert.deepEqual(parseConfigObject({ logEnabled: "false" }), {});

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-log-enabled-"));
        try {
            const globalPath = path.join(tmpDir, "global.json");
            const workspaceDir = path.join(tmpDir, "workspace");
            const workspaceConfigPath = getWorkspaceConfigPath(workspaceDir);
            fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });

            fs.writeFileSync(globalPath, JSON.stringify({ logEnabled: false }), "utf-8");
            fs.writeFileSync(workspaceConfigPath, JSON.stringify({ logEnabled: true }), "utf-8");

            const loadedGlobal = loadDaemonConfig({ globalConfigPath: globalPath, env: {} });
            assert.equal(loadedGlobal.config.logEnabled, false);
            assert.equal(loadedGlobal.globalConfig.logEnabled, false);

            const loadedEnvOverride = loadDaemonConfig({
                globalConfigPath: globalPath,
                env: { AGY_DISCORD_LOG_ENABLED: "1" }
            });
            assert.equal(loadedEnvOverride.config.logEnabled, true);
            assert.equal(loadedEnvOverride.envOverrides.logEnabled, true);

            // Workspace config must not override global logEnabled
            fs.writeFileSync(globalPath, JSON.stringify({ logEnabled: true }), "utf-8");
            fs.writeFileSync(workspaceConfigPath, JSON.stringify({ logEnabled: false }), "utf-8");
            const baseGlobalTrue = loadDaemonConfig({ globalConfigPath: globalPath, env: {} });
            const resolvedWs = resolveWorkspaceConfig({
                baseConfig: baseGlobalTrue.config,
                cwd: workspaceDir,
                envOverrides: baseGlobalTrue.envOverrides
            });
            assert.equal(resolvedWs.logEnabled, true);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("loadConfigFileStrict distinguishes missing files from malformed JSON and non-objects", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-strict-test-"));
        try {
            assert.deepEqual(loadConfigFileStrict(path.join(tmpDir, "missing.json")), {
                ok: false,
                missing: true,
                overrides: {}
            });

            const emptyPath = path.join(tmpDir, "empty.json");
            fs.writeFileSync(emptyPath, "", "utf-8");
            assert.deepEqual(loadConfigFileStrict(emptyPath), { ok: false, overrides: {} });

            const badPath = path.join(tmpDir, "bad.json");
            fs.writeFileSync(badPath, "{bad", "utf-8");
            assert.deepEqual(loadConfigFileStrict(badPath), { ok: false, overrides: {} });

            const arrayPath = path.join(tmpDir, "arr.json");
            fs.writeFileSync(arrayPath, "[1, 2]", "utf-8");
            assert.deepEqual(loadConfigFileStrict(arrayPath), { ok: false, overrides: {} });

            const validPath = path.join(tmpDir, "valid.json");
            fs.writeFileSync(validPath, JSON.stringify({ logEnabled: false, idleTimeoutSeconds: 45 }), "utf-8");
            assert.deepEqual(loadConfigFileStrict(validPath), {
                ok: true,
                overrides: { logEnabled: false, idleTimeoutSeconds: 45 }
            });
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("computes key-order-invariant canonical SHA-256 config fingerprints and tracks changes", () => {
        const hash1 = computeConfigFingerprint({ a: 1, b: { x: 2, y: 3 } });
        const hash2 = computeConfigFingerprint({ b: { y: 3, x: 2 }, a: 1 });
        const hashFromRaw = computeConfigFingerprint('{"b":{"y":3,"x":2},"a":1}');

        assert.match(hash1, /^[a-f0-9]{64}$/);
        assert.equal(hash1, hash2);
        assert.equal(hash1, hashFromRaw);

        const arrHash1 = computeConfigFingerprint({ list: [{ z: 1, a: 2 }, { y: 3, b: 4 }] });
        const arrHash2 = computeConfigFingerprint({ list: [{ a: 2, z: 1 }, { b: 4, y: 3 }] });
        assert.equal(arrHash1, arrHash2);

        assert.equal(computeConfigFingerprint(""), "");
        assert.equal(computeConfigFingerprint("   "), "");
        assert.equal(computeConfigFingerprint("{bad"), "");
        assert.equal(computeConfigFingerprint(null), "");
        assert.equal(computeConfigFingerprint(undefined), "");

        const tracker = new ConfigFingerprintTracker({ privacyProfile: "balanced" });
        assert.equal(tracker.checkAndUpdate({ privacyProfile: "balanced" }).changed, false);
        assert.equal(tracker.checkAndUpdate("{bad").changed, false);
        assert.equal(tracker.checkAndUpdate({ privacyProfile: "stealth" }).changed, true);
        assert.equal(tracker.checkAndUpdate({ privacyProfile: "stealth" }).changed, false);

        tracker.markSelfWrite({ privacyProfile: "showcase" });
        const selfRes = tracker.checkAndUpdate({ privacyProfile: "showcase" });
        assert.equal(selfRes.changed, false);
        assert.equal(selfRes.isSelfWrite, true);
    });

    it("GlobalConfigWatcher emits onChange on create/update, deduplicates canonical saves, preserves config on malformed JSON, and emits {} on delete", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-watcher-test-"));
        const globalPath = path.join(tmpDir, "antigravity-discord-rpc.json");
        const changes: Array<Partial<PluginConfig>> = [];
        const warnings: string[] = [];

        const watcher = new GlobalConfigWatcher({
            globalConfigPath: globalPath,
            debounceMs: 50,
            onChange: (cfg) => changes.push(cfg),
            onWarning: (msg) => warnings.push(msg)
        });

        try {
            watcher.start();

            // 1. Create file -> emits onChange
            fs.writeFileSync(globalPath, JSON.stringify({ privacyProfile: "stealth", showRepoButton: false }), "utf-8");
            await waitForCondition(() => changes.length === 1);
            assert.deepEqual(changes[0], {
                privacyProfile: "stealth",
                privacyMode: true,
                showRepoButton: false
            });

            // 2. Re-save with reordered keys & identical effective config -> suppressed
            fs.writeFileSync(globalPath, JSON.stringify({ showRepoButton: false, privacyProfile: "stealth" }), "utf-8");
            await new Promise((resolve) => setTimeout(resolve, 180));
            assert.equal(changes.length, 1);

            // 3. Review Focus #1: overwrite with malformed/truncated JSON -> warning, no onChange
            fs.writeFileSync(globalPath, "{bad", "utf-8");
            await waitForCondition(() => warnings.length >= 1);
            await new Promise((resolve) => setTimeout(resolve, 120));
            assert.equal(changes.length, 1);

            // Empty truncated file -> warning, no onChange
            const warningsBeforeEmpty = warnings.length;
            fs.writeFileSync(globalPath, "", "utf-8");
            await waitForCondition(() => warnings.length > warningsBeforeEmpty);
            await new Promise((resolve) => setTimeout(resolve, 120));
            assert.equal(changes.length, 1);

            // 4. Subsequent valid changed JSON -> resumes emitting onChange
            fs.writeFileSync(globalPath, JSON.stringify({ privacyProfile: "showcase", logEnabled: false }), "utf-8");
            await waitForCondition(() => changes.length === 2);
            assert.deepEqual(changes[1], {
                privacyProfile: "showcase",
                privacyMode: false,
                logEnabled: false
            });

            // 5. Delete file -> emits onChange({})
            fs.unlinkSync(globalPath);
            await waitForCondition(() => changes.length === 3);
            assert.deepEqual(changes[2], {});
        } finally {
            watcher.stop();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("GlobalConfigWatcher degrades safely when parent directory does not exist", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-watcher-missing-dir-"));
        try {
            const missingParentConfig = path.join(tmpDir, "nonexistent-dir", "antigravity-discord-rpc.json");
            const watcher = new GlobalConfigWatcher({
                globalConfigPath: missingParentConfig,
                onChange: () => {}
            });
            assert.doesNotThrow(() => watcher.start());
            assert.doesNotThrow(() => watcher.stop());
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("writeGlobalConfigAtomic preserves existing keys including webhookUrl, applies removeKeys, normalizes privacy coupling, and writes 0o600", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-write-global-"));
        try {
            const globalPath = path.join(tmpDir, "nested", "antigravity-discord-rpc.json");

            // Treats ENOENT as {}
            const first = writeGlobalConfigAtomic(globalPath, {
                webhookUrl: "https://discord.com/api/webhooks/111/keep-me",
                logEnabled: false,
                privacyProfile: "stealth",
                idleTimeoutSeconds: 120,
                watchdogTimeoutSeconds: 900,
                subagentTtlSeconds: 120,
                unknownKey: "ignored"
            } as any);

            assert.equal(first.webhookUrl, "https://discord.com/api/webhooks/111/keep-me");
            assert.equal(first.logEnabled, false);
            assert.equal(first.privacyProfile, "stealth");
            assert.equal(first.privacyMode, true);
            assert.equal(first.idleTimeoutSeconds, 120);
            assert.equal("watchdogTimeoutSeconds" in first, false);
            assert.equal("subagentTtlSeconds" in first, false);
            assert.equal("unknownKey" in first, false);

            const rawFirst = fs.readFileSync(globalPath, "utf8");
            assert.ok(rawFirst.endsWith("\n"));
            if (process.platform !== "win32") {
                assert.equal(fs.statSync(globalPath).mode & 0o777, 0o600);
            }
            const parsedFirst = JSON.parse(rawFirst);
            assert.equal(parsedFirst.watchdogTimeoutSeconds, 900);
            assert.equal(parsedFirst.subagentTtlSeconds, 120);
            assert.equal(parsedFirst.privacyMode, true);
            assert.equal("unknownKey" in parsedFirst, false);

            // Editing unrelated field preserves webhookUrl & daemon-only keys
            const second = writeGlobalConfigAtomic(globalPath, {
                privacyProfile: "showcase"
            });
            assert.equal(second.webhookUrl, "https://discord.com/api/webhooks/111/keep-me");
            assert.equal(second.privacyProfile, "showcase");
            assert.equal(second.privacyMode, false);
            const parsedSecond = JSON.parse(fs.readFileSync(globalPath, "utf8"));
            assert.equal(parsedSecond.webhookUrl, "https://discord.com/api/webhooks/111/keep-me");
            assert.equal(parsedSecond.privacyMode, false);
            assert.equal(parsedSecond.watchdogTimeoutSeconds, 900);

            // privacyProfile: "balanced" sets privacyMode: false; privacyMode: true sets privacyProfile: "stealth"
            writeGlobalConfigAtomic(globalPath, { privacyMode: true });
            let parsed = JSON.parse(fs.readFileSync(globalPath, "utf8"));
            assert.equal(parsed.privacyProfile, "stealth");
            assert.equal(parsed.privacyMode, true);

            writeGlobalConfigAtomic(globalPath, { privacyProfile: "balanced" });
            parsed = JSON.parse(fs.readFileSync(globalPath, "utf8"));
            assert.equal(parsed.privacyProfile, "balanced");
            assert.equal(parsed.privacyMode, false);

            writeGlobalConfigAtomic(globalPath, { privacyMode: false });
            parsed = JSON.parse(fs.readFileSync(globalPath, "utf8"));
            assert.equal(parsed.privacyProfile, "balanced");
            assert.equal(parsed.privacyMode, false);

            // Explicit removeKeys deletes webhookUrl cleanly
            const afterRemove = writeGlobalConfigAtomic(globalPath, {}, { removeKeys: ["webhookUrl"] });
            assert.equal("webhookUrl" in afterRemove, false);
            parsed = JSON.parse(fs.readFileSync(globalPath, "utf8"));
            assert.equal("webhookUrl" in parsed, false);

            // Removing privacyProfile without explicit privacyMode also clears coupled privacyMode
            writeGlobalConfigAtomic(globalPath, { privacyProfile: "stealth" });
            writeGlobalConfigAtomic(globalPath, {}, { removeKeys: ["privacyProfile"] });
            parsed = JSON.parse(fs.readFileSync(globalPath, "utf8"));
            assert.equal("privacyProfile" in parsed, false);
            assert.equal("privacyMode" in parsed, false);

            // Whitespace-only file is treated as {}
            fs.writeFileSync(globalPath, "   \n\t  ", "utf8");
            const fromWhitespace = writeGlobalConfigAtomic(globalPath, { showRepoButton: false });
            assert.deepEqual(fromWhitespace, { showRepoButton: false });
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("writeGlobalConfigAtomic and writeWorkspaceConfigAtomic refuse to overwrite malformed or non-object JSON without leaking homedir", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-write-malformed-"));
        const globalPath = path.join(tmpDir, "antigravity-discord-rpc.json");
        const wsDir = path.join(tmpDir, "ws");
        const wsPath = getWorkspaceConfigPath(wsDir);
        fs.mkdirSync(path.dirname(wsPath), { recursive: true });
        try {
            for (const badContent of ["{ invalid json", "[1, 2, 3]", "null", '"str"']) {
                fs.writeFileSync(globalPath, badContent, "utf8");
                assert.throws(
                    () => writeGlobalConfigAtomic(globalPath, { showRepoButton: false }),
                    (err: unknown) => {
                        const msg = err instanceof Error ? err.message : String(err);
                        return (
                            msg.includes("Refusing to overwrite malformed JSON config") &&
                            !msg.includes(os.homedir())
                        );
                    }
                );
                assert.equal(fs.readFileSync(globalPath, "utf8"), badContent);

                fs.writeFileSync(wsPath, badContent, "utf8");
                assert.throws(
                    () => writeWorkspaceConfigAtomic(wsDir, { showRepoButton: false }),
                    /Refusing to overwrite malformed JSON config/
                );
                assert.equal(fs.readFileSync(wsPath, "utf8"), badContent);
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("writeWorkspaceConfigAtomic strips global/daemon-only keys, normalizes privacy coupling, applies removeKeys, and refuses symlinked .agents dir", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-write-ws-"));
        const wsDir = path.join(tmpDir, "project");
        const wsPath = getWorkspaceConfigPath(wsDir);
        try {
            fs.mkdirSync(path.dirname(wsPath), { recursive: true });
            // Pre-seed forbidden keys in existing workspace JSON
            fs.writeFileSync(
                wsPath,
                JSON.stringify({
                    webhookUrl: "https://discord.com/api/webhooks/999/should-be-stripped",
                    logEnabled: false,
                    clientId: "999999",
                    watchdogTimeoutSeconds: 60,
                    subagentTtlSeconds: 60,
                    privacyProfile: "stealth",
                    idleTimeoutSeconds: 90
                }),
                "utf8"
            );

            const written = writeWorkspaceConfigAtomic(wsDir, {
                webhookUrl: "https://discord.com/api/webhooks/888/injected",
                logEnabled: true,
                clientId: "888888",
                watchdogTimeoutSeconds: 120,
                subagentTtlSeconds: 120,
                showRepoButton: false
            });

            assert.deepEqual(written, {
                privacyProfile: "stealth",
                privacyMode: true,
                idleTimeoutSeconds: 90,
                showRepoButton: false
            });

            const onDisk = JSON.parse(fs.readFileSync(wsPath, "utf8"));
            assert.deepEqual(onDisk, {
                privacyProfile: "stealth",
                privacyMode: true,
                idleTimeoutSeconds: 90,
                showRepoButton: false
            });
            for (const forbidden of [
                "webhookUrl",
                "logEnabled",
                "clientId",
                "watchdogTimeoutSeconds",
                "subagentTtlSeconds"
            ]) {
                assert.equal(forbidden in onDisk, false);
            }

            // Update privacyProfile -> showcase normalizes privacyMode: false; removeKeys removes idleTimeoutSeconds
            const updated = writeWorkspaceConfigAtomic(
                wsDir,
                { privacyProfile: "showcase" },
                { removeKeys: ["idleTimeoutSeconds", "webhookUrl"] }
            );
            assert.deepEqual(updated, {
                privacyProfile: "showcase",
                privacyMode: false,
                showRepoButton: false
            });

            // Symlinked/junctioned .agents directory must be rejected before mkdirSync/write
            const symWsDir = path.join(tmpDir, "sym-project");
            const realAgentsDir = path.join(tmpDir, "real-agents");
            fs.mkdirSync(symWsDir, { recursive: true });
            fs.mkdirSync(realAgentsDir, { recursive: true });
            const symAgents = path.join(symWsDir, ".agents");
            const dirSymType = process.platform === "win32" ? "junction" : "dir";
            let created = false;
            try {
                fs.symlinkSync(realAgentsDir, symAgents, dirSymType);
                created = true;
            } catch (err: any) {
                if (process.platform !== "win32" || err?.code !== "EPERM") {
                    throw err;
                }
            }
            if (created) {
                assert.throws(() =>
                    writeWorkspaceConfigAtomic(symWsDir, { showRepoButton: false })
                );
                assert.equal(fs.existsSync(path.join(realAgentsDir, "discord-rpc.json")), false);
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("GlobalConfigWatcher.markSelfWrite returns canonical fingerprint and suppresses duplicate reload events", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-watcher-selfwrite-"));
        const globalPath = path.join(tmpDir, "antigravity-discord-rpc.json");
        const changes: Array<Partial<PluginConfig>> = [];
        const warnings: string[] = [];

        const watcher = new GlobalConfigWatcher({
            globalConfigPath: globalPath,
            debounceMs: 40,
            onChange: (cfg) => changes.push(cfg),
            onWarning: (msg) => warnings.push(msg)
        });

        try {
            watcher.start();

            const written = writeGlobalConfigAtomic(globalPath, {
                privacyProfile: "showcase",
                showRepoButton: false
            });
            const hash = watcher.markSelfWrite(written);
            assert.equal(hash, computeConfigFingerprint(written));

            await new Promise((resolve) => setTimeout(resolve, 200));
            assert.equal(changes.length, 0);
            assert.equal(warnings.length, 0);

            // External edit with different content still emits onChange normally
            fs.writeFileSync(
                globalPath,
                JSON.stringify({ privacyProfile: "stealth", showRepoButton: false }),
                "utf8"
            );
            await waitForCondition(() => changes.length === 1);
            assert.deepEqual(changes[0], {
                privacyProfile: "stealth",
                privacyMode: true,
                showRepoButton: false
            });
        } finally {
            watcher.stop();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
