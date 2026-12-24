import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    clearHostConfigCache,
    DEFAULT_PLUGIN_DIR_NAMES,
    getHostConfigPath,
    inferInstalledPluginDirName,
    isPluginEnabledInHostConfig
} from "../src/host-config.js";

describe("host-config", () => {
    const tempDirs: string[] = [];

    function makeTempDir(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-host-config-"));
        tempDirs.push(dir);
        return dir;
    }

    beforeEach(() => {
        clearHostConfigCache();
    });

    afterEach(() => {
        clearHostConfigCache();
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("exports expected default plugin directory names", () => {
        assert.deepEqual(DEFAULT_PLUGIN_DIR_NAMES, [
            "antigravity-discord-presence",
            "antigravity-discord-rich-presence"
        ]);
    });

    it("resolves host config path under ~/.gemini/config/config.json", () => {
        assert.equal(
            getHostConfigPath("/home/alice"),
            path.join("/home/alice", ".gemini", "config", "config.json")
        );
        assert.equal(
            getHostConfigPath(),
            path.join(os.homedir(), ".gemini", "config", "config.json")
        );
    });

    it("infers installed plugin directory name from .../plugins/<dir>/... paths", () => {
        assert.equal(
            inferInstalledPluginDirName("/home/alice/.gemini/config/plugins/-1870732469773246571/bin/daemon.js"),
            "-1870732469773246571"
        );

        if (process.platform === "win32") {
            assert.equal(
                inferInstalledPluginDirName("C:\\Users\\Alice\\.gemini\\config\\Plugins\\my-custom-dir\\src\\host-config.ts"),
                "my-custom-dir"
            );
        } else {
            assert.equal(
                inferInstalledPluginDirName("/home/alice/.gemini/config/plugins/my-custom-dir/src/host-config.ts"),
                "my-custom-dir"
            );
            assert.equal(
                inferInstalledPluginDirName("/home/alice/.gemini/config/Plugins/my-custom-dir/src/host-config.ts"),
                undefined
            );
        }

        assert.equal(
            inferInstalledPluginDirName("/work/antigravity-discord-rich-presence/src/host-config.ts"),
            undefined
        );
        assert.equal(
            inferInstalledPluginDirName("/home/alice/.gemini/config/plugins/"),
            undefined
        );
        assert.equal(
            inferInstalledPluginDirName("/home/alice/plugins/outer-dir/plugins/inner-dir/bin/daemon.js"),
            "inner-dir"
        );
    });

    it("returns false when fallback plugin entry has enabled: false and true when enabled: true", () => {
        const dir = makeTempDir();
        const configPath = path.join(dir, "config.json");

        fs.writeFileSync(
            configPath,
            JSON.stringify({
                plugins: {
                    "antigravity-discord-presence": { enabled: false }
                }
            }),
            "utf8"
        );
        assert.equal(isPluginEnabledInHostConfig({ configPath, pluginDirName: "" }), false);

        fs.writeFileSync(
            configPath,
            JSON.stringify({
                plugins: {
                    "antigravity-discord-presence": { enabled: true }
                }
            }),
            "utf8"
        );
        assert.equal(isPluginEnabledInHostConfig({ configPath, pluginDirName: "" }), true);
    });

    it("prioritizes explicit pluginDirName over fallback names in both directions", () => {
        const dir = makeTempDir();
        const configPath = path.join(dir, "config.json");

        // Explicit catalog ID enabled: true overrides fallback enabled: false
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                plugins: {
                    "-1870732469773246571": { enabled: true },
                    "antigravity-discord-presence": { enabled: false },
                    "antigravity-discord-rich-presence": { enabled: false }
                }
            }),
            "utf8"
        );
        assert.equal(
            isPluginEnabledInHostConfig({
                configPath,
                pluginDirName: "-1870732469773246571"
            }),
            true
        );

        // Explicit catalog ID enabled: false overrides fallback enabled: true
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                plugins: {
                    "-1870732469773246571": { enabled: false },
                    "antigravity-discord-presence": { enabled: true },
                    "antigravity-discord-rich-presence": { enabled: true }
                }
            }),
            "utf8"
        );
        assert.equal(
            isPluginEnabledInHostConfig({
                configPath,
                pluginDirName: "-1870732469773246571"
            }),
            false
        );
    });

    it("strips leading UTF-8 BOM before JSON.parse", () => {
        const dir = makeTempDir();
        const configPath = path.join(dir, "config.json");

        const bomPayload = "\uFEFF" + JSON.stringify({
            plugins: {
                "antigravity-discord-presence": { enabled: false }
            }
        });
        fs.writeFileSync(configPath, bomPayload, "utf8");

        assert.equal(isPluginEnabledInHostConfig({ configPath, pluginDirName: "" }), false);
    });

    it("fails open (true) on missing file, directory path, malformed JSON, non-object plugins, and > maxBytes", () => {
        const dir = makeTempDir();

        // Missing file (ENOENT)
        assert.equal(
            isPluginEnabledInHostConfig({ configPath: path.join(dir, "missing.json"), pluginDirName: "" }),
            true
        );

        // Directory path
        assert.equal(
            isPluginEnabledInHostConfig({ configPath: dir, pluginDirName: "" }),
            true
        );

        // Malformed JSON
        const malformedPath = path.join(dir, "malformed.json");
        fs.writeFileSync(malformedPath, "{ not valid json", "utf8");
        assert.equal(isPluginEnabledInHostConfig({ configPath: malformedPath, pluginDirName: "" }), true);

        // Non-object plugins (array, string, null)
        const nonObjPluginsPath = path.join(dir, "non-obj-plugins.json");
        for (const pluginsVal of [null, [], "invalid", 123]) {
            fs.writeFileSync(nonObjPluginsPath, JSON.stringify({ plugins: pluginsVal }), "utf8");
            clearHostConfigCache();
            assert.equal(isPluginEnabledInHostConfig({ configPath: nonObjPluginsPath, pluginDirName: "" }), true);
        }

        // File larger than maxBytes (64 bytes)
        const oversizedPath = path.join(dir, "oversized.json");
        const oversizedJson = JSON.stringify({
            plugins: {
                "antigravity-discord-presence": { enabled: false, pad: "x".repeat(100) }
            }
        });
        assert.ok(Buffer.byteLength(oversizedJson, "utf8") > 64);
        fs.writeFileSync(oversizedPath, oversizedJson, "utf8");
        assert.equal(
            isPluginEnabledInHostConfig({ configPath: oversizedPath, pluginDirName: "", maxBytes: 64 }),
            true
        );
    });

    it("invalidates cache when file size changes or utimesSync bumps mtime", () => {
        const dir = makeTempDir();
        const configPath = path.join(dir, "config.json");

        // 1. Different-size change: enabled: true -> enabled: false
        fs.writeFileSync(
            configPath,
            JSON.stringify({ plugins: { "antigravity-discord-presence": { enabled: true } } }),
            "utf8"
        );
        assert.equal(isPluginEnabledInHostConfig({ configPath, pluginDirName: "" }), true);

        fs.writeFileSync(
            configPath,
            JSON.stringify({ plugins: { "antigravity-discord-presence": { enabled: false } } }),
            "utf8"
        );
        assert.equal(isPluginEnabledInHostConfig({ configPath, pluginDirName: "" }), false);

        // 2. Same-size change with utimesSync mtime bump
        const enabledSameSize = '{"plugins":{"antigravity-discord-presence":{"enabled":true }}}';
        const disabledSameSize = '{"plugins":{"antigravity-discord-presence":{"enabled":false}}}';
        assert.equal(Buffer.byteLength(enabledSameSize, "utf8"), Buffer.byteLength(disabledSameSize, "utf8"));

        fs.writeFileSync(configPath, enabledSameSize, "utf8");
        const initialTime = new Date(Date.now() - 10_000);
        fs.utimesSync(configPath, initialTime, initialTime);
        assert.equal(isPluginEnabledInHostConfig({ configPath, pluginDirName: "" }), true);

        fs.writeFileSync(configPath, disabledSameSize, "utf8");
        const bumpedTime = new Date(Date.now() + 10_000);
        fs.utimesSync(configPath, bumpedTime, bumpedTime);
        assert.equal(isPluginEnabledInHostConfig({ configPath, pluginDirName: "" }), false);
    });

    it("never modifies the config file on disk", () => {
        const dir = makeTempDir();
        const configPath = path.join(dir, "config.json");
        const rawBytes = Buffer.from(
            JSON.stringify({ plugins: { "antigravity-discord-presence": { enabled: false } } }),
            "utf8"
        );
        fs.writeFileSync(configPath, rawBytes);
        const fixedTime = new Date(1_700_000_000_000);
        fs.utimesSync(configPath, fixedTime, fixedTime);
        const beforeStat = fs.statSync(configPath);

        const enabled = isPluginEnabledInHostConfig({ configPath, pluginDirName: "" });
        assert.equal(enabled, false);

        const afterBytes = fs.readFileSync(configPath);
        const afterStat = fs.statSync(configPath);
        assert.deepEqual(afterBytes, rawBytes);
        assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    });

    it("ignores prototype keys via Object.prototype.hasOwnProperty.call", () => {
        const dir = makeTempDir();
        const configPath = path.join(dir, "config.json");

        // Raw JSON string with __proto__ key and constructor key
        fs.writeFileSync(
            configPath,
            '{"plugins":{"__proto__":{"enabled":false},"constructor":{"enabled":false}}}',
            "utf8"
        );

        assert.equal(
            isPluginEnabledInHostConfig({
                configPath,
                pluginDirName: "toString",
                fallbackDirNames: ["valueOf", "hasOwnProperty"]
            }),
            true
        );

        // Even if someone passes "__proto__" or "constructor" as a candidate key,
        // prototype properties must not be consulted and JSON.parse's __proto__ shouldn't pollute Object.prototype.
        assert.equal(({} as Record<string, unknown>).enabled, undefined);
    });

    it("falls back to antigravity-discord-rich-presence and handles >16 cached configs", () => {
        const dir = makeTempDir();

        const richPath = path.join(dir, "rich-config.json");
        fs.writeFileSync(
            richPath,
            JSON.stringify({
                plugins: {
                    "antigravity-discord-rich-presence": { enabled: false }
                }
            }),
            "utf8"
        );
        assert.equal(isPluginEnabledInHostConfig({ configPath: richPath, pluginDirName: "" }), false);

        for (let i = 0; i < 20; i++) {
            const p = path.join(dir, `cfg-${i}.json`);
            fs.writeFileSync(
                p,
                JSON.stringify({
                    plugins: {
                        "antigravity-discord-presence": { enabled: i % 2 === 0 }
                    }
                }),
                "utf8"
            );
            assert.equal(isPluginEnabledInHostConfig({ configPath: p, pluginDirName: "" }), i % 2 === 0);
        }

        // Re-check earlier entry after LRU eviction; should re-read accurately
        assert.equal(isPluginEnabledInHostConfig({ configPath: path.join(dir, "cfg-1.json"), pluginDirName: "" }), false);
    });
});
