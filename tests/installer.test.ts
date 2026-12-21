import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);

interface ManifestFileEntry {
    sha256: string;
    size: number;
}

interface InstallManifest {
    schemaVersion: number;
    pluginVersion: string;
    installedAt: string;
    protectedUserPaths: string[];
    files: Record<string, ManifestFileEntry>;
}

interface InstallResult {
    dryRun: boolean;
    sourceDir: string;
    targetDir: string;
    pluginVersion: string;
    manifestPath?: string;
    installedCount?: number;
    plannedCount?: number;
    files: Array<{ relPath: string; size: number; sha256: string; action: string }>;
    removedFiles: string[];
    skippedProtected: string[];
}

interface UninstallResult {
    dryRun: boolean;
    targetDir: string;
    removedFiles: string[];
    skippedProtected: string[];
    manifestRemoved: boolean;
}

interface InstallManifestModule {
    INSTALL_MANIFEST_FILENAME: string;
    INSTALL_MANIFEST_SCHEMA_VERSION: number;
    DEFAULT_PLUGIN_DIR_NAME: string;
    MANAGED_ROOT_FILES: readonly string[];
    MANAGED_SUBDIRS: readonly string[];
    PROTECTED_USER_PATHS: readonly string[];
    DEFAULT_OBSOLETE_PATHS: readonly string[];
    ATOMIC_RETRY_BACKOFFS_MS: readonly number[];
    isSafeManagedRelPath: (relPath: unknown) => boolean;
    isProtectedUserPath: (relPath: string, protectedPaths?: readonly string[]) => boolean;
    assertNoSymlinkPath: (absPath: string, stopRoot?: string) => string;
    computeFileSha256: (filePath: string) => string;
    executeAtomicInstall: (options: {
        sourceDir: string;
        targetDir: string;
        dryRun?: boolean;
        obsoletePaths?: readonly string[];
        retryBackoffsMs?: readonly number[];
        beforeSwapHook?: (relPath: string, index: number) => void;
        beforeManifestWriteHook?: (manifestPath: string) => void;
    }) => InstallResult;
    executeUninstall: (options: { targetDir: string; dryRun?: boolean }) => UninstallResult;
}

const installer = require("../tools/install-manifest.cjs") as InstallManifestModule;

function sha256Hex(content: string | Buffer): string {
    return crypto.createHash("sha256").update(content).digest("hex");
}

function writeFileTree(rootDir: string, files: Record<string, string | Buffer>): void {
    for (const [rel, content] of Object.entries(files)) {
        const fullPath = path.join(rootDir, ...rel.split("/"));
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content);
    }
}

function makeFixtureSource(
    baseDir: string,
    overrides: Record<string, string | Buffer> = {},
    version = "1.6.0"
): string {
    const sourceDir = path.join(baseDir, "source");
    const files: Record<string, string | Buffer> = {
        "plugin.json": JSON.stringify({ name: "antigravity-discord-presence", version }, null, 2) + "\n",
        "hooks.json": JSON.stringify({ hooks: {} }, null, 2) + "\n",
        "package.json": JSON.stringify({ name: "antigravity-discord-presence", version }, null, 2) + "\n",
        "README.md": "# Test Plugin\n",
        "bin/daemon.js": `#!/usr/bin/env node\nconsole.log("daemon ${version}");\n`,
        "bin/dispatch.js": `#!/usr/bin/env node\nconsole.log("dispatch ${version}");\n`,
        "bin/cli.js": `#!/usr/bin/env node\nconsole.log("cli ${version}");\n`,
        "sidecars/daemon/sidecar.json": JSON.stringify({ command: "node", args: ["main.mjs"] }) + "\n",
        "sidecars/daemon/main.mjs": `console.log("sidecar ${version}");\n`,
        "skills/discord-rpc/SKILL.md": "---\nname: discord-rpc\ndescription: test\n---\n",
        "assets/logo.svg": "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\n",
        ...overrides
    };
    writeFileTree(sourceDir, files);
    return sourceDir;
}

function listTempArtifacts(dirPath: string): string[] {
    if (!fs.existsSync(dirPath)) {
        return [];
    }
    return fs.readdirSync(dirPath).filter((name) => name.startsWith(".staging-") || name.startsWith(".rollback-"));
}

