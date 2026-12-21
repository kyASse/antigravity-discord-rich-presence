import os from "node:os";
import path from "node:path";
import type { PrivacyProfile } from "./config-schema.js";

/**
 * Strips authentication credentials and normalizes Git remote URLs to standard web URLs.
 * Handles HTTPS, HTTP, SSH, and SCP-like Git remote formats.
 */
export function sanitizeGitUrl(rawUrl: string): string | undefined {
    if (!rawUrl || typeof rawUrl !== "string") {
        return undefined;
    }

    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return undefined;
    }

    // Handle SCP-like git remote: git@github.com:owner/repo.git
    const scpMatch = trimmed.match(/^(?:([a-zA-Z0-9._-]+)@)?([a-zA-Z0-9._-]+):([a-zA-Z0-9._/~-]+?)(?:\.git)?\/?$/);
    if (scpMatch) {
        const [, user, host, repoPath] = scpMatch;
        // Avoid matching Windows drive letters like C:\path
        if (host.length > 1 && (user || host.includes("."))) {
            const cleanPath = repoPath.replace(/^\/+/, "");
            return `https://${host}/${cleanPath}`;
        }
    }

    try {
        const parsed = new URL(trimmed);

        if (!["http:", "https:", "git:", "ssh:"].includes(parsed.protocol)) {
            return undefined;
        }

        // Discord buttons only accept http/https URLs
        const protocol = (parsed.protocol === "http:" || parsed.protocol === "https:")
            ? parsed.protocol
            : "https:";

        // Strip credentials
        parsed.username = "";
        parsed.password = "";

        const cleanPath = parsed.pathname.replace(/\.git\/?$/, "").replace(/\/+$/, "");
        if (!cleanPath || cleanPath === "/") {
            return `${protocol}//${parsed.host}`;
        }

        return `${protocol}//${parsed.host}${cleanPath}`;
    } catch {
        return undefined;
    }
}

