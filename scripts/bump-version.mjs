#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_REGEX =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const MANAGED_VERSION_FILES = ["package.json", "plugin.json"];

function stripBom(text) {
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectJsonIndent(rawText) {
    const match = /\n([ \t]+)"[^"]+"\s*:/.exec(rawText);
    if (!match) {
        return 2;
    }
    const indent = match[1];
    return indent.includes("\t") ? "\t" : indent.length;
}

function readJsonManifest(filePath, label) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`Missing ${label} at ${filePath}`);
    }
    const raw = stripBom(fs.readFileSync(filePath, "utf8"));
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Invalid JSON in ${label}: ${msg}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${label} must contain a JSON object`);
    }
    return {
        data: parsed,
        indent: detectJsonIndent(raw)
    };
}

/**
 * Parses a SemVer 2.0.0 string (accepting an optional single leading "v").
 * Returns `{ version, major, minor, patch, prerelease }` or `null` if invalid.
 */
export function parseSemver(raw) {
    if (typeof raw !== "string") {
        return null;
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        return null;
    }
    const normalized = trimmed.replace(/^v/i, "");
    const match = SEMVER_REGEX.exec(normalized);
    if (!match) {
        return null;
    }
    return {
        version: normalized,
        major: Number.parseInt(match[1], 10),
        minor: Number.parseInt(match[2], 10),
        patch: Number.parseInt(match[3], 10),
        prerelease: match[4] ?? null
    };
}

/**
 * Validates CHANGELOG.md content for Setext heading glue and expected release heading.
 * Ignores `---` and `===` inside fenced code blocks (``` or ~~~).
 */
export function checkChangelogHygiene(changelogText, expectedVersion) {
    if (typeof changelogText !== "string") {
        return ["CHANGELOG content must be a string"];
    }

    const issues = [];
    const lines = changelogText.split(/\r?\n/);
    let fenceChar = "";
    let fenceLength = 0;
    let prevWasFenced = false;
    const nonFencedLines = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (fenceChar) {
            nonFencedLines.push(null);
            const closeMatch = new RegExp(`^\\s*${fenceChar}{${fenceLength},}\\s*$`).exec(line);
            if (closeMatch) {
                fenceChar = "";
                fenceLength = 0;
            }
            prevWasFenced = true;
            continue;
        }

        const openMatch = /^\s*(```+|~~~+)/.exec(line);
        if (openMatch) {
            fenceChar = openMatch[1][0];
            fenceLength = openMatch[1].length;
            nonFencedLines.push(null);
            prevWasFenced = true;
            continue;
        }

        nonFencedLines.push(line);

        if (i > 0 && !prevWasFenced && /^\s*(?:-{3,}|={3,})\s*$/.test(line)) {
            const prevLine = lines[i - 1];
            if (prevLine.trim() !== "") {
                issues.push(
                    `Line ${i + 1}: Setext heading glue detected ("${line.trim()}" directly follows non-blank line) — insert a blank line before the divider`
                );
            }
        }

        prevWasFenced = false;
    }

    if (expectedVersion !== undefined && expectedVersion !== null && String(expectedVersion).trim() !== "") {
        const parsedExpected = parseSemver(String(expectedVersion));
        const target = parsedExpected ? parsedExpected.version : String(expectedVersion).trim().replace(/^v/i, "");
        const headingRe = new RegExp(`^##\\s+\\[${escapeRegExp(target)}\\](?:$|\\s|-)`);
        const hasHeading = nonFencedLines.some((line) => line !== null && headingRe.test(line));
        if (!hasHeading) {
            issues.push(`Missing CHANGELOG heading "## [${target}]"`);
        }
    }

    return issues;
}

/**
 * Verifies SemVer validity and version parity across package.json and plugin.json
 * (plus CHANGELOG.md hygiene when present).
 */
