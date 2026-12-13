import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    resolvePluginDataDir,
    assertNotSymlinkSync,
    assertNoSymlinkInChainSync,
    writeFileAtomicSync,
    resolveSafeWatchDir
} from "../src/fs-atomic.js";

describe("fs-atomic", () => {
    it("resolves PLUGIN_DATA when set and falls back to ~/.gemini/antigravity-discord-rpc", () => {
        assert.equal(
            resolvePluginDataDir({ env: { PLUGIN_DATA: "  /custom/plugin-data  " }, homedir: "/home/alice" }),
            path.resolve("/custom/plugin-data")
        );
        assert.equal(
            resolvePluginDataDir({ env: { PLUGIN_DATA: "   " }, homedir: "/home/alice" }),
            path.join("/home/alice", ".gemini", "antigravity-discord-rpc")
        );
        assert.equal(
            resolvePluginDataDir({ env: {}, homedir: "/home/alice" }),
            path.join("/home/alice", ".gemini", "antigravity-discord-rpc")
        );
    });

    it("writes files atomically with 0o600 mode and leaves no .tmp leftovers", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fs-atomic-"));
        try {
            const target = path.join(tmpRoot, "nested", "state.json");
            writeFileAtomicSync(target, '{"ok":true}\n', { mode: 0o600 });
            assert.equal(fs.readFileSync(target, "utf8"), '{"ok":true}\n');
            if (process.platform !== "win32") {
                assert.equal(fs.statSync(target).mode & 0o777, 0o600);
            }
            const leftover = fs.readdirSync(path.dirname(target)).filter((f) => f.endsWith(".tmp"));
            assert.deepEqual(leftover, []);

            // Overwrite existing file with Buffer content
            writeFileAtomicSync(target, Buffer.from('{"ok":false}\n', "utf8"));
            assert.equal(fs.readFileSync(target, "utf8"), '{"ok":false}\n');
            const leftoverAfter = fs.readdirSync(path.dirname(target)).filter((f) => f.endsWith(".tmp"));
            assert.deepEqual(leftoverAfter, []);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("rejects hardlinked targets (nlink > 1) and symlinked files or subdirectories", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fs-sec-"));
        try {
            const realFile = path.join(tmpRoot, "real.txt");
            const hardLink = path.join(tmpRoot, "hard.txt");
            fs.writeFileSync(realFile, "secret", "utf8");
            fs.linkSync(realFile, hardLink);
            assert.throws(() => writeFileAtomicSync(hardLink, "overwrite"), /hardlink|non-regular/i);

            assert.equal(assertNotSymlinkSync(path.join(tmpRoot, "missing.txt")), null);
            assert.ok(assertNotSymlinkSync(realFile)?.isFile());

            // Expect directory vs file check
            assert.throws(
                () => assertNoSymlinkInChainSync(realFile, { expectDir: true }),
                /directory/i
            );
            assert.throws(
                () => assertNoSymlinkInChainSync(tmpRoot, { expectDir: false }),
                /non-regular/i
            );

            // Reject path escaping explicit stopRoot
            const outsidePath = path.join(os.tmpdir(), "outside-stop-root.txt");
            assert.throws(
                () => assertNoSymlinkInChainSync(outsidePath, { stopRoot: tmpRoot }),
                /outside stopRoot/i
            );

            const symFile = path.join(tmpRoot, "sym.txt");
            const symType = process.platform === "win32" ? "file" : undefined;
            let fileSymlinkCreated = false;
            try {
                fs.symlinkSync(realFile, symFile, symType);
                fileSymlinkCreated = true;
            } catch (err: any) {
                if (!(process.platform === "win32" && err?.code === "EPERM")) {
                    throw err;
                }
            }
            if (fileSymlinkCreated) {
                assert.throws(() => assertNotSymlinkSync(symFile, "sym"), /symbolic link/i);
                assert.throws(() => assertNoSymlinkInChainSync(symFile), /symbolic link/i);
            }

            // Symlinked subdirectory (junction on Windows works without elevated privileges)
            const realSubDir = path.join(tmpRoot, "real-sub");
            fs.mkdirSync(realSubDir);
            const symSubDir = path.join(tmpRoot, "sym-sub");
            const dirSymType = process.platform === "win32" ? "junction" : "dir";
            let dirSymlinkCreated = false;
            try {
                fs.symlinkSync(realSubDir, symSubDir, dirSymType);
                dirSymlinkCreated = true;
            } catch (err: any) {
                if (!(process.platform === "win32" && err?.code === "EPERM")) {
                    throw err;
                }
            }
            if (dirSymlinkCreated) {
                const nestedThroughSymlink = path.join(symSubDir, "new-dir", "target.txt");
                assert.throws(() => assertNoSymlinkInChainSync(nestedThroughSymlink), /symbolic link/i);
                assert.throws(() => writeFileAtomicSync(nestedThroughSymlink, "bad"), /symbolic link/i);
                assert.equal(fs.existsSync(path.join(realSubDir, "new-dir")), false);
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("normalizes watch directory paths via realpathSync.native without throwing on missing dirs", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fs-watch-"));
        try {
            const resolved = resolveSafeWatchDir(tmpRoot);
            assert.equal(resolved, fs.realpathSync.native(tmpRoot));
            const missing = path.join(tmpRoot, "does-not-exist");
            assert.equal(resolveSafeWatchDir(missing), path.resolve(missing));
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
