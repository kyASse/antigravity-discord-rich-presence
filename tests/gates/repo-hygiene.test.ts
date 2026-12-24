import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Resvg } from "@resvg/resvg-js";

interface VersionSyncResult {
    ok: boolean;
    version?: string;
    issues: string[];
}

interface BumpVersionModule {
    checkVersionSync(rootDir?: string): VersionSyncResult;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const BUMP_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "bump-version.mjs");
const { checkVersionSync } = (await import(pathToFileURL(BUMP_SCRIPT_PATH).href)) as BumpVersionModule;

const BOM_DIRS = ["src", "tests", "scripts", "tools", "sidecars", "skills", "docs"] as const;
const BOM_ROOT_FILES = ["AGENTS.md", "README.md", "plugin.json", "package.json", "hooks.json"] as const;

const IGNORED_LINK_SCHEMES = ["http://", "https://", "mailto:", "file://", "customization://", "sidecar://"] as const;

function walkFiles(dirAbs: string, predicate?: (absPath: string) => boolean): string[] {
    const out: string[] = [];
    if (!fs.existsSync(dirAbs)) return out;

    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
        const fullPath = path.join(dirAbs, entry.name);
        if (entry.isDirectory()) {
            out.push(...walkFiles(fullPath, predicate));
        } else if (entry.isFile() && (!predicate || predicate(fullPath))) {
            out.push(fullPath);
        }
    }
    return out.sort();
}

function listImmediateFiles(dirAbs: string, ext: string): string[] {
    if (!fs.existsSync(dirAbs)) return [];
    return fs
        .readdirSync(dirAbs, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(ext))
        .map((entry) => path.join(dirAbs, entry.name))
        .sort();
}

function toRel(absPath: string): string {
    return path.relative(REPO_ROOT, absPath).replace(/\\/g, "/");
}

