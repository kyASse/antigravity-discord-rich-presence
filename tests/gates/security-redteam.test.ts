import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

interface InstallManifestModule {
    PROTECTED_USER_PATHS: readonly string[];
    isSafeManagedRelPath(relPath: string): boolean;
    isProtectedUserPath(relPath: string, protectedPaths?: readonly string[]): boolean;
}

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const SCAN_DIRS = ["src", "tools", "scripts", "sidecars"] as const;
const CODE_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".cjs"]);

const AV_REDLINE_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
    { label: "-WindowStyle Hidden", regex: /-WindowStyle\s+Hidden\b/i },
    { label: "-EncodedCommand", regex: /-EncodedCommand\b/i },
    { label: "Win32_Process", regex: /\bWin32_Process\b/i },
    { label: "Get-CimInstance", regex: /\bGet-CimInstance\b/i },
    { label: "Add-Type", regex: /\bAdd-Type\b/i },
    { label: "WScript.Shell", regex: /\bWScript\.Shell\b/i }
];

const HOST_DB_ASAR_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
    { label: "app.asar", regex: /\bapp\.asar\b/i },
    { label: "state.vscdb", regex: /\bstate\.vscdb\b/i },
    { label: "conversations/*.db", regex: /conversations[\\/][^\s"'`]*\.db\b/i }
];

const WRITE_CALL_NAMES = [
    "writeFileSync",
    "writeFile",
    "writeFileAtomicSync",
    "appendFileSync",
    "unlinkSync",
    "rmSync",
    "renameSync"
] as const;

const WRITE_CALL_RE = new RegExp(`\\b(?:${WRITE_CALL_NAMES.join("|")})\\s*\\(`);
const CONFIG_JSON_RE = /(?<![a-zA-Z0-9_-])config\.json\b/i;

function isRegexStartAllowed(prevNonWs: string, prevWord: string): boolean {
    if (prevNonWs === "") return true;
    if ("([{:;,=!?&|~^+-*%<>".includes(prevNonWs)) return true;
    return (
        prevWord === "return" ||
        prevWord === "throw" ||
        prevWord === "case" ||
        prevWord === "in" ||
        prevWord === "of" ||
        prevWord === "typeof" ||
        prevWord === "void" ||
        prevWord === "delete" ||
        prevWord === "new" ||
        prevWord === "yield" ||
        prevWord === "await" ||
        prevWord === "do" ||
        prevWord === "else"
    );
}

/**
 * Strips JS/TS comments while preserving strings (including URLs like https://),
 * template literals, and regex literals.
 */
function stripComments(source: string): string {
    let out = "";
    let i = 0;
    const len = source.length;
    let prevNonWs = "";
    let prevWord = "";
    const templateBraceDepths: number[] = [];

    const recordChar = (ch: string) => {
        if (/\s/.test(ch)) return;
        prevNonWs = ch;
        if (!/[a-zA-Z0-9_$]/.test(ch)) {
            prevWord = "";
        }
    };

    const readIdentBack = (endIdx: number): string => {
        let j = endIdx - 1;
        while (j >= 0 && /\s/.test(source[j])) j--;
        const end = j + 1;
        while (j >= 0 && /[a-zA-Z0-9_$]/.test(source[j])) j--;
        return source.slice(j + 1, end);
    };

    while (i < len) {
        const ch = source[i];
        const next = source[i + 1];

        // Single-line comment
        if (ch === "/" && next === "/") {
            i += 2;
            while (i < len && source[i] !== "\n") i++;
            continue;
        }

        // Block comment
        if (ch === "/" && next === "*") {
            i += 2;
            while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
                if (source[i] === "\n") out += "\n";
                i++;
            }
            i += 2;
            out += " ";
            continue;
        }

        // Single or double quoted string
        if (ch === "'" || ch === '"') {
            const quote = ch;
            out += ch;
            i++;
            while (i < len) {
                const c = source[i];
                out += c;
                if (c === "\\" && i + 1 < len) {
                    out += source[i + 1];
                    i += 2;
                    continue;
                }
                i++;
                if (c === quote) break;
            }
            prevNonWs = quote;
            prevWord = "";
            continue;
        }

        // Template literal
        if (ch === "`") {
            out += ch;
            i++;
            while (i < len) {
                const c = source[i];
                if (c === "\\" && i + 1 < len) {
                    out += c + source[i + 1];
                    i += 2;
                    continue;
                }
                if (c === "$" && source[i + 1] === "{") {
                    out += "${";
                    i += 2;
                    templateBraceDepths.push(0);
                    prevNonWs = "{";
                    prevWord = "";
                    break;
                }
                out += c;
                i++;
                if (c === "`") {
                    prevNonWs = "`";
                    prevWord = "";
                    break;
                }
            }
            continue;
        }

        // Expression braces inside template literal
        if (templateBraceDepths.length > 0) {
            if (ch === "{") {
                templateBraceDepths[templateBraceDepths.length - 1]++;
                out += ch;
                recordChar(ch);
                i++;
                continue;
            }
            if (ch === "}") {
                const top = templateBraceDepths[templateBraceDepths.length - 1];
                if (top > 0) {
                    templateBraceDepths[templateBraceDepths.length - 1]--;
                    out += ch;
                    recordChar(ch);
                    i++;
                    continue;
                }
                templateBraceDepths.pop();
                out += ch;
                i++;
                while (i < len) {
                    const c = source[i];
                    if (c === "\\" && i + 1 < len) {
                        out += c + source[i + 1];
                        i += 2;
                        continue;
                    }
                    if (c === "$" && source[i + 1] === "{") {
                        out += "${";
                        i += 2;
                        templateBraceDepths.push(0);
                        prevNonWs = "{";
                        prevWord = "";
                        break;
                    }
                    out += c;
                    i++;
                    if (c === "`") {
                        prevNonWs = "`";
                        prevWord = "";
                        break;
                    }
                }
                continue;
            }
        }

        // Regex literal
        if (ch === "/" && isRegexStartAllowed(prevNonWs, prevWord)) {
            out += ch;
            i++;
            let inCharClass = false;
            while (i < len) {
                const c = source[i];
                out += c;
                if (c === "\\" && i + 1 < len) {
                    out += source[i + 1];
                    i += 2;
                    continue;
                }
                if (c === "[") inCharClass = true;
                else if (c === "]") inCharClass = false;
                else if (c === "/" && !inCharClass) {
                    i++;
                    while (i < len && /[a-zA-Z]/.test(source[i])) {
                        out += source[i];
                        i++;
                    }
                    break;
                } else if (c === "\n") {
                    i++;
                    break;
                }
                i++;
            }
            prevNonWs = "/";
            prevWord = "";
            continue;
        }

        if (/[a-zA-Z0-9_$]/.test(ch)) {
            out += ch;
            i++;
            prevNonWs = ch;
            prevWord = readIdentBack(i);
            continue;
        }

        out += ch;
        recordChar(ch);
        i++;
    }

    return out;
}