describe("install-manifest & install-plugin", () => {
    const tempDirs: string[] = [];

    function makeTempDir(prefix = "agy-installer-"): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("exports expected manifest constants and defaults", () => {
        assert.equal(installer.INSTALL_MANIFEST_FILENAME, "install-manifest.json");
        assert.equal(installer.INSTALL_MANIFEST_SCHEMA_VERSION, 1);
        assert.equal(installer.DEFAULT_PLUGIN_DIR_NAME, "antigravity-discord-presence");
        assert.deepEqual(installer.MANAGED_ROOT_FILES, [
            "plugin.json",
            "hooks.json",
            "package.json",
            "README.md"
        ]);
        assert.deepEqual(installer.MANAGED_SUBDIRS, ["bin", "sidecars", "skills", "assets"]);
        assert.deepEqual(installer.PROTECTED_USER_PATHS, [
            "config.json",
            "antigravity-discord-rpc.json",
            "daemon.pid",
            "daemon.log",
            "daemon.log.1",
            "install-manifest.json",
            ".user-data/"
        ]);
        assert.deepEqual(installer.DEFAULT_OBSOLETE_PATHS, []);
        assert.deepEqual(installer.ATOMIC_RETRY_BACKOFFS_MS, [100, 250, 500]);
    });

    it("validates managed relative paths with isSafeManagedRelPath", () => {
        assert.equal(installer.isSafeManagedRelPath("bin/cli.js"), true);
        assert.equal(installer.isSafeManagedRelPath("sidecars/daemon/sidecar.json"), true);
        assert.equal(installer.isSafeManagedRelPath("plugin.json"), true);

        const unsafe = [
            "",
            "   ",
            "../evil",
            "bin/../../evil",
            "bin/../cli.js",
            "/abs/path",
            "\\abs\\path",
            "C:\\win\\file",
            "C:relative",
            "a\0b",
            ".",
            "..",
            "bin/",
            null,
            undefined,
            123
        ];
        for (const candidate of unsafe) {
            assert.equal(
                installer.isSafeManagedRelPath(candidate),
                false,
                `Expected isSafeManagedRelPath(${JSON.stringify(candidate)}) to be false`
            );
        }
    });

    it("matches protected user paths case-insensitively and preserves non-protected files", () => {
        assert.equal(installer.isProtectedUserPath("config.json"), true);
        assert.equal(installer.isProtectedUserPath("CONFIG.JSON"), true);
        assert.equal(installer.isProtectedUserPath("./config.json"), true);
        assert.equal(installer.isProtectedUserPath("daemon.log"), true);
        assert.equal(installer.isProtectedUserPath("daemon.log.1"), true);
        assert.equal(installer.isProtectedUserPath(".user-data/notes.txt"), true);
        assert.equal(installer.isProtectedUserPath(".USER-DATA\\nested\\keep.txt"), true);
        assert.equal(installer.isProtectedUserPath(".user-data"), true);
        assert.equal(installer.isProtectedUserPath("bin/../config.json"), true);
        assert.equal(installer.isProtectedUserPath("install-manifest.json"), true);

        assert.equal(installer.isProtectedUserPath("bin/daemon.js"), false);
        assert.equal(installer.isProtectedUserPath("assets/logo.svg"), false);
        assert.equal(installer.isProtectedUserPath("package.json"), false);
    });

    it("computes SHA-256 hex digest accurately", () => {
        const tmp = makeTempDir();
        const filePath = path.join(tmp, "sample.txt");
        const content = "antigravity-installer-sha256\n";
        fs.writeFileSync(filePath, content, "utf8");
        assert.equal(installer.computeFileSha256(filePath), sha256Hex(content));
    });

    it("fails early with npm run build guidance when any required bundle is missing", () => {
        for (const missingBundle of ["bin/daemon.js", "bin/dispatch.js", "bin/cli.js"]) {
            const tmp = makeTempDir();
            const sourceDir = makeFixtureSource(tmp);
            const targetDir = path.join(tmp, "target");
            fs.unlinkSync(path.join(sourceDir, ...missingBundle.split("/")));

            assert.throws(
                () => installer.executeAtomicInstall({ sourceDir, targetDir }),
                /npm run build/i
            );
            assert.equal(fs.existsSync(targetDir), false);
        }
    });

    it("supports dryRun without creating targetDir", () => {
        const tmp = makeTempDir();
        const sourceDir = makeFixtureSource(tmp);
        const targetDir = path.join(tmp, "dry-run-target");

        const result = installer.executeAtomicInstall({ sourceDir, targetDir, dryRun: true });
        assert.equal(result.dryRun, true);
        assert.equal(fs.existsSync(targetDir), false);
        assert.ok(result.files.some((f) => f.relPath === "bin/daemon.js" && f.action === "create"));
        assert.ok(result.files.some((f) => f.relPath === "bin/dispatch.js" && f.action === "create"));
        assert.ok(result.files.some((f) => f.relPath === "bin/cli.js" && f.action === "create"));
        assert.equal(result.plannedCount, result.files.length);
    });

    it("performs fresh install with SHA-256 verified manifest and zero leftover temp dirs", () => {
        const tmp = makeTempDir();
        const sourceDir = makeFixtureSource(tmp, {}, "1.6.0");
        const targetDir = path.join(tmp, "installed");

        const result = installer.executeAtomicInstall({ sourceDir, targetDir });
        assert.equal(result.dryRun, false);
        assert.deepEqual(listTempArtifacts(targetDir), []);

        const manifestPath = path.join(targetDir, "install-manifest.json");
        assert.equal(fs.existsSync(manifestPath), true);
        if (process.platform !== "win32") {
            const mode = fs.statSync(manifestPath).mode & 0o777;
            assert.equal(mode, 0o600);
        }

        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as InstallManifest;
        assert.equal(manifest.schemaVersion, 1);
        assert.equal(manifest.pluginVersion, "1.6.0");
        assert.ok(!Number.isNaN(Date.parse(manifest.installedAt)));
        assert.deepEqual(manifest.protectedUserPaths, [...installer.PROTECTED_USER_PATHS]);
        assert.equal(Object.keys(manifest.files).length, result.installedCount);

        for (const [relPath, entry] of Object.entries(manifest.files)) {
            const srcFile = path.join(sourceDir, ...relPath.split("/"));
            const dstFile = path.join(targetDir, ...relPath.split("/"));
            assert.equal(fs.existsSync(dstFile), true, `Missing installed file ${relPath}`);
            const srcHash = installer.computeFileSha256(srcFile);
            const dstHash = installer.computeFileSha256(dstFile);
            assert.equal(dstHash, srcHash, `SHA-256 mismatch for ${relPath}`);
            assert.equal(entry.sha256, srcHash);
            assert.equal(entry.size, fs.statSync(srcFile).size);
        }
    });

    it("upgrades while preserving protected user paths and removing obsolete/stale files only", () => {
        const tmp = makeTempDir();
        const sourceV1 = makeFixtureSource(
            path.join(tmp, "v1"),
            { "assets/stale-icon.txt": "old-icon\n" },
            "1.5.0"
        );
        const targetDir = path.join(tmp, "installed");
        installer.executeAtomicInstall({ sourceDir: sourceV1, targetDir });

        const protectedData: Record<string, string> = {
            "config.json": "{\"user\":true}\n",
            "antigravity-discord-rpc.json": "{\"privacyProfile\":\"stealth\"}\n",
            "daemon.pid": "12345\n",
            "daemon.log": "keep this log\n",
            "daemon.log.1": "keep old log\n",
            ".user-data/keep.txt": "user notes\n"
        };
        writeFileTree(targetDir, protectedData);
        writeFileTree(targetDir, { "assets/obsolete.txt": "remove me\n" });

        const sourceV2 = makeFixtureSource(path.join(tmp, "v2"), {}, "1.6.0");
        const result = installer.executeAtomicInstall({
            sourceDir: sourceV2,
            targetDir,
            obsoletePaths: ["assets/obsolete.txt", "antigravity-discord-rpc.json", ".user-data/keep.txt", "../escape.txt"]
        });

        assert.deepEqual(listTempArtifacts(targetDir), []);
        assert.equal(fs.existsSync(path.join(targetDir, "assets", "obsolete.txt")), false);
        assert.equal(fs.existsSync(path.join(targetDir, "assets", "stale-icon.txt")), false);
        assert.ok(result.removedFiles.includes("assets/obsolete.txt"));
        assert.ok(result.removedFiles.includes("assets/stale-icon.txt"));
        assert.ok(result.skippedProtected.includes("antigravity-discord-rpc.json"));
        assert.ok(result.skippedProtected.includes(".user-data/keep.txt"));

        for (const [rel, expected] of Object.entries(protectedData)) {
            const fullPath = path.join(targetDir, ...rel.split("/"));
            assert.equal(fs.readFileSync(fullPath, "utf8"), expected, `Protected file changed: ${rel}`);
        }

        const manifest = JSON.parse(
            fs.readFileSync(path.join(targetDir, "install-manifest.json"), "utf8")
        ) as InstallManifest;
        assert.equal(manifest.pluginVersion, "1.6.0");
        assert.equal(manifest.files["assets/stale-icon.txt"], undefined);
    });

    it("rolls back replaced files byte-for-byte and deletes newly added files on mid-swap failure", () => {
        const tmp = makeTempDir();
        const sourceV1 = makeFixtureSource(path.join(tmp, "v1"), {}, "1.5.0");
        const targetDir = path.join(tmp, "upgrade-target");
        installer.executeAtomicInstall({ sourceDir: sourceV1, targetDir });

        const originalDaemonBytes = fs.readFileSync(path.join(targetDir, "bin", "daemon.js"));
        const originalReadmeBytes = fs.readFileSync(path.join(targetDir, "README.md"));
        const originalManifestBytes = fs.readFileSync(path.join(targetDir, "install-manifest.json"));
        const originalAssetsBytes = fs.readFileSync(path.join(targetDir, "assets", "logo.svg"));

        // 1. Fresh install mid-swap failure: index 0 created, index 1 throws -> index 0 deleted
        const freshTarget = path.join(tmp, "fresh-rollback-target");
        const freshSwapped: string[] = [];
        assert.throws(
            () =>
                installer.executeAtomicInstall({
                    sourceDir: sourceV1,
                    targetDir: freshTarget,
                    retryBackoffsMs: [1],
                    beforeSwapHook: (relPath, index) => {
                        freshSwapped.push(relPath);
                        if (index === 1) {
                            throw new Error("simulated swap failure");
                        }
                    }
                }),
            /simulated swap failure/
        );
        assert.equal(freshSwapped.length, 2);
        assert.equal(fs.existsSync(path.join(freshTarget, freshSwapped[0])), false);
        assert.equal(fs.existsSync(path.join(freshTarget, "install-manifest.json")), false);
        assert.deepEqual(listTempArtifacts(freshTarget), []);

        // 2. Upgrade mid-swap failure: index 0 replaced, index 1 newly created, index 2 throws
        const sourceV2 = makeFixtureSource(
            path.join(tmp, "v2"),
            {
                "README.md": "# Modified V2\n",
                "assets/aaa-new.txt": "brand new file\n",
                "assets/logo.svg": "<svg>v2</svg>\n",
                "bin/daemon.js": "console.log('v2 daemon');\n"
            },
            "1.6.0"
        );

        const swappedOrder: string[] = [];
        assert.throws(
            () =>
                installer.executeAtomicInstall({
                    sourceDir: sourceV2,
                    targetDir,
                    retryBackoffsMs: [1],
                    beforeSwapHook: (relPath, index) => {
                        swappedOrder.push(relPath);
                        if (index === 2) {
                            throw new Error("simulated swap failure");
                        }
                    }
                }),
            /simulated swap failure/
        );

        assert.deepEqual(swappedOrder, ["README.md", "assets/aaa-new.txt", "assets/logo.svg"]);
        assert.equal(fs.existsSync(path.join(targetDir, "assets", "aaa-new.txt")), false);
        assert.deepEqual(fs.readFileSync(path.join(targetDir, "assets", "logo.svg")), originalAssetsBytes);
        assert.deepEqual(fs.readFileSync(path.join(targetDir, "bin", "daemon.js")), originalDaemonBytes);
        assert.deepEqual(fs.readFileSync(path.join(targetDir, "README.md")), originalReadmeBytes);
        assert.deepEqual(fs.readFileSync(path.join(targetDir, "install-manifest.json")), originalManifestBytes);
        assert.deepEqual(listTempArtifacts(targetDir), []);

        // 3. Upgrade mid-swap failure on 2nd file (index === 1) restores replaced 1st file byte-for-byte
        const sourceV3 = makeFixtureSource(
            path.join(tmp, "v3"),
            {
                "README.md": "# Modified V3\n",
                "assets/logo.svg": "<svg>v3</svg>\n"
            },
            "1.6.1"
        );
        assert.throws(
            () =>
                installer.executeAtomicInstall({
                    sourceDir: sourceV3,
                    targetDir,
                    retryBackoffsMs: [1],
                    beforeSwapHook: (_relPath, index) => {
                        if (index === 1) {
                            throw new Error("simulated swap failure");
                        }
                    }
                }),
            /simulated swap failure/
        );
        assert.deepEqual(fs.readFileSync(path.join(targetDir, "README.md")), originalReadmeBytes);
        assert.deepEqual(fs.readFileSync(path.join(targetDir, "assets", "logo.svg")), originalAssetsBytes);
        assert.deepEqual(listTempArtifacts(targetDir), []);
    });

    it("rejects directory junctions/symlinks and hardlinked target files", () => {
        const tmp = makeTempDir();
        const sourceDir = makeFixtureSource(tmp);
        const outsideDir = path.join(tmp, "outside");
        fs.mkdirSync(outsideDir, { recursive: true });
        const outsideSentinel = path.join(outsideDir, "sentinel.txt");
        fs.writeFileSync(outsideSentinel, "do-not-touch\n", "utf8");

        // 1. Junction at targetDir
        const symlinkTarget = path.join(tmp, "target-junction");
        fs.symlinkSync(outsideDir, symlinkTarget, "junction");

        assert.throws(() => installer.executeAtomicInstall({ sourceDir, targetDir: symlinkTarget }), /symbolic link/i);
        assert.throws(() => installer.executeUninstall({ targetDir: symlinkTarget }), /symbolic link/i);
        assert.equal(fs.readFileSync(outsideSentinel, "utf8"), "do-not-touch\n");

        // 2. Junction at managed subdir (targetDir/bin)
        const targetWithSubdirLink = path.join(tmp, "target-subdir-junction");
        fs.mkdirSync(targetWithSubdirLink, { recursive: true });
        fs.symlinkSync(outsideDir, path.join(targetWithSubdirLink, "bin"), "junction");

        assert.throws(
            () => installer.executeAtomicInstall({ sourceDir, targetDir: targetWithSubdirLink }),
            /symbolic link/i
        );
        assert.throws(
            () => installer.executeUninstall({ targetDir: targetWithSubdirLink }),
            /symbolic link/i
        );
        assert.equal(fs.readFileSync(outsideSentinel, "utf8"), "do-not-touch\n");

        // 3. Hardlinked target file (nlink > 1)
        const targetWithHardlink = path.join(tmp, "target-hardlink");
        fs.mkdirSync(path.join(targetWithHardlink, "bin"), { recursive: true });
        const hardlinkedDest = path.join(targetWithHardlink, "bin", "cli.js");
        fs.linkSync(outsideSentinel, hardlinkedDest);

        assert.throws(
            () => installer.assertNoSymlinkPath(hardlinkedDest, targetWithHardlink),
            /hardlink/i
        );
        assert.throws(
            () => installer.executeAtomicInstall({ sourceDir, targetDir: targetWithHardlink }),
            /hardlink/i
        );
        assert.equal(fs.readFileSync(outsideSentinel, "utf8"), "do-not-touch\n");
    });

    it("uninstalls manifest-tracked files and manifest, prunes empty subdirs, and keeps protected data", () => {
        const tmp = makeTempDir();
        const sourceDir = makeFixtureSource(tmp);
        const targetDir = path.join(tmp, "installed");
        installer.executeAtomicInstall({ sourceDir, targetDir });

        const protectedData: Record<string, string> = {
            "antigravity-discord-rpc.json": "{\"privacyProfile\":\"balanced\"}\n",
            "daemon.log": "history\n",
            ".user-data/prefs.json": "{}\n"
        };
        writeFileTree(targetDir, protectedData);
        writeFileTree(targetDir, { "custom-user-note.txt": "leave me\n" });

        const dry = installer.executeUninstall({ targetDir, dryRun: true });
        assert.equal(dry.dryRun, true);
        assert.equal(dry.manifestRemoved, false);
        assert.equal(fs.existsSync(path.join(targetDir, "install-manifest.json")), true);
        assert.equal(fs.existsSync(path.join(targetDir, "bin", "daemon.js")), true);

        const res = installer.executeUninstall({ targetDir });
        assert.equal(res.dryRun, false);
        assert.equal(res.manifestRemoved, true);
        assert.equal(fs.existsSync(path.join(targetDir, "install-manifest.json")), false);
        assert.equal(fs.existsSync(path.join(targetDir, "bin", "daemon.js")), false);
        assert.equal(fs.existsSync(path.join(targetDir, "bin")), false);
        assert.equal(fs.existsSync(path.join(targetDir, "sidecars")), false);
        assert.equal(fs.existsSync(path.join(targetDir, "skills")), false);
        assert.equal(fs.existsSync(path.join(targetDir, "assets")), false);

        for (const [rel, expected] of Object.entries(protectedData)) {
            assert.equal(fs.readFileSync(path.join(targetDir, ...rel.split("/")), "utf8"), expected);
        }
        assert.equal(fs.readFileSync(path.join(targetDir, "custom-user-note.txt"), "utf8"), "leave me\n");
    });

    it("supports CLI --target, --dry-run, --uninstall, and --json with customization:// link", () => {
        const tmp = makeTempDir();
        const targetDir = path.join(tmp, "my-custom-discord-rpc");
        const cliScript = path.resolve("tools/install-plugin.cjs");

        const dryOut = execFileSync("node", [cliScript, "--target", targetDir, "--dry-run", "--json"], {
            encoding: "utf8"
        });
        const dryJson = JSON.parse(dryOut) as Record<string, unknown>;
        assert.equal(dryJson.ok, true);
        assert.equal(dryJson.dryRun, true);
        assert.equal(fs.existsSync(targetDir), false);
        assert.ok(String(dryJson.link).includes("customization://my-custom-discord-rpc"));

        const installOut = execFileSync("node", [cliScript, "--target", targetDir, "--json"], {
            encoding: "utf8"
        });
        const installJson = JSON.parse(installOut) as Record<string, unknown>;
        assert.equal(installJson.ok, true);
        assert.equal(installJson.dryRun, false);
        assert.ok(String(installJson.link).includes("customization://my-custom-discord-rpc"));
        assert.equal(fs.existsSync(path.join(targetDir, "bin", "cli.js")), true);
        assert.equal(fs.existsSync(path.join(targetDir, "install-manifest.json")), true);

        const uninstallOut = execFileSync("node", [cliScript, "--target", targetDir, "--uninstall", "--json"], {
            encoding: "utf8"
        });
        const uninstallJson = JSON.parse(uninstallOut) as Record<string, unknown>;
        assert.equal(uninstallJson.ok, true);
        assert.equal(uninstallJson.manifestRemoved, true);
        assert.equal(fs.existsSync(path.join(targetDir, "install-manifest.json")), false);
    });

    it("preserves newly installed files when obsoletePaths contains an overlapping directory", () => {
        const tmp = makeTempDir();
        const sourceV1 = makeFixtureSource(path.join(tmp, "v1"), {}, "1.5.0");
        const targetDir = path.join(tmp, "installed");
        installer.executeAtomicInstall({ sourceDir: sourceV1, targetDir });

        // Place an obsolete sibling file inside assets/ and sidecars/daemon/
        writeFileTree(targetDir, {
            "assets/old-sibling.txt": "remove me\n",
            "sidecars/daemon/old-helper.mjs": "// stale helper\n"
        });

        const sourceV2 = makeFixtureSource(
            path.join(tmp, "v2"),
            {
                "assets/logo.svg": "<svg>v2-logo</svg>\n",
                "sidecars/daemon/main.mjs": "console.log('sidecar v2');\n"
            },
            "1.6.0"
        );

        const result = installer.executeAtomicInstall({
            sourceDir: sourceV2,
            targetDir,
            obsoletePaths: ["assets/", "sidecars/daemon"]
        });

        assert.deepEqual(listTempArtifacts(targetDir), []);
        // Newly installed managed files must remain intact
        assert.equal(fs.readFileSync(path.join(targetDir, "assets", "logo.svg"), "utf8"), "<svg>v2-logo</svg>\n");
        assert.equal(
            fs.readFileSync(path.join(targetDir, "sidecars", "daemon", "main.mjs"), "utf8"),
            "console.log('sidecar v2');\n"
        );
        assert.equal(fs.existsSync(path.join(targetDir, "sidecars", "daemon", "sidecar.json")), true);
        // Obsolete siblings inside those shared directories should still be removed
        assert.equal(fs.existsSync(path.join(targetDir, "assets", "old-sibling.txt")), false);
        assert.equal(fs.existsSync(path.join(targetDir, "sidecars", "daemon", "old-helper.mjs")), false);
        assert.ok(result.removedFiles.includes("assets/old-sibling.txt"));
        assert.ok(result.removedFiles.includes("sidecars/daemon/old-helper.mjs"));
    });

    it("aborts before mutation when an obsolete directory contains a nested junction or hardlink", () => {
        const tmp = makeTempDir();
        const sourceV1 = makeFixtureSource(path.join(tmp, "v1"), {}, "1.5.0");
        const sourceV2 = makeFixtureSource(
            path.join(tmp, "v2"),
            { "README.md": "# Upgraded V2\n" },
            "1.6.0"
        );
        const outsideDir = path.join(tmp, "outside");
        fs.mkdirSync(outsideDir, { recursive: true });
        const outsideSentinel = path.join(outsideDir, "sentinel.txt");
        fs.writeFileSync(outsideSentinel, "untouched\n", "utf8");

        // 1. Nested directory junction inside obsolete directory
        const targetJunction = path.join(tmp, "target-nested-junction");
        installer.executeAtomicInstall({ sourceDir: sourceV1, targetDir: targetJunction });
        const originalReadmeV1 = fs.readFileSync(path.join(targetJunction, "README.md"), "utf8");
        const originalManifestV1 = fs.readFileSync(path.join(targetJunction, "install-manifest.json"), "utf8");
        const obsoleteDir = path.join(targetJunction, "legacy", "sub");
        fs.mkdirSync(obsoleteDir, { recursive: true });
        fs.symlinkSync(outsideDir, path.join(obsoleteDir, "linked"), "junction");

        assert.throws(
            () => installer.executeAtomicInstall({
                sourceDir: sourceV2,
                targetDir: targetJunction,
                obsoletePaths: ["legacy"]
            }),
            /symbolic link/i
        );
        assert.equal(fs.readFileSync(path.join(targetJunction, "README.md"), "utf8"), originalReadmeV1);
        assert.equal(fs.readFileSync(path.join(targetJunction, "install-manifest.json"), "utf8"), originalManifestV1);
        assert.equal(fs.readFileSync(outsideSentinel, "utf8"), "untouched\n");
        assert.deepEqual(listTempArtifacts(targetJunction), []);

        // 2. Nested hardlinked file inside obsolete directory
        const targetHardlink = path.join(tmp, "target-nested-hardlink");
        installer.executeAtomicInstall({ sourceDir: sourceV1, targetDir: targetHardlink });
        const originalHardlinkManifestV1 = fs.readFileSync(path.join(targetHardlink, "install-manifest.json"), "utf8");
        const obsoleteHardlinkDir = path.join(targetHardlink, "legacy", "sub");
        fs.mkdirSync(obsoleteHardlinkDir, { recursive: true });
        fs.linkSync(outsideSentinel, path.join(obsoleteHardlinkDir, "hardlinked.txt"));

        assert.throws(
            () => installer.executeAtomicInstall({
                sourceDir: sourceV2,
                targetDir: targetHardlink,
                obsoletePaths: ["legacy/"]
            }),
            /hardlink/i
        );
        assert.equal(fs.readFileSync(path.join(targetHardlink, "README.md"), "utf8"), originalReadmeV1);
        assert.equal(fs.readFileSync(path.join(targetHardlink, "install-manifest.json"), "utf8"), originalHardlinkManifestV1);
        assert.equal(fs.readFileSync(outsideSentinel, "utf8"), "untouched\n");
        assert.deepEqual(listTempArtifacts(targetHardlink), []);
    });

    it("aborts executeUninstall atomically without deleting earlier regular files when a later entry is hardlinked", () => {
        const tmp = makeTempDir();
        const sourceDir = makeFixtureSource(tmp);
        const targetDir = path.join(tmp, "installed");
        installer.executeAtomicInstall({ sourceDir, targetDir });

        const outsideFile = path.join(tmp, "outside.txt");
        fs.writeFileSync(outsideFile, "external-content\n", "utf8");

        // README.md sorts before bin/cli.js; replace bin/cli.js with a hardlink
        const readmePath = path.join(targetDir, "README.md");
        const cliPath = path.join(targetDir, "bin", "cli.js");
        const originalReadme = fs.readFileSync(readmePath, "utf8");
        fs.unlinkSync(cliPath);
        fs.linkSync(outsideFile, cliPath);

        assert.throws(() => installer.executeUninstall({ targetDir }), /hardlink/i);
        assert.equal(fs.existsSync(readmePath), true);
        assert.equal(fs.readFileSync(readmePath, "utf8"), originalReadme);
        assert.equal(fs.existsSync(path.join(targetDir, "install-manifest.json")), true);
        assert.equal(fs.readFileSync(outsideFile, "utf8"), "external-content\n");
    });

    it("rolls back all swapped and created files when manifest write fails", () => {
        const tmp = makeTempDir();
        const sourceV1 = makeFixtureSource(path.join(tmp, "v1"), {}, "1.5.0");
        const targetDir = path.join(tmp, "upgrade-target");
        installer.executeAtomicInstall({ sourceDir: sourceV1, targetDir });

        const originalReadmeBytes = fs.readFileSync(path.join(targetDir, "README.md"));
        const originalDaemonBytes = fs.readFileSync(path.join(targetDir, "bin", "daemon.js"));
        const originalManifestBytes = fs.readFileSync(path.join(targetDir, "install-manifest.json"));

        const sourceV2 = makeFixtureSource(
            path.join(tmp, "v2"),
            {
                "README.md": "# V2 Changed\n",
                "bin/daemon.js": "console.log('v2 daemon');\n",
                "assets/new-file.txt": "new v2 asset\n",
                "assets/stale.txt": "should not be installed\n"
            },
            "1.6.0"
        );
        const obsoleteFile = path.join(targetDir, "assets", "obsolete.txt");
        fs.writeFileSync(obsoleteFile, "keep on rollback\n", "utf8");

        assert.throws(
            () =>
                installer.executeAtomicInstall({
                    sourceDir: sourceV2,
                    targetDir,
                    obsoletePaths: ["assets/obsolete.txt"],
                    retryBackoffsMs: [1],
                    beforeManifestWriteHook: () => {
                        throw new Error("simulated manifest write failure");
                    }
                }),
            /simulated manifest write failure/
        );

        assert.deepEqual(fs.readFileSync(path.join(targetDir, "README.md")), originalReadmeBytes);
        assert.deepEqual(fs.readFileSync(path.join(targetDir, "bin", "daemon.js")), originalDaemonBytes);
        assert.deepEqual(fs.readFileSync(path.join(targetDir, "install-manifest.json")), originalManifestBytes);
        assert.equal(fs.existsSync(path.join(targetDir, "assets", "new-file.txt")), false);
        assert.equal(fs.existsSync(obsoleteFile), true);
        assert.deepEqual(listTempArtifacts(targetDir), []);

        // Fresh install manifest write failure removes all newly created files
        const freshTarget = path.join(tmp, "fresh-manifest-fail");
        assert.throws(
            () =>
                installer.executeAtomicInstall({
                    sourceDir: sourceV1,
                    targetDir: freshTarget,
                    retryBackoffsMs: [1],
                    beforeManifestWriteHook: () => {
                        throw new Error("simulated fresh manifest failure");
                    }
                }),
            /simulated fresh manifest failure/
        );
        assert.equal(fs.existsSync(path.join(freshTarget, "README.md")), false);
        assert.equal(fs.existsSync(path.join(freshTarget, "bin", "daemon.js")), false);
        assert.equal(fs.existsSync(path.join(freshTarget, "install-manifest.json")), false);
        assert.deepEqual(listTempArtifacts(freshTarget), []);
    });
});