function hasUtf8Bom(buf: Buffer): boolean {
    return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

function stripFencedCodeAndInlineCode(markdown: string): Array<{ lineNumber: number; text: string }> {
    const lines = markdown.split(/\r?\n/);
    const result: Array<{ lineNumber: number; text: string }> = [];
    let fenceChar = "";
    let fenceLen = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (fenceChar) {
            const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
            if (closeRe.test(line)) {
                fenceChar = "";
                fenceLen = 0;
            }
            continue;
        }

        const openMatch = /^\s*(```+|~~~+)/.exec(line);
        if (openMatch) {
            fenceChar = openMatch[1][0];
            fenceLen = openMatch[1].length;
            continue;
        }

        // Strip inline code spans (`...`, ``...``, etc.) so literal link examples are skipped.
        const withoutInlineCode = line.replace(/(`+)[^`]*?\1/g, "");
        result.push({ lineNumber: i + 1, text: withoutInlineCode });
    }

    return result;
}

function extractMarkdownLinks(text: string): string[] {
    const targets: string[] = [];
    const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
    for (const match of text.matchAll(linkRe)) {
        const rawInner = match[1].trim();
        if (!rawInner) continue;

        let target: string;
        if (rawInner.startsWith("<")) {
            const closeAngle = rawInner.indexOf(">");
            target = closeAngle === -1 ? rawInner.slice(1) : rawInner.slice(1, closeAngle);
        } else {
            // Strip optional markdown link title (e.g. `path/to/file.md "title"`).
            target = rawInner.split(/\s+/)[0];
        }
        if (target) {
            targets.push(target);
        }
    }
    return targets;
}

function shouldIgnoreLinkTarget(target: string): boolean {
    if (target.startsWith("#")) return true;
    const lower = target.toLowerCase();
    return IGNORED_LINK_SCHEMES.some((scheme) => lower.startsWith(scheme));
}

describe("Repository Hygiene Gate", () => {
    it("confirms package.json and plugin.json version sync via checkVersionSync", () => {
        const result = checkVersionSync(REPO_ROOT);
        assert.equal(result.ok, true, `Version sync issues: ${result.issues.join("; ")}`);
        assert.deepEqual(result.issues, []);
    });

    it("contains zero UTF-8 BOMs across source, tests, tooling, skills, docs, and manifests", () => {
        const filesToCheck: string[] = [];
        for (const dir of BOM_DIRS) {
            filesToCheck.push(...walkFiles(path.join(REPO_ROOT, dir)));
        }
        for (const rootFile of BOM_ROOT_FILES) {
            const absPath = path.join(REPO_ROOT, rootFile);
            if (fs.existsSync(absPath)) {
                filesToCheck.push(absPath);
            }
        }

        const bomViolations: string[] = [];
        for (const filePath of filesToCheck) {
            const buf = fs.readFileSync(filePath);
            if (hasUtf8Bom(buf)) {
                bomViolations.push(toRel(filePath));
            }
        }

        assert.deepEqual(bomViolations, [], `UTF-8 BOM detected in: ${bomViolations.join(", ")}`);
    });

    it("enforces strict LF line endings on bin/*.js, scripts/*.mjs, tools/*.cjs, and sidecars/**/*.mjs", () => {
        const lfTargets = [
            ...listImmediateFiles(path.join(REPO_ROOT, "bin"), ".js"),
            ...listImmediateFiles(path.join(REPO_ROOT, "scripts"), ".mjs"),
            ...listImmediateFiles(path.join(REPO_ROOT, "tools"), ".cjs"),
            ...walkFiles(path.join(REPO_ROOT, "sidecars"), (p) => p.endsWith(".mjs"))
        ];

        assert.ok(lfTargets.length > 0, "Expected LF-enforced files to be discovered");

        const crlfViolations: string[] = [];
        for (const filePath of lfTargets) {
            const content = fs.readFileSync(filePath, "utf8");
            if (content.includes("\r\n")) {
                crlfViolations.push(toRel(filePath));
            }
        }

        assert.deepEqual(crlfViolations, [], `CRLF line endings detected in: ${crlfViolations.join(", ")}`);
    });

    it("resolves all relative Markdown links across README, AGENTS, SKILL, and docs/", () => {
        const mdFiles = [
            path.join(REPO_ROOT, "README.md"),
            path.join(REPO_ROOT, "AGENTS.md"),
            path.join(REPO_ROOT, "skills", "discord-rpc", "SKILL.md"),
            ...walkFiles(path.join(REPO_ROOT, "docs"), (p) => p.endsWith(".md"))
        ].filter((p) => fs.existsSync(p));

        const brokenLinks: string[] = [];
        for (const mdFile of mdFiles) {
            const content = fs.readFileSync(mdFile, "utf8");
            const lines = stripFencedCodeAndInlineCode(content);
            for (const line of lines) {
                for (const rawTarget of extractMarkdownLinks(line.text)) {
                    if (shouldIgnoreLinkTarget(rawTarget)) continue;
                    const withoutFragment = rawTarget.split("#")[0].split("?")[0];
                    if (!withoutFragment) continue;

                    let decodedTarget = withoutFragment;
                    try {
                        decodedTarget = decodeURIComponent(withoutFragment);
                    } catch {
                        // Keep raw target if not valid percent-encoding.
                    }

                    const resolved = path.resolve(path.dirname(mdFile), decodedTarget);
                    if (!fs.existsSync(resolved)) {
                        brokenLinks.push(`${toRel(mdFile)}:${line.lineNumber} -> ${rawTarget}`);
                    }
                }
            }
        }

        assert.deepEqual(brokenLinks, [], `Broken relative Markdown links: ${brokenLinks.join("; ")}`);
    });

    it("validates assets/logo.svg renders cleanly to a square PNG >= 128x128", () => {
        const logoPath = path.join(REPO_ROOT, "assets", "logo.svg");
        assert.ok(fs.existsSync(logoPath), "assets/logo.svg must exist");

        const svgText = fs.readFileSync(logoPath, "utf8");
        assert.match(svgText, /<svg\b/i, "assets/logo.svg must contain <svg");

        const rendered = new Resvg(svgText).render();
        assert.equal(rendered.width, rendered.height, `Expected square logo, got ${rendered.width}x${rendered.height}`);
        assert.ok(rendered.width >= 128, `Expected logo >= 128x128, got ${rendered.width}x${rendered.height}`);
    });
});