function collectCodeFiles(dirAbs: string): string[] {
    const results: string[] = [];
    if (!fs.existsSync(dirAbs)) return results;

    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
        const fullPath = path.join(dirAbs, entry.name);
        if (entry.isDirectory()) {
            results.push(...collectCodeFiles(fullPath));
        } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) {
            results.push(fullPath);
        }
    }
    return results.sort();
}

function toRel(absPath: string): string {
    return path.relative(REPO_ROOT, absPath).replace(/\\/g, "/");
}

const scannedFiles = SCAN_DIRS.flatMap((dir) => collectCodeFiles(path.join(REPO_ROOT, dir))).map((filePath) => {
    const raw = fs.readFileSync(filePath, "utf8");
    return {
        relPath: toRel(filePath),
        raw,
        stripped: stripComments(raw)
    };
});

describe("Security Redteam Gate", () => {
    it("enforces hardened Git flags in src/git.ts", () => {
        const gitSrc = fs.readFileSync(path.join(REPO_ROOT, "src/git.ts"), "utf8");
        const stripped = stripComments(gitSrc);
        const requiredFlags = [
            "protocol.ext.allow=never",
            "submodule.recurse=false",
            "core.fsmonitor=false"
        ];

        for (const flag of requiredFlags) {
            const escapedFlag = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const contiguousRe = new RegExp(`-c\\s+${escapedFlag}`);
            const arrayPairRe = new RegExp(`["']-c["']\\s*,\\s*["']${escapedFlag}["']`);
            assert.ok(
                contiguousRe.test(stripped) || arrayPairRe.test(stripped),
                `src/git.ts must enforce hardened git flag "-c ${flag}"`
            );
        }
    });

    it("enforces windowsHide: true when spawning daemon in src/dispatch.ts", () => {
        const dispatchSrc = fs.readFileSync(path.join(REPO_ROOT, "src/dispatch.ts"), "utf8");
        assert.match(stripComments(dispatchSrc), /\bwindowsHide\s*:\s*true\b/);
    });

    it("contains zero antivirus redline patterns in stripped code across src/, tools/, scripts/, sidecars/", () => {
        const findings: string[] = [];
        for (const file of scannedFiles) {
            for (const rule of AV_REDLINE_PATTERNS) {
                if (rule.regex.test(file.stripped)) {
                    findings.push(`${file.relPath}: matched ${rule.label}`);
                }
            }
        }
        assert.deepEqual(findings, [], `AV redline pattern(s) detected: ${findings.join("; ")}`);
    });

    it("contains zero host DB or ASAR references outside src/sanitizer.ts", () => {
        const findings: string[] = [];
        for (const file of scannedFiles) {
            if (file.relPath === "src/sanitizer.ts") continue;
            for (const rule of HOST_DB_ASAR_PATTERNS) {
                if (rule.regex.test(file.stripped)) {
                    findings.push(`${file.relPath}: matched ${rule.label}`);
                }
            }
        }
        assert.deepEqual(findings, [], `Host DB/ASAR reference(s) detected: ${findings.join("; ")}`);
    });

    it("forbids write operations paired with host config.json across src/, tools/, scripts/, sidecars/", () => {
        const findings: string[] = [];

        for (const file of scannedFiles) {
            if (file.relPath === "src/host-config.ts") {
                if (WRITE_CALL_RE.test(file.stripped)) {
                    findings.push(`${file.relPath}: read-only host-config module must not call file write APIs`);
                }
                continue;
            }

            if (file.relPath === "tools/install-manifest.cjs") {
                const withoutProtectedArray = file.stripped.replace(
                    /const\s+PROTECTED_USER_PATHS\s*=\s*Object\.freeze\(\s*\[[\s\S]*?\]\s*\)/,
                    ""
                );
                if (CONFIG_JSON_RE.test(withoutProtectedArray)) {
                    findings.push(
                        `${file.relPath}: config.json must only appear inside PROTECTED_USER_PATHS`
                    );
                }
                continue;
            }

            if (CONFIG_JSON_RE.test(file.stripped) && WRITE_CALL_RE.test(file.stripped)) {
                findings.push(`${file.relPath}: combines config.json reference with file write/delete call`);
            }
        }

        assert.deepEqual(findings, [], `Potential config.json mutation(s) detected: ${findings.join("; ")}`);
    });

    it("enforces path traversal rejection and protected user path invariants in install-manifest.cjs", () => {
        const manifest = require(path.join(REPO_ROOT, "tools/install-manifest.cjs")) as InstallManifestModule;

        assert.equal(manifest.isSafeManagedRelPath("../escape"), false);
        assert.equal(manifest.isSafeManagedRelPath("..\\escape"), false);
        assert.equal(manifest.isSafeManagedRelPath("bin/../../escape"), false);
        assert.equal(manifest.isSafeManagedRelPath("/absolute/path"), false);
        assert.equal(manifest.isSafeManagedRelPath("C:\\Windows\\system32\\cmd.exe"), false);
        assert.equal(manifest.isSafeManagedRelPath("bin/daemon.js\0.txt"), false);
        assert.equal(manifest.isSafeManagedRelPath("bin/daemon.js"), true);

        assert.ok(manifest.PROTECTED_USER_PATHS.length > 0);
        for (const protectedEntry of manifest.PROTECTED_USER_PATHS) {
            assert.equal(
                manifest.isProtectedUserPath(protectedEntry),
                true,
                `PROTECTED_USER_PATHS entry "${protectedEntry}" must be protected`
            );
            if (protectedEntry.endsWith("/")) {
                const dirName = protectedEntry.slice(0, -1);
                assert.equal(
                    manifest.isProtectedUserPath(dirName),
                    true,
                    `Directory "${dirName}" for protected prefix "${protectedEntry}" must be protected`
                );
                assert.equal(
                    manifest.isProtectedUserPath(`${protectedEntry}nested/secret.json`),
                    true,
                    `Child under protected prefix "${protectedEntry}" must be protected`
                );
            }
        }
    });

    it("enforces strict 127.0.0.1 loopback binding and browser-security checks in src/web-ui-server.ts", () => {
        const webUiSrc = fs.readFileSync(path.join(REPO_ROOT, "src/web-ui-server.ts"), "utf8");
        const stripped = stripComments(webUiSrc);

        const hasDirectLoopbackListen = /\.listen\s*\([^)]*["']127\.0\.0\.1["']/.test(stripped);
        const hasConstLoopbackListen =
            /\bLOOPBACK_HOST\s*=\s*["']127\.0\.0\.1["']/.test(stripped) &&
            /\.listen\s*\([^)]*\bLOOPBACK_HOST\b/.test(stripped);
        assert.ok(
            hasDirectLoopbackListen || hasConstLoopbackListen,
            'src/web-ui-server.ts must call .listen(..., "127.0.0.1")'
        );

        assert.equal(
            /\.listen\s*\([^)]*["'](?:0\.0\.0\.0|::)["']/.test(stripped),
            false,
            'src/web-ui-server.ts must never bind .listen to "0.0.0.0" or "::"'
        );
        assert.equal(
            /["'](?:0\.0\.0\.0|::)["']/.test(stripped),
            false,
            'src/web-ui-server.ts must not contain "0.0.0.0" or "::" bind literals'
        );

        assert.match(stripped, /\btimingSafeEqual\b/, "src/web-ui-server.ts must verify CSRF via timingSafeEqual");
        assert.match(stripped, /x-agy-csrf-token/i, "src/web-ui-server.ts must check X-Agy-Csrf-Token");
        assert.match(stripped, /sec-fetch-site/i, "src/web-ui-server.ts must check Sec-Fetch-Site");
        assert.match(stripped, /\bheaders\.origin\b/i, "src/web-ui-server.ts must check Origin header");
        assert.match(stripped, /\bheaders\.host\b/i, "src/web-ui-server.ts must check Host header");
    });
});
