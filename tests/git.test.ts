import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    getGitInfo,
    getGitInfoWithMeta,
    buildBranchUrl,
    HARDENED_GIT_FLAGS,
    isGitTimeoutError
} from "../src/git";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";

describe("Git Info Reader", () => {
    it("extracts git metadata for the current workspace", async () => {
        const info = await getGitInfo(process.cwd());
        assert.ok(info.branch !== undefined || info.repoName !== undefined);
        if (info.remoteUrl) {
            assert.ok(!info.remoteUrl.includes("@"));
        }
    });

    it("returns empty object gracefully for non-git directories", async () => {
        const tempRoot = path.parse(process.cwd()).root;
        const info = await getGitInfo(tempRoot);
        assert.deepEqual(info, {});
    });

    it("extracts and sanitizes metadata from a repo with remote credentials", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-info-test-"));
        try {
            execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync(
                "git",
                ["config", "remote.origin.url", "https://oauth2:ghp_secretToken12345@github.com/my-org/my-project.git"],
                { cwd: tmpDir, stdio: "ignore" }
            );
            fs.writeFileSync(path.join(tmpDir, "README.md"), "# Test");
            execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "initial commit"], { cwd: tmpDir, stdio: "ignore" });

            const info = await getGitInfo(tmpDir);
            assert.ok(info.branch);
            assert.equal(info.repoName, "my-project");
            assert.equal(info.remoteUrl, "https://github.com/my-org/my-project");
            assert.ok(!info.remoteUrl.includes("ghp_secretToken12345"));
            assert.ok(!info.remoteUrl.includes("@"));

            // Detached HEAD should not report literal "HEAD" as branch
            const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpDir, encoding: "utf-8" }).trim();
            execFileSync("git", ["checkout", commitSha], { cwd: tmpDir, stdio: "ignore" });
            const detachedInfo = await getGitInfo(tmpDir);
            assert.equal(detachedInfo.branch, undefined);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
    });

    it("returns empty object gracefully for invalid, empty, or non-existent paths", async () => {
        assert.deepEqual(await getGitInfo(""), {});
        // @ts-expect-error testing invalid type
        assert.deepEqual(await getGitInfo(null), {});
        // @ts-expect-error testing invalid type
        assert.deepEqual(await getGitInfo(undefined), {});
        assert.deepEqual(await getGitInfo(path.join(os.tmpdir(), "non-existent-dir-123456789")), {});
    });

    it("builds host-aware branch URLs only when upstream tracking exists and URL is valid <= 512 chars", () => {
        assert.equal(
            buildBranchUrl("https://github.com/org/repo", "main", true),
            "https://github.com/org/repo/tree/main"
        );
        assert.equal(
            buildBranchUrl("https://github.com/org/repo/", "feat/issue#42 space%test", true),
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
            fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
    });

    it("exports exact HARDENED_GIT_FLAGS and classifies git timeout errors", () => {
        assert.deepEqual(HARDENED_GIT_FLAGS, [
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "submodule.recurse=false",
            "-c",
            "core.fsmonitor=false"
        ]);

        assert.equal(isGitTimeoutError({ killed: true }), true);
        assert.equal(isGitTimeoutError({ code: "ETIMEDOUT" }), true);
        assert.equal(isGitTimeoutError({ code: 128 }), false);
        assert.equal(isGitTimeoutError({ killed: false, code: 1 }), false);
        assert.equal(isGitTimeoutError(null), false);
        assert.equal(isGitTimeoutError(undefined), false);
    });

    it("returns { info: {}, timedOut: false } for non-git directories via getGitInfoWithMeta", async () => {
        const nonGitTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "non-git-meta-"));
        try {
            const result = await getGitInfoWithMeta(nonGitTmpDir);
            assert.deepEqual(result, { info: {}, timedOut: false });
        } finally {
            fs.rmSync(nonGitTmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
    });

    it("forwards HARDENED_GIT_FLAGS and propagates timedOut from execGitFn", async () => {
        const calls: Array<{ args: string[]; cwd: string; timeoutMs: number }> = [];
        const result = await getGitInfoWithMeta("/mock/repo", {
            timeoutMs: 1234,
            execGitFn: async (args, cwd, timeoutMs) => {
                calls.push({ args, cwd, timeoutMs });
                if (args.includes("--abbrev-ref") && args.includes("HEAD")) {
                    return { value: "main", timedOut: false };
                }
                if (args.includes("remote.origin.url")) {
                    return { value: undefined, timedOut: true };
                }
                if (args.includes("--show-toplevel")) {
                    return { value: "/mock/repo", timedOut: false };
                }
                return { value: undefined, timedOut: false };
            }
        });

        assert.equal(calls.length, 4);
        for (const call of calls) {
            assert.deepEqual(call.args.slice(0, HARDENED_GIT_FLAGS.length), [...HARDENED_GIT_FLAGS]);
            assert.equal(call.cwd, "/mock/repo");
            assert.equal(call.timeoutMs, 1234);
        }
        assert.equal(result.timedOut, true);
        assert.equal(result.info.branch, "main");
        assert.equal(result.info.repoName, "repo");
    });

    it("never executes a malicious core.fsmonitor hook configured in a temp repo", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-hardened-fsmonitor-"));
        try {
            execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmpDir, stdio: "ignore" });
            fs.writeFileSync(path.join(tmpDir, "README.md"), "# Test");
            execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });

            const markerPath = path.join(tmpDir, "fsmonitor-executed.txt").replace(/\\/g, "/");
            const hookCmd = `node -e "require('fs').writeFileSync('${markerPath}', 'executed')"`;
            execFileSync("git", ["config", "core.fsmonitor", hookCmd], { cwd: tmpDir, stdio: "ignore" });

            const result = await getGitInfoWithMeta(tmpDir);
            assert.equal(result.timedOut, false);
            assert.ok(result.info.branch);
            assert.equal(fs.existsSync(markerPath), false);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
    });
});
