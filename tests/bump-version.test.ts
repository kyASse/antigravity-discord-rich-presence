import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Resvg } from "@resvg/resvg-js";

interface ParsedSemver {
    version: string;
    major: number;
    minor: number;
    patch: number;
    prerelease: string | null;
}

interface VersionSyncResult {
    ok: boolean;
    version?: string;
    issues: string[];
}

interface BumpVersionResult {
    version: string;
    updatedFiles: string[];
}

interface BumpVersionModule {
    parseSemver(raw: string): ParsedSemver | null;
    checkChangelogHygiene(changelogText: string, expectedVersion?: string): string[];
    checkVersionSync(rootDir?: string): VersionSyncResult;
    bumpVersion(rootDir: string, newVersion: string, options?: { dryRun?: boolean }): BumpVersionResult;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BUMP_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "bump-version.mjs");
const LOGO_SVG_PATH = path.join(REPO_ROOT, "assets", "logo.svg");

const {
    bumpVersion,
    checkChangelogHygiene,
    checkVersionSync,
    parseSemver
} = (await import(pathToFileURL(BUMP_SCRIPT_PATH).href)) as BumpVersionModule;

describe("bump-version SSOT & logo assets", () => {
    const tempDirs: string[] = [];

    function makeTempProject({
        pkgVersion = "1.5.0",
        pluginVersion = "1.5.0",
        changelog = undefined as string | undefined,
        crlf = false
    } = {}): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bump-"));
        tempDirs.push(dir);
        const eol = crlf ? "\r\n" : "\n";

        const pkgText = JSON.stringify(
            {
                name: "antigravity-discord-presence",
                version: pkgVersion,
                description: "Test package"
            },
            null,
            2
        ).replace(/\n/g, eol) + eol;

        const pluginText = JSON.stringify(
            {
                name: "antigravity-discord-presence",
                displayName: "Antigravity Discord Rich Presence",
                version: pluginVersion,
                description: "Test plugin"
            },
            null,
            2
        ).replace(/\n/g, eol) + eol;

        fs.writeFileSync(path.join(dir, "package.json"), pkgText, "utf8");
        fs.writeFileSync(path.join(dir, "plugin.json"), pluginText, "utf8");

        if (changelog !== undefined) {
            fs.writeFileSync(path.join(dir, "CHANGELOG.md"), changelog, "utf8");
        }
        return dir;
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    describe("parseSemver", () => {
        it("parses valid SemVer with optional v prefix and prerelease", () => {
            assert.deepEqual(parseSemver("v1.6.0-beta.2"), {
                version: "1.6.0-beta.2",
                major: 1,
                minor: 6,
                patch: 0,
                prerelease: "beta.2"
            });

            assert.deepEqual(parseSemver("1.5.0"), {
                version: "1.5.0",
                major: 1,
                minor: 5,
                patch: 0,
                prerelease: null
            });

            assert.deepEqual(parseSemver("0.0.1"), {
                version: "0.0.1",
                major: 0,
                minor: 0,
                patch: 1,
                prerelease: null
            });
        });

        it("returns null for invalid SemVer strings", () => {
            for (const bad of ["1.2", "abc", "01.2.3", "1.02.3", "1.2.3-", "1.2.3.4", "", "vv1.2.3"]) {
                assert.equal(parseSemver(bad), null, `Expected null for "${bad}"`);
            }
        });
    });

    describe("checkChangelogHygiene", () => {
        it("passes a clean changelog with expected heading and blank line before ---", () => {
            const clean = [
                "# Changelog",
                "",
                "## [1.6.0] - 2026-12-21",
                "",
                "- Added native sidecar mode.",
                "",
                "---",
                "",
                "## [1.5.0]",
                "",
                "- Previous release."
            ].join("\n");

            assert.deepEqual(checkChangelogHygiene(clean, "1.6.0"), []);
        });

        it("catches missing expected version heading", () => {
            const missing = [
                "# Changelog",
                "",
                "## [1.5.0]",
                "",
                "- Previous release."
            ].join("\n");

            const issues = checkChangelogHygiene(missing, "1.6.0");
            assert.ok(issues.length > 0);
            assert.ok(issues.some((issue) => issue.includes("1.6.0")));
        });

        it("catches Setext heading glue and ignores --- inside fenced code blocks", () => {
            const glued = [
                "## [1.6.0]",
                "",
                "Some line",
                "---",
                "",
                "More text"
            ].join("\n");

            const glueIssues = checkChangelogHygiene(glued, "1.6.0");
            assert.ok(glueIssues.length > 0);
            assert.ok(glueIssues.some((issue) => /setext|blank line/i.test(issue)));

            const fenced = [
                "## [1.6.0]",
                "",
                "```markdown",
                "Some line",
                "---",
                "Another line",
                "===",
                "```",
                "",
                "~~~yaml",
                "key: value",
                "---",
                "~~~"
            ].join("\n");

            assert.deepEqual(checkChangelogHygiene(fenced, "1.6.0"), []);
        });
    });

    describe("checkVersionSync", () => {
        it("passes when package.json and plugin.json versions match valid SemVer", () => {
            const root = makeTempProject({ pkgVersion: "1.5.0", pluginVersion: "1.5.0" });
            const res = checkVersionSync(root);
            assert.equal(res.ok, true);
            assert.equal(res.version, "1.5.0");
            assert.deepEqual(res.issues, []);
        });

        it("fails on version mismatch or invalid SemVer", () => {
            const mismatchRoot = makeTempProject({ pkgVersion: "1.5.0", pluginVersion: "1.6.0" });
            const mismatchRes = checkVersionSync(mismatchRoot);
            assert.equal(mismatchRes.ok, false);
            assert.ok(mismatchRes.issues.some((i) => /mismatch/i.test(i)));

            const invalidRoot = makeTempProject({ pkgVersion: "01.5.0", pluginVersion: "01.5.0" });
            const invalidRes = checkVersionSync(invalidRoot);
            assert.equal(invalidRes.ok, false);
            assert.ok(invalidRes.issues.length > 0);
        });

        it("validates CHANGELOG.md when present", () => {
            const badChangelogRoot = makeTempProject({
                pkgVersion: "1.6.0",
                pluginVersion: "1.6.0",
                changelog: "## [1.6.0]\nSome line\n---\n"
            });
            const res = checkVersionSync(badChangelogRoot);
            assert.equal(res.ok, false);
            assert.ok(res.issues.length > 0);
        });
    });

    describe("bumpVersion", () => {
        it("leaves files untouched when dryRun is true", () => {
            const root = makeTempProject({ pkgVersion: "1.5.0", pluginVersion: "1.5.0" });
            const beforePkg = fs.readFileSync(path.join(root, "package.json"), "utf8");
            const beforePlugin = fs.readFileSync(path.join(root, "plugin.json"), "utf8");

            const res = bumpVersion(root, "2.0.0", { dryRun: true });
            assert.equal(res.version, "2.0.0");
            assert.deepEqual(res.updatedFiles, ["package.json", "plugin.json"]);
            assert.equal(fs.readFileSync(path.join(root, "package.json"), "utf8"), beforePkg);
            assert.equal(fs.readFileSync(path.join(root, "plugin.json"), "utf8"), beforePlugin);
        });

        it("updates package.json and plugin.json with LF endings and zero BOM", () => {
            const root = makeTempProject({ pkgVersion: "1.5.0", pluginVersion: "1.5.0", crlf: true });
            const res = bumpVersion(root, "2.0.0");
            assert.equal(res.version, "2.0.0");
            assert.deepEqual(res.updatedFiles, ["package.json", "plugin.json"]);

            for (const rel of ["package.json", "plugin.json"]) {
                const rawBuf = fs.readFileSync(path.join(root, rel));
                assert.ok(
                    !(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf),
                    `${rel} must not contain UTF-8 BOM`
                );
                const text = rawBuf.toString("utf8");
                assert.ok(!text.includes("\r\n"), `${rel} must use LF endings`);
                const parsed = JSON.parse(text) as { version: string };
                assert.equal(parsed.version, "2.0.0");
            }
        });

        it("throws on invalid SemVer", () => {
            const root = makeTempProject();
            assert.throws(() => bumpVersion(root, "not-a-semver"), /semver/i);
        });
    });

    describe("CLI", () => {
        it("supports --check and <newVersion> [--dry-run] from CLI", () => {
            const root = makeTempProject({ pkgVersion: "1.5.0", pluginVersion: "1.5.0" });

            const checkOut = execFileSync(process.execPath, [BUMP_SCRIPT_PATH, "--check"], {
                cwd: root,
                encoding: "utf8"
            });
            assert.match(checkOut, /1\.5\.0/);

            execFileSync(process.execPath, [BUMP_SCRIPT_PATH, "2.0.0", "--dry-run"], {
                cwd: root,
                encoding: "utf8"
            });
            assert.equal(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version, "1.5.0");

            execFileSync(process.execPath, [BUMP_SCRIPT_PATH, "2.0.0"], {
                cwd: root,
                encoding: "utf8"
            });
            assert.equal(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version, "2.0.0");
            assert.equal(JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8")).version, "2.0.0");
        });
    });

    describe("assets/logo.svg", () => {
        it("exists, has <svg root, and renders via @resvg/resvg-js to a square image >= 128x128", () => {
            assert.ok(fs.existsSync(LOGO_SVG_PATH), "assets/logo.svg must exist");
            const rawBuf = fs.readFileSync(LOGO_SVG_PATH);
            assert.ok(
                !(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf),
                "assets/logo.svg must not contain UTF-8 BOM"
            );
            const svgText = rawBuf.toString("utf8");
            assert.ok(!svgText.includes("\r\n"), "assets/logo.svg must use LF line endings");
            assert.match(svgText.trimStart(), /^<svg\b/i);

            const resvg = new Resvg(svgText);
            const rendered = resvg.render();
            assert.equal(rendered.width, rendered.height);
            assert.ok(rendered.width >= 128, `Expected square logo >= 128px, got ${rendered.width}x${rendered.height}`);
        });
    });
});
