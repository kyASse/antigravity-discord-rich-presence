import fs from "node:fs";
import path from "node:path";
import { isSensitiveFilename } from "./sanitizer.js";
import { DEFAULT_CONFIG, type PluginConfig, type PrivacyProfile } from "./types.js";

export interface TechStackInfo {
    assetKey: string;
    label: string;
}

interface TechStackDefinition extends TechStackInfo {
    extensions?: readonly string[];
    basenames?: readonly string[];
    basenamePrefixes?: readonly string[];
}

const TECH_STACK_DEFINITIONS: readonly TechStackDefinition[] = [
    { assetKey: "typescript", label: "TypeScript", extensions: [".ts", ".tsx", ".mts", ".cts"] },
    { assetKey: "javascript", label: "JavaScript", extensions: [".js", ".jsx", ".mjs", ".cjs"] },
    { assetKey: "python", label: "Python", extensions: [".py", ".pyw", ".pyi"] },
    { assetKey: "rust", label: "Rust", extensions: [".rs"] },
    { assetKey: "go", label: "Go", extensions: [".go"] },
    { assetKey: "java", label: "Java", extensions: [".java"] },
    { assetKey: "kotlin", label: "Kotlin", extensions: [".kt", ".kts"] },
    { assetKey: "dart", label: "Dart", extensions: [".dart"] },
    { assetKey: "csharp", label: "C#", extensions: [".cs"] },
    { assetKey: "cpp", label: "C++", extensions: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"] },
    // Use 2+ char assetKey & label so Discord RPC min-length checks never discard C files
    { assetKey: "c_lang", label: "C Language", extensions: [".c", ".h"] },
    { assetKey: "ruby", label: "Ruby", extensions: [".rb", ".rake"] },
    { assetKey: "php", label: "PHP", extensions: [".php"] },
    { assetKey: "swift", label: "Swift", extensions: [".swift"] },
    { assetKey: "html", label: "HTML", extensions: [".html", ".htm"] },
    { assetKey: "css", label: "CSS", extensions: [".css", ".scss", ".sass", ".less"] },
    { assetKey: "vue", label: "Vue", extensions: [".vue"] },
    { assetKey: "svelte", label: "Svelte", extensions: [".svelte"] },
    { assetKey: "json", label: "JSON", extensions: [".json", ".jsonc", ".json5"] },
    { assetKey: "yaml", label: "YAML", extensions: [".yml", ".yaml"] },
    { assetKey: "markdown", label: "Markdown", extensions: [".md", ".mdx"] },
    { assetKey: "shell", label: "Shell", extensions: [".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd"] },
    { assetKey: "sql", label: "SQL", extensions: [".sql"] },
    {
        assetKey: "docker",
        label: "Docker",
        extensions: [".dockerfile"],
        basenames: ["dockerfile", ".dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"],
        basenamePrefixes: ["dockerfile."]
    }
];

export const TECH_STACK_ASSETS: ReadonlyArray<TechStackInfo> = TECH_STACK_DEFINITIONS.map(
    ({ assetKey, label }) => ({ assetKey, label })
);

const STACK_BY_KEY = new Map<string, TechStackInfo>();
const EXTENSION_MAP = new Map<string, TechStackInfo>();
const BASENAME_MAP = new Map<string, TechStackInfo>();
const BASENAME_PREFIX_RULES: Array<{ prefix: string; info: TechStackInfo }> = [];

for (let i = 0; i < TECH_STACK_DEFINITIONS.length; i += 1) {
    const def = TECH_STACK_DEFINITIONS[i];
    const info = TECH_STACK_ASSETS[i];
    STACK_BY_KEY.set(def.assetKey, info);

    for (const ext of def.extensions ?? []) {
        EXTENSION_MAP.set(ext, info);
    }
    for (const base of def.basenames ?? []) {
        BASENAME_MAP.set(base, info);
    }
    for (const prefix of def.basenamePrefixes ?? []) {
        BASENAME_PREFIX_RULES.push({ prefix, info });
    }
}

const WORKSPACE_MANIFESTS: ReadonlyArray<readonly [string, string]> = [
    ["Cargo.toml", "rust"],
    ["go.mod", "go"],
    ["pyproject.toml", "python"],
    ["requirements.txt", "python"],
    ["Pipfile", "python"],
    ["setup.py", "python"],
    ["pubspec.yaml", "dart"],
    ["build.gradle.kts", "kotlin"],
    ["pom.xml", "java"],
    ["build.gradle", "java"],
    ["Package.swift", "swift"],
    ["Gemfile", "ruby"],
    ["composer.json", "php"],
    ["CMakeLists.txt", "cpp"],
    ["tsconfig.json", "typescript"],
    ["package.json", "javascript"],
    ["Dockerfile", "docker"],
    ["docker-compose.yml", "docker"],
    ["docker-compose.yaml", "docker"]
];

const TOOL_FILE_PATH_KEYS = ["Path", "path", "filePath", "file_path"] as const;

/**
 * Extracts a trimmed non-empty file path from common tool argument keys.
 */
export function extractToolFilePath(args?: Record<string, unknown>): string | undefined {
    if (!args || typeof args !== "object") {
        return undefined;
    }

    for (const key of TOOL_FILE_PATH_KEYS) {
        const raw = args[key];
        if (typeof raw === "string") {
            const trimmed = raw.trim();
            if (trimmed.length > 0) {
                return trimmed;
            }
        }
    }

    return undefined;
}

/**
 * Detects a curated tech stack asset from a file path, returning undefined for sensitive or unrecognized files.
 */
export function detectTechStackFromFilePath(filePath: string | undefined): TechStackInfo | undefined {
    if (!filePath || typeof filePath !== "string") {
        return undefined;
    }

    const trimmed = filePath.trim();
    if (!trimmed || isSensitiveFilename(trimmed)) {
        return undefined;
    }

    const base = path.posix.basename(trimmed.replace(/\\/g, "/")).toLowerCase();
    if (!base) {
        return undefined;
    }

    const exactMatch = BASENAME_MAP.get(base);
    if (exactMatch) {
        return exactMatch;
    }

    for (const rule of BASENAME_PREFIX_RULES) {
        if (base.startsWith(rule.prefix)) {
            return rule.info;
        }
    }

    const ext = path.posix.extname(base);
    if (!ext) {
        return undefined;
    }

    return EXTENSION_MAP.get(ext);
}

/**
 * Detects the primary tech stack of a workspace directory using prioritized manifest files.
 */
export function detectWorkspaceTechStack(cwd: string | undefined): TechStackInfo | undefined {
    if (!cwd || typeof cwd !== "string") {
        return undefined;
    }

    const trimmed = cwd.trim();
    if (!trimmed) {
        return undefined;
    }

    try {
        for (const [manifest, assetKey] of WORKSPACE_MANIFESTS) {
            if (fs.existsSync(path.join(trimmed, manifest))) {
                return STACK_BY_KEY.get(assetKey);
            }
        }
    } catch {
        return undefined;
    }

    return undefined;
}

/**
 * Determines whether tech stack icons should be rendered given the privacy profile, setting, and clientId.
 */
export function shouldUseTechStackIcons(
    config: Pick<PluginConfig, "clientId" | "techStackIcons">,
    profile: PrivacyProfile
): boolean {
    if (profile === "stealth") {
        return false;
    }

    const setting = config.techStackIcons ?? DEFAULT_CONFIG.techStackIcons ?? "auto";
    if (typeof setting === "boolean") {
        return setting;
    }

    return config.clientId === DEFAULT_CONFIG.clientId;
}