export function checkVersionSync(rootDir = process.cwd()) {
    const issues = [];
    let pkgData = null;
    let pluginData = null;

    try {
        pkgData = readJsonManifest(path.join(rootDir, "package.json"), "package.json").data;
    } catch (err) {
        issues.push(err instanceof Error ? err.message : String(err));
    }

    try {
        pluginData = readJsonManifest(path.join(rootDir, "plugin.json"), "plugin.json").data;
    } catch (err) {
        issues.push(err instanceof Error ? err.message : String(err));
    }

    let parsedPkg = null;
    if (pkgData) {
        const rawPkgVersion = pkgData.version;
        parsedPkg = typeof rawPkgVersion === "string" ? parseSemver(rawPkgVersion) : null;
        if (!parsedPkg || parsedPkg.version !== rawPkgVersion) {
            issues.push(`Invalid or non-canonical SemVer in package.json#version: ${JSON.stringify(rawPkgVersion)}`);
            parsedPkg = null;
        }
    }

    let parsedPlugin = null;
    if (pluginData) {
        const rawPluginVersion = pluginData.version;
        parsedPlugin = typeof rawPluginVersion === "string" ? parseSemver(rawPluginVersion) : null;
        if (!parsedPlugin || parsedPlugin.version !== rawPluginVersion) {
            issues.push(`Invalid or non-canonical SemVer in plugin.json#version: ${JSON.stringify(rawPluginVersion)}`);
            parsedPlugin = null;
        }
    }

    if (pkgData && pluginData && typeof pkgData.version === "string" && typeof pluginData.version === "string") {
        if (pkgData.version !== pluginData.version) {
            issues.push(`Version mismatch: package.json (${pkgData.version}) !== plugin.json (${pluginData.version})`);
        }
    }

    const changelogPath = path.join(rootDir, "CHANGELOG.md");
    if (fs.existsSync(changelogPath)) {
        const changelogText = stripBom(fs.readFileSync(changelogPath, "utf8"));
        issues.push(...checkChangelogHygiene(changelogText, parsedPkg ? parsedPkg.version : undefined));
    }

    return {
        ok: issues.length === 0,
        ...(parsedPkg ? { version: parsedPkg.version } : parsedPlugin ? { version: parsedPlugin.version } : {}),
        issues
    };
}

/**
 * Synchronizes package.json and plugin.json to `newVersion` using LF endings and zero BOM.
 */
export function bumpVersion(rootDir, newVersion, options = {}) {
    const parsed = parseSemver(newVersion);
    if (!parsed) {
        throw new Error(`Invalid SemVer version: ${JSON.stringify(newVersion)}`);
    }

    const dryRun = Boolean(options?.dryRun);
    const manifests = MANAGED_VERSION_FILES.map((relPath) => {
        const fullPath = path.join(rootDir, relPath);
        const { data, indent } = readJsonManifest(fullPath, relPath);
        data.version = parsed.version;
        const serialized = `${JSON.stringify(data, null, indent).replace(/\r\n/g, "\n")}\n`;
        return { relPath, fullPath, serialized };
    });

    if (!dryRun) {
        for (const item of manifests) {
            fs.writeFileSync(item.fullPath, item.serialized, "utf8");
        }
    }

    return {
        version: parsed.version,
        updatedFiles: manifests.map((item) => item.relPath)
    };
}

const USAGE_TEXT = [
    "Usage:",
    "  node scripts/bump-version.mjs --check",
    "  node scripts/bump-version.mjs <newVersion> [--dry-run]"
].join("\n");

function runCli(argv = process.argv.slice(2), rootDir = process.cwd()) {
    let check = false;
    let dryRun = false;
    let help = false;
    const positionals = [];

    for (const arg of argv) {
        if (arg === "--help" || arg === "-h") {
            help = true;
        } else if (arg === "--check") {
            check = true;
        } else if (arg === "--dry-run") {
            dryRun = true;
        } else if (arg.startsWith("-")) {
            process.stderr.write(`Unknown flag: ${arg}\n${USAGE_TEXT}\n`);
            return 1;
        } else {
            positionals.push(arg);
        }
    }

    if (help) {
        process.stdout.write(`${USAGE_TEXT}\n`);
        return 0;
    }

    if (check) {
        if (dryRun || positionals.length > 0) {
            process.stderr.write(`--check cannot be combined with a version or --dry-run\n${USAGE_TEXT}\n`);
            return 1;
        }
        const result = checkVersionSync(rootDir);
        if (!result.ok) {
            for (const issue of result.issues) {
                process.stderr.write(`Version check failed: ${issue}\n`);
            }
            return 1;
        }
        process.stdout.write(`Version sync OK (${result.version})\n`);
        return 0;
    }

    if (positionals.length !== 1) {
        process.stderr.write(`Expected exactly one <newVersion> argument or --check\n${USAGE_TEXT}\n`);
        return 1;
    }

    try {
        const result = bumpVersion(rootDir, positionals[0], { dryRun });
        const prefix = dryRun ? "[dry-run] Would update" : "Updated";
        process.stdout.write(`${prefix} ${result.updatedFiles.join(", ")} to ${result.version}\n`);
        return 0;
    } catch (err) {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
    }
}

let isDirectExecution = false;
if (process.argv[1]) {
    try {
        isDirectExecution = pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
    } catch {
        isDirectExecution = false;
    }
}

if (isDirectExecution) {
    process.exitCode = runCli();
}
