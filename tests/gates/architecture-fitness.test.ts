import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const SRC_DIR = path.join(REPO_ROOT, "src");

const LAYER_L0 = new Set(["config-schema", "sanitizer", "fs-atomic", "circuit-breaker"]);
const LAYER_L1 = new Set([
    "types",
    "logger",
    "pid-lock",
    "host-config",
    "git",
    "techstack",
    "webhook",
    "ipc",
    "discord-ipc",
    "web-ui-html"
]);
const LAYER_L2 = new Set(["config", "state", "web-ui-server"]);
const LAYER_L3 = new Set(["dispatch", "daemon", "cli"]);

const OFFICIAL_PLUGIN_KEYS = new Set([
    "name",
    "displayName",
    "version",
    "description",
    "author",
    "homepage",
    "repository",
    "logo",
    "suggestedPrompts",
    "disabled"
]);
const ALLOWED_LOGO_EXTS = new Set([".svg", ".png", ".jpg", ".jpeg", ".webp"]);

interface ParsedImport {
    specifier: string;
    isTypeOnly: boolean;
    kind: "import" | "export" | "dynamic";
}

function getLayer(moduleName: string): "L0" | "L1" | "L2" | "L3" | null {
    if (LAYER_L0.has(moduleName)) return "L0";
    if (LAYER_L1.has(moduleName)) return "L1";
    if (LAYER_L2.has(moduleName)) return "L2";
    if (LAYER_L3.has(moduleName)) return "L3";
    return null;
}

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
 * Strips line and block comments while preserving strings, template literals, and regex literals.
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

        // Single/double quoted string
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

        // Template literal start or resume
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

        // Brace tracking inside template expressions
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

function areAllNamedSpecifiersTypeOnly(clause: string): boolean {
    const trimmed = clause.trim();
    if (trimmed.length === 0) return false;

    const braceStart = trimmed.indexOf("{");
    const braceEnd = trimmed.lastIndexOf("}");
    if (braceStart === -1 || braceEnd === -1 || braceEnd < braceStart) {
        return false;
    }

    // Check for default or namespace import outside braces (e.g. `import Foo, { type Bar } from ...`)
    const beforeBrace = trimmed.slice(0, braceStart).replace(/,/g, "").trim();
    const afterBrace = trimmed.slice(braceEnd + 1).replace(/,/g, "").trim();
    if (beforeBrace.length > 0 || afterBrace.length > 0) {
        return false;
    }

    const inner = trimmed.slice(braceStart + 1, braceEnd).trim();
    if (inner.length === 0) return false;

    const specifiers = inner
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    return specifiers.length > 0 && specifiers.every((spec) => /^type\s+/.test(spec));
}