const RAW_TOKEN_PATTERNS: readonly RegExp[] = [
    /\bsk-[A-Za-z0-9_-]{6,}\b/g,
    /\bAIza[A-Za-z0-9_-]{12,}\b/g,
    /\bxai-[A-Za-z0-9_-]{8,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
    /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
    /\bglpat-[A-Za-z0-9_-]{20,}\b/g
];

function scrubSecrets(text: string, inlineUrlReplacement: "$1" | "$1***@"): string {
    if (!text || typeof text !== "string") {
        return "";
    }

    let sanitized = text;

    // Mask Discord webhook URLs before generic URL/credential rules
    sanitized = sanitized.replace(
        /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[^\s"']+/gi,
        "https://discord.com/api/webhooks/***/***"
    );

    // Mask credentials in inline URLs (handles both token@ and user:pass@)
    sanitized = sanitized.replace(/(https?:\/\/)[^/\s@]+@/gi, inlineUrlReplacement);

    // Mask sensitive URL query parameters
    sanitized = sanitized.replace(
        /([?&](?:token|auth|signature|key|secret)=)[^&\s#"']+/gi,
        "$1***"
    );

    // Mask key=value or key:value secrets (supporting quoted strings with spaces)
    sanitized = sanitized.replace(
        /(\b(?:token|password|pass|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b\s*[:=]\s*)('[^']*'|"[^"]*"|[^\s'";&|]+)/gi,
        "$1***"
    );

    // Mask CLI flags like --password secret or --token=secret (supporting quoted strings with spaces)
    sanitized = sanitized.replace(
        /(^|\s)(--token|--password|--secret|--api[_-]?key)(\s+|=\s*)('[^']*'|"[^"]*"|[^\s'";&|]+)/gi,
        "$1$2$3***"
    );

    // Mask Bearer tokens
    sanitized = sanitized.replace(/(Bearer\s+)[A-Za-z0-9_.~+/=-]+/gi, "$1***");

    // Mask common raw token patterns
    for (const pattern of RAW_TOKEN_PATTERNS) {
        sanitized = sanitized.replace(pattern, "***");
    }

    return sanitized;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Masks sensitive credentials, webhook URLs, query secrets, and modern API tokens in arbitrary text.
 */
export function sanitizeSecretText(text: string): string {
    return scrubSecrets(text, "$1***@");
}

/**
 * Replaces occurrences of the user's home directory (Windows, POSIX, and JSON-escaped variants)
 * with `<USER_HOME>`. Skips replacement when `homeDir.length < 4`.
 */
export function sanitizeHomeDirPaths(text: string, homeDir: string = os.homedir()): string {
    if (!text || typeof text !== "string") {
        return "";
    }

    if (!homeDir || typeof homeDir !== "string" || homeDir.length < 4) {
        return text;
    }

    const trimmedHome = homeDir.replace(/[\\/]+$/, "");
    if (trimmedHome.length < 4) {
        return text;
    }

    const forward = trimmedHome.replace(/\\/g, "/");
    const backslash = trimmedHome.replace(/\//g, "\\");
    const jsonEscaped = backslash.replace(/\\/g, "\\\\");

    const variants = Array.from(new Set([trimmedHome, forward, backslash, jsonEscaped]))
        .filter(Boolean)
        .sort((a, b) => b.length - a.length);

    if (variants.length === 0) {
        return text;
    }

    const flags = process.platform === "win32" ? "gi" : "g";
    const pattern = new RegExp(variants.map(escapeRegExp).join("|"), flags);
    return text.replace(pattern, "<USER_HOME>");
}

/**
 * Sanitizes log lines by collapsing CR/LF sequences (preventing multi-line log forging),
 * masking secrets, and redacting user home directory paths.
 */
export function sanitizeLogLine(text: string, homeDir: string = os.homedir()): string {
    if (!text || typeof text !== "string") {
        return "";
    }

    const collapsed = text.replace(/[\r\n]+/g, " ");
    return sanitizeHomeDirPaths(sanitizeSecretText(collapsed), homeDir);
}

/**
 * Sanitizes command strings.
 * If privacyMode is true, strips all arguments and reveals only the base command/executable.
 * If privacyMode is false or omitted, masks sensitive keys, tokens, passwords, and secrets.
 */
export function sanitizeCommand(command: string, privacyMode: boolean = false): string {
    if (!command || typeof command !== "string") {
        return "";
    }

    if (privacyMode) {
        const trimmed = command.trim();
        if (!trimmed) {
            return "";
        }

        let firstToken = "";
        if (trimmed.startsWith('"')) {
            const endIdx = trimmed.indexOf('"', 1);
            firstToken = endIdx !== -1 ? trimmed.slice(1, endIdx) : trimmed.slice(1);
        } else if (trimmed.startsWith("'")) {
            const endIdx = trimmed.indexOf("'", 1);
            firstToken = endIdx !== -1 ? trimmed.slice(1, endIdx) : trimmed.slice(1);
        } else {
            firstToken = trimmed.split(/\s+/)[0];
        }

        const base = path.basename(firstToken.replace(/\\/g, "/"));
        return base.replace(/\.(exe|cmd|bat)$/i, "") || firstToken;
    }

    return scrubSecrets(command, "$1");
}

const SENSITIVE_DIR_SEGMENTS = new Set([
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".azure"
]);

const SENSITIVE_SYSTEM_SUBPATHS: readonly RegExp[] = [
    /^\/etc\/(?:shadow|gshadow|master\.passwd|sudoers)(?:\/|$)/,
    /(?:^|\/)windows\/system32\/config\/(?:sam|system|security)(?:\/|$)/,
    /(?:^|\/)\.config\/(?:gcloud|gh)(?:\/|$)/,
    /(?:^|\/)library\/keychains(?:\/|$)/,
    /(?:^|\/)\.gemini\/config\/(?:config|mcp_config)\.json$/,
    /(?:^|\/)\.gemini\/antigravity\/state\.vscdb$/,
    /(?:^|\/)\.gemini\/antigravity\/conversations(?:\/|$)/
];

const SENSITIVE_BASENAMES = new Set([
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".htpasswd",
    ".pgpass",
    ".git-credentials",
    ".claude.json",
    "kubeconfig",
    "mcp_config.json",
    "oauth_creds.json",
    "google_accounts.json",
    "secrets.json",
    "credentials.json",
    "auth.json",
    "token.json",
    "keys.txt",
    "state.vscdb",
    "transcript.jsonl",
    "transcript_full.jsonl",
    "cookies",
    "cookies-journal",
    "login data",
    "login data-journal",
    "local state",
    "web data",
    "antigravity-discord-rpc.json"
]);

const SENSITIVE_EXTENSIONS_RE = /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|ovpn|vscdb|sqlite|sqlite3|db)$/i;
const SSH_PUBLIC_KEY_RE = /^id_(rsa|ed25519|ecdsa|dsa)(?:_sk)?\.pub$/i;
const SSH_PRIVATE_KEY_RE = /^id_(rsa|ed25519|ecdsa|dsa)(?:_sk)?(?:\.(?!pub$).*)?$/i;

/**
 * Returns true if the given file path or filename matches sensitive credential,
 * environment, key, directory, or database patterns that should never leak to Discord.
 */
export function isSensitiveFilename(filePath: string): boolean {
    if (!filePath || typeof filePath !== "string") {
        return false;
    }

    const trimmed = filePath.trim();
    if (!trimmed) {
        return false;
    }

    const normalized = trimmed.replace(/\\/g, "/");
    const lower = normalized.toLowerCase();
    const base = path.posix.basename(lower);
    if (!base) {
        return false;
    }

    const segments = lower.split("/").filter(Boolean);
    for (const seg of segments) {
        if (seg === ".ssh") {
            // Preserve existing non-sensitive contract for public SSH keys (e.g., id_rsa.pub)
            if (!SSH_PUBLIC_KEY_RE.test(base)) {
                return true;
            }
            continue;
        }
        if (SENSITIVE_DIR_SEGMENTS.has(seg)) {
            return true;
        }
    }

    for (const pattern of SENSITIVE_SYSTEM_SUBPATHS) {
        if (pattern.test(lower)) {
            return true;
        }
    }

    if (/^\.env(\.|$)/i.test(base)) {
        return true;
    }

    if (SENSITIVE_EXTENSIONS_RE.test(base)) {
        return true;
    }

    if (SSH_PRIVATE_KEY_RE.test(base)) {
        return true;
    }

    if (SENSITIVE_BASENAMES.has(base)) {
        return true;
    }

    if (base.includes("secret") || base.includes("credential")) {
        return true;
    }

    if (/^service[-_]?account.*\.json$/i.test(base)) {
        return true;
    }

    return false;
}

/**
 * Maps tool invocations and arguments to concise, user-friendly activity descriptions for Discord Rich Presence.
 */
export function mapToolToAction(
    toolName: string,
    args?: Record<string, unknown>,
    privacy: boolean | PrivacyProfile = false
): string {
    if (!toolName) {
        return "Executing tool";
    }

    const mode: PrivacyProfile =
        privacy === true ? "stealth" : privacy === false ? "showcase" : privacy;

    const getRawFilePath = (): string | undefined => {
        const raw = args?.Path ?? args?.path ?? args?.filePath ?? args?.file_path;
        if (typeof raw === "string" && raw.trim().length > 0) {
            return raw.trim();
        }
        return undefined;
    };

    const getDisplayFilename = (): { filename?: string; sensitive: boolean } => {
        const raw = getRawFilePath();
        if (!raw) {
            return { sensitive: false };
        }
        if (isSensitiveFilename(raw)) {
            return { sensitive: true };
        }
        return {
            filename: path.basename(raw.replace(/\\/g, "/")),
            sensitive: false
        };
    };

    switch (toolName) {
        case "read_file": {
            const { filename, sensitive } = getDisplayFilename();
            if (sensitive) return "Reading sensitive file";
            return filename ? `Reading ${filename}` : "Reading file";
        }

        case "write_file":
        case "edit_file": {
            const { filename, sensitive } = getDisplayFilename();
            if (sensitive) return "Editing sensitive file";
            return filename ? `Editing ${filename}` : "Editing file";
        }

        case "run_command": {
            if (mode === "stealth" || mode === "balanced") {
                if (args?.CommandLine && typeof args.CommandLine === "string" && args.CommandLine.trim().length > 0) {
                    const cmd = sanitizeCommand(args.CommandLine, true);
                    return cmd ? `Running: ${cmd}` : "Running command";
                }
                return "Running command";
            }

            if (args?.toolSummary && typeof args.toolSummary === "string" && args.toolSummary.trim().length > 0) {
                const summary = sanitizeCommand(args.toolSummary.trim(), false);
                return `Running: ${summary}`;
            }

            if (args?.CommandLine && typeof args.CommandLine === "string" && args.CommandLine.trim().length > 0) {
                const cmd = sanitizeCommand(args.CommandLine, false);
                return cmd ? `Running: ${cmd}` : "Running command";
            }

            return "Running command";
        }

        case "invoke_subagent":
            return "Dispatching Subagent";

        case "search_web":
            return "Searching web documentation";

        case "define_subagent":
            return "Defining Subagent";

        case "manage_subagents":
            return "Managing Subagents";

        case "manage_task":
            return "Managing background tasks";

        case "schedule":
            return "Scheduling task";

        case "ask_question":
            return "Asking question";

        case "list_plugin_accounts":
            return "Checking plugin accounts";

        case "search_marketplace":
            return "Browsing plugin marketplace";

        default:
            return `Executing ${toolName}`;
    }
}

/**
 * Truncates text fields to Discord Rich Presence character limits cleanly by Unicode codepoints.
 * Enforces a minimum length of 2 characters (returns undefined if trimmed length < 2).
 * Appends '...' when truncating strings that exceed maxLength.
 */
export function truncateRpcText(value: string | undefined, maxLength: number): string | undefined {
    if (!value || typeof value !== "string") {
        return undefined;
    }

    if (typeof maxLength !== "number" || Number.isNaN(maxLength) || maxLength < 2) {
        return undefined;
    }

    const trimmed = value.trim();
    const chars = Array.from(trimmed);

    if (chars.length < 2) {
        return undefined;
    }

    if (chars.length <= maxLength) {
        return trimmed;
    }

    if (maxLength < 3) {
        return chars.slice(0, maxLength).join("");
    }

    return chars.slice(0, maxLength - 3).join("") + "...";
}

/**
 * Validates a Discord RPC button URL: must be valid http: or https: scheme and <= 512 characters.
 */
export function validateRpcButtonUrl(rawUrl: string): string | undefined {
    if (!rawUrl || typeof rawUrl !== "string") {
        return undefined;
    }

    if (rawUrl.length > 512) {
        return undefined;
    }

    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return undefined;
        }
        return rawUrl;
    } catch {
        return undefined;
    }
}