function parseModuleImports(source: string): ParsedImport[] {
    const code = stripComments(source);
    const results: ParsedImport[] = [];

    // Static import statements: `import ... from "spec"` and side-effect `import "spec"`
    const sideEffectRe = /(?:^|[;\n}])\s*import\s+["']([^"']+)["']/g;
    for (const match of code.matchAll(sideEffectRe)) {
        results.push({ specifier: match[1], isTypeOnly: false, kind: "import" });
    }

    const importFromRe = /(?:^|[;\n}])\s*import\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
    for (const match of code.matchAll(importFromRe)) {
        const clause = match[1].trim();
        const specifier = match[2];
        const isTypeOnly = /^type\b/.test(clause) || areAllNamedSpecifiersTypeOnly(clause);
        results.push({ specifier, isTypeOnly, kind: "import" });
    }

    // Re-export statements: `export ... from "spec"`
    const exportFromRe = /(?:^|[;\n}])\s*export\s+(?!declare\b)([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
    for (const match of code.matchAll(exportFromRe)) {
        const clause = match[1].trim();
        const specifier = match[2];
        const isTypeOnly = /^type\b/.test(clause) || areAllNamedSpecifiersTypeOnly(clause);
        results.push({ specifier, isTypeOnly, kind: "export" });
    }

    // Dynamic imports: `import("spec")`
    const dynamicImportRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
    for (const match of code.matchAll(dynamicImportRe)) {
        results.push({ specifier: match[1], isTypeOnly: false, kind: "dynamic" });
    }

    return results;
}

function resolveLocalModuleName(fromFile: string, specifier: string): string | null {
    if (!specifier.startsWith(".")) return null;
    const resolved = path.resolve(path.dirname(fromFile), specifier);
    const rel = path.relative(SRC_DIR, resolved).replace(/\\/g, "/");
    return rel.replace(/\.(?:js|ts|mjs|mts)$/, "");
}

function parseYamlFrontmatter(markdown: string): Record<string, string> | null {
    const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
    if (!match) return null;

    const lines = match[1].split("\n");
    const result: Record<string, string> = {};
    let currentKey: string | null = null;

    for (const line of lines) {
        const keyMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
        if (keyMatch) {
            currentKey = keyMatch[1];
            const rawVal = keyMatch[2].trim();
            if (rawVal === ">" || rawVal === ">-" || rawVal === "|" || rawVal === "|-") {
                result[currentKey] = "";
            } else {
                result[currentKey] = rawVal.replace(/^["']|["']$/g, "");
            }
        } else if (currentKey && /^\s+/.test(line)) {
            const addition = line.trim();
            if (addition.length > 0) {
                result[currentKey] = result[currentKey] ? `${result[currentKey]} ${addition}` : addition;
            }
        }
    }

    return result;
}

function findDuplicateObjectKeys(jsonText: string): string[] {
    const duplicates: string[] = [];
    const stack: Array<Set<string> | null> = [];
    let i = 0;

    while (i < jsonText.length) {
        const ch = jsonText[i];
        if (ch === "{") {
            stack.push(new Set());
            i++;
            continue;
        }
        if (ch === "[") {
            stack.push(null);
            i++;
            continue;
        }
        if (ch === "}" || ch === "]") {
            stack.pop();
            i++;
            continue;
        }
        if (ch === '"') {
            let end = i + 1;
            let raw = "";
            while (end < jsonText.length) {
                const c = jsonText[end];
                if (c === "\\" && end + 1 < jsonText.length) {
                    raw += c + jsonText[end + 1];
                    end += 2;
                    continue;
                }
                if (c === '"') break;
                raw += c;
                end++;
            }
            let after = end + 1;
            while (after < jsonText.length && /\s/.test(jsonText[after])) after++;
            const currentObj = stack[stack.length - 1];
            if (jsonText[after] === ":" && currentObj instanceof Set) {
                const key = JSON.parse(`"${raw}"`) as string;
                if (currentObj.has(key)) {
                    duplicates.push(key);
                } else {
                    currentObj.add(key);
                }
            }
            i = end + 1;
            continue;
        }
        i++;
    }

    return duplicates;
}

const srcFiles = fs
    .readdirSync(SRC_DIR)
    .filter((name) => name.endsWith(".ts"))
    .sort();

const srcModules = new Map<string, { filePath: string; imports: ParsedImport[] }>();
for (const fileName of srcFiles) {
    const moduleName = fileName.replace(/\.ts$/, "");
    const filePath = path.join(SRC_DIR, fileName);
    const source = fs.readFileSync(filePath, "utf8");
    srcModules.set(moduleName, { filePath, imports: parseModuleImports(source) });
}

describe("Architecture Fitness Gate", () => {
    it("assigns every src/*.ts module to a known layer L0-L3", () => {
        for (const moduleName of srcModules.keys()) {
            assert.ok(
                getLayer(moduleName) !== null,
                `Module src/${moduleName}.ts is not classified in L0-L3 layering DAG`
            );
        }
    });

    it("has zero circular runtime dependencies across src/*.ts", () => {
        const runtimeGraph = new Map<string, string[]>();
        for (const [moduleName, entry] of srcModules.entries()) {
            const deps = new Set<string>();
            for (const imp of entry.imports) {
                if (imp.isTypeOnly) continue;
                const target = resolveLocalModuleName(entry.filePath, imp.specifier);
                if (target && srcModules.has(target)) {
                    deps.add(target);
                }
            }
            runtimeGraph.set(moduleName, [...deps].sort());
        }

        const state = new Map<string, "visiting" | "visited">();
        const stack: string[] = [];
        const cycles: string[] = [];

        const dfs = (node: string) => {
            state.set(node, "visiting");
            stack.push(node);
            for (const neighbor of runtimeGraph.get(node) ?? []) {
                const neighborState = state.get(neighbor);
                if (neighborState === "visiting") {
                    const idx = stack.indexOf(neighbor);
                    cycles.push([...stack.slice(idx), neighbor].join(" -> "));
                } else if (!neighborState) {
                    dfs(neighbor);
                }
            }
            stack.pop();
            state.set(node, "visited");
        };

        for (const node of [...runtimeGraph.keys()].sort()) {
            if (!state.has(node)) {
                dfs(node);
            }
        }

        assert.deepEqual(cycles, [], `Circular runtime dependencies detected: ${cycles.join("; ")}`);
    });

    it("enforces L0 isolation (node:* only at runtime, zero L1-L3 imports)", () => {
        for (const moduleName of LAYER_L0) {
            const entry = srcModules.get(moduleName);
            assert.ok(entry, `Missing expected L0 module src/${moduleName}.ts`);

            for (const imp of entry.imports) {
                if (!imp.isTypeOnly) {
                    assert.ok(
                        imp.specifier.startsWith("node:"),
                        `L0 module src/${moduleName}.ts must not have non-node runtime import "${imp.specifier}"`
                    );
                }

                const target = resolveLocalModuleName(entry.filePath, imp.specifier);
                if (target) {
                    const targetLayer = getLayer(target);
                    assert.equal(
                        targetLayer,
                        "L0",
                        `L0 module src/${moduleName}.ts must not import ${targetLayer ?? "unknown"} module "${imp.specifier}"`
                    );
                }
            }
        }
    });

    it("enforces L1 never imports L2 or L3", () => {
        for (const moduleName of LAYER_L1) {
            const entry = srcModules.get(moduleName);
            assert.ok(entry, `Missing expected L1 module src/${moduleName}.ts`);

            for (const imp of entry.imports) {
                const target = resolveLocalModuleName(entry.filePath, imp.specifier);
                if (!target) continue;
                const targetLayer = getLayer(target);
                assert.ok(
                    targetLayer !== "L2" && targetLayer !== "L3",
                    `L1 module src/${moduleName}.ts must not import ${targetLayer} module "${imp.specifier}"`
                );
            }
        }
    });

    it("restricts src/dispatch.ts to node:*, ./ipc.js, and ./types.js only", () => {
        const entry = srcModules.get("dispatch");
        assert.ok(entry, "Missing src/dispatch.ts");

        const allowedLocal = new Set(["./ipc.js", "./types.js"]);
        for (const imp of entry.imports) {
            const ok = imp.specifier.startsWith("node:") || allowedLocal.has(imp.specifier);
            assert.ok(
                ok,
                `src/dispatch.ts has forbidden import "${imp.specifier}" (only node:*, ./ipc.js, ./types.js allowed)`
            );
        }
    });

    it("forbids src/cli.ts from importing daemon.ts, dispatch.ts, discord-ipc.ts, web-ui-server.ts, web-ui-html.ts, or @xhayper/discord-rpc", () => {
        const entry = srcModules.get("cli");
        assert.ok(entry, "Missing src/cli.ts");

        const forbiddenLocal = new Set([
            "daemon",
            "dispatch",
            "discord-ipc",
            "web-ui-server",
            "web-ui-html"
        ]);
        for (const imp of entry.imports) {
            assert.notEqual(
                imp.specifier,
                "@xhayper/discord-rpc",
                "src/cli.ts must never import @xhayper/discord-rpc"
            );
            const target = resolveLocalModuleName(entry.filePath, imp.specifier);
            assert.ok(
                target === null || !forbiddenLocal.has(target),
                `src/cli.ts must never import src/${target}.ts`
            );
        }
    });

    it("keeps package.json#dependencies empty (zero runtime dependencies)", () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
            dependencies?: Record<string, string>;
        };
        const depNames = Object.keys(pkg.dependencies ?? {});
        assert.deepEqual(depNames, []);
    });

    it("validates hooks.json structure, uniqueness, and dispatch target", () => {
        const raw = fs.readFileSync(path.join(REPO_ROOT, "hooks.json"), "utf8");
        const duplicateKeys = findDuplicateObjectKeys(raw);
        assert.deepEqual(duplicateKeys, [], `Duplicate JSON keys found in hooks.json: ${duplicateKeys.join(", ")}`);

        const parsed = JSON.parse(raw) as Record<string, Record<string, unknown[]>>;
        assert.deepEqual(Object.keys(parsed), ["discord-presence"]);

        const group = parsed["discord-presence"];
        assert.ok(group && typeof group === "object" && !Array.isArray(group));
        const eventNames = Object.keys(group);
        assert.ok(eventNames.length > 0, "hooks.json must register at least one event");

        for (const [eventName, entries] of Object.entries(group)) {
            assert.ok(Array.isArray(entries) && entries.length > 0, `hooks.json event ${eventName} must be non-empty array`);
            for (const entry of entries) {
                const record = entry as { command?: string; hooks?: Array<{ command?: string }> };
                if (Array.isArray(record.hooks)) {
                    assert.ok(record.hooks.length > 0, `hooks.json event ${eventName} matcher has empty hooks array`);
                    for (const nested of record.hooks) {
                        assert.equal(typeof nested.command, "string");
                        assert.match(
                            nested.command!,
                            /\bbin\/dispatch\.js\b/,
                            `hooks.json ${eventName} command must invoke bin/dispatch.js`
                        );
                    }
                } else {
                    assert.equal(typeof record.command, "string");
                    assert.match(
                        record.command!,
                        /\bbin\/dispatch\.js\b/,
                        `hooks.json ${eventName} command must invoke bin/dispatch.js`
                    );
                }
            }
        }
    });

    it("validates plugin.json keys, logo, suggestedPrompts, and https URLs", () => {
        const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8")) as Record<
            string,
            unknown
        >;
        const keys = Object.keys(plugin);
        for (const key of keys) {
            assert.ok(OFFICIAL_PLUGIN_KEYS.has(key), `Unexpected non-official key "${key}" in plugin.json`);
        }

        assert.equal(typeof plugin.name, "string");
        assert.ok((plugin.name as string).trim().length > 0);
        assert.equal(typeof plugin.displayName, "string");
        assert.ok((plugin.displayName as string).trim().length > 0);
        assert.equal(typeof plugin.version, "string");
        assert.equal(typeof plugin.description, "string");
        assert.equal(typeof plugin.author, "string");

        if (plugin.disabled !== undefined) {
            assert.equal(typeof plugin.disabled, "boolean");
        }

        assert.equal(typeof plugin.logo, "string");
        const logoRel = plugin.logo as string;
        const logoExt = path.extname(logoRel).toLowerCase();
        assert.ok(ALLOWED_LOGO_EXTS.has(logoExt), `Disallowed plugin logo extension "${logoExt}"`);
        const logoAbs = path.join(REPO_ROOT, logoRel);
        assert.ok(fs.existsSync(logoAbs), `Missing plugin logo file at ${logoRel}`);

        assert.ok(Array.isArray(plugin.suggestedPrompts), "plugin.json#suggestedPrompts must be an array");
        const prompts = plugin.suggestedPrompts as unknown[];
        assert.ok(prompts.length >= 1 && prompts.length <= 3, `suggestedPrompts length must be 1..3, got ${prompts.length}`);
        for (const prompt of prompts) {
            assert.equal(typeof prompt, "string");
            assert.ok((prompt as string).trim().length > 0, "suggestedPrompts entries must be non-empty strings");
        }

        for (const urlKey of ["homepage", "repository"] as const) {
            assert.equal(typeof plugin[urlKey], "string", `plugin.json#${urlKey} must be a string`);
            const parsedUrl = new URL(plugin[urlKey] as string);
            assert.equal(parsedUrl.protocol, "https:", `plugin.json#${urlKey} must use https://`);
        }
    });

    it("validates sidecars/daemon/sidecar.json contract and target script", () => {
        const sidecarDir = path.join(REPO_ROOT, "sidecars", "daemon");
        const sidecar = JSON.parse(fs.readFileSync(path.join(sidecarDir, "sidecar.json"), "utf8")) as {
            command?: unknown;
            args?: unknown;
            restart_policy?: unknown;
            has_web_ui?: unknown;
            ui_config?: {
                display_name?: unknown;
                views?: Array<{
                    title?: unknown;
                    path?: unknown;
                    entrypoint?: unknown;
                }>;
            };
        };

        assert.equal(typeof sidecar.command, "string");
        assert.ok((sidecar.command as string).trim().length > 0);
        assert.ok(Array.isArray(sidecar.args) && sidecar.args.length > 0);
        for (const arg of sidecar.args as unknown[]) {
            assert.equal(typeof arg, "string");
            assert.ok((arg as string).trim().length > 0);
        }
        assert.equal(sidecar.restart_policy, "on_failure");
        assert.equal(sidecar.has_web_ui, true);
        assert.equal(typeof sidecar.ui_config?.display_name, "string");
        assert.ok(
            (sidecar.ui_config!.display_name as string).trim().length > 0,
            "sidecar.json ui_config.display_name must be non-empty"
        );
        assert.ok(
            Array.isArray(sidecar.ui_config?.views) && sidecar.ui_config.views.length > 0,
            "sidecar.json ui_config.views must contain at least one view"
        );
        const auxPaneView = sidecar.ui_config!.views.find(
            (view) => view.entrypoint === "SIDECAR_UI_ENTRYPOINT_AUX_PANE"
        );
        assert.ok(
            auxPaneView,
            'sidecar.json ui_config.views must include an entry with entrypoint "SIDECAR_UI_ENTRYPOINT_AUX_PANE"'
        );
        assert.equal(typeof auxPaneView.title, "string");
        assert.ok((auxPaneView.title as string).trim().length > 0, "sidecar.json view title must be non-empty");
        assert.equal(typeof auxPaneView.path, "string");
        assert.ok((auxPaneView.path as string).trim().length > 0, "sidecar.json view path must be non-empty");

        const scriptArg = (sidecar.args as string[])[0];
        const scriptPath = path.resolve(sidecarDir, scriptArg);
        assert.ok(fs.existsSync(scriptPath), `Referenced sidecar script does not exist: ${scriptPath}`);
    });

    it("validates skills/discord-rpc/SKILL.md YAML frontmatter", () => {
        const skillPath = path.join(REPO_ROOT, "skills", "discord-rpc", "SKILL.md");
        const content = fs.readFileSync(skillPath, "utf8");
        const frontmatter = parseYamlFrontmatter(content);
        assert.ok(frontmatter !== null, "SKILL.md must begin with YAML frontmatter delimited by ---");
        assert.ok(frontmatter.name && frontmatter.name.trim().length > 0, "SKILL.md frontmatter requires non-empty name");
        assert.ok(
            frontmatter.description && frontmatter.description.trim().length > 0,
            "SKILL.md frontmatter requires non-empty description"
        );
    });
});
