import { execFile } from "node:child_process";
import path from "node:path";
import { sanitizeGitUrl, validateRpcButtonUrl } from "./sanitizer.js";

export interface GitInfo {
    branch?: string;
    repoName?: string;
    remoteUrl?: string;
    hasUpstream?: boolean;
}

export interface GitInfoResult {
    info: GitInfo;
    timedOut: boolean;
}

export interface ExecGitResult {
    value?: string;
    timedOut: boolean;
}

export type ExecGitFn = (args: string[], cwd: string, timeoutMs: number) => Promise<ExecGitResult>;

export interface GitInfoOptions {
    timeoutMs?: number;
    execGitFn?: ExecGitFn;
}

export const HARDENED_GIT_FLAGS = [
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "submodule.recurse=false",
    "-c",
    "core.fsmonitor=false"
] as const;

const DEFAULT_GIT_TIMEOUT_MS = 2000;

/**
 * Classifies child_process errors caused by command timeout (`killed === true` or `code === "ETIMEDOUT"`).
 */
export function isGitTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== "object") {
        return false;
    }
    const candidate = error as { killed?: unknown; code?: unknown };
    return candidate.killed === true || candidate.code === "ETIMEDOUT";
}

function hasHardenedPrefix(args: readonly string[]): boolean {
    if (args.length < HARDENED_GIT_FLAGS.length) {
        return false;
    }
    for (let i = 0; i < HARDENED_GIT_FLAGS.length; i += 1) {
        if (args[i] !== HARDENED_GIT_FLAGS[i]) {
            return false;
        }
    }
    return true;
}

function execGit(args: string[], cwd: string, timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS): Promise<ExecGitResult> {
    const fullArgs = hasHardenedPrefix(args) ? args : [...HARDENED_GIT_FLAGS, ...args];
    return new Promise((resolve) => {
        try {
            execFile(
                "git",
                fullArgs,
                {
                    cwd,
                    timeout: timeoutMs,
                    windowsHide: true,
                    encoding: "utf-8",
                    maxBuffer: 1024 * 64
                },
                (error, stdout) => {
                    if (error) {
                        resolve({ timedOut: isGitTimeoutError(error) });
                        return;
                    }
                    if (!stdout) {
                        resolve({ timedOut: false });
                        return;
                    }
                    const trimmed = stdout.trim();
                    resolve({
                        value: trimmed.length > 0 ? trimmed : undefined,
                        timedOut: false
                    });
                }
            );
        } catch {
            resolve({ timedOut: false });
        }
    });
}

function extractRepoNameFromUrl(urlStr: string): string | undefined {
    try {
        const parsed = new URL(urlStr);
        const segments = parsed.pathname.split("/").filter(Boolean);
        if (segments.length > 0) {
            const last = segments[segments.length - 1].replace(/\.git$/i, "");
            return last.length > 0 ? last : undefined;
        }
    } catch {
        // Fallback for non-standard URLs
    }
    return undefined;
}

function normalizeGitValue(value?: string): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Safely inspects a directory for Git branch, repository name, and remote URL,
 * returning both metadata and whether any git subcommand timed out.
 * Runs non-blocking git commands with hardened flags and a short timeout (2000ms default).
 * Never throws; returns `{ info: {}, timedOut: false }` on non-git directories or errors.
 */
export async function getGitInfoWithMeta(dirPath: string, options?: GitInfoOptions): Promise<GitInfoResult> {
    if (!dirPath || typeof dirPath !== "string") {
        return { info: {}, timedOut: false };
    }

    const timeoutMs =
        typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
            ? options.timeoutMs
            : DEFAULT_GIT_TIMEOUT_MS;
    const runGit = options?.execGitFn ?? execGit;
    const invoke = (subArgs: string[]): Promise<ExecGitResult> =>
        runGit([...HARDENED_GIT_FLAGS, ...subArgs], dirPath, timeoutMs);

    try {
        const [branchRes, remoteRes, topLevelRes, upstreamRes] = await Promise.all([
            invoke(["rev-parse", "--abbrev-ref", "HEAD"]),
            invoke(["config", "--get", "remote.origin.url"]),
            invoke(["rev-parse", "--show-toplevel"]),
            invoke(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
        ]);

        const timedOut = Boolean(
            branchRes.timedOut || remoteRes.timedOut || topLevelRes.timedOut || upstreamRes.timedOut
        );
        const branchRaw = normalizeGitValue(branchRes.value);
        const remoteRaw = normalizeGitValue(remoteRes.value);
        const topLevelRaw = normalizeGitValue(topLevelRes.value);
        const upstreamRaw = normalizeGitValue(upstreamRes.value);

        const info: GitInfo = {};

        if (branchRaw && branchRaw !== "HEAD") {
            info.branch = branchRaw;
        }

        if (branchRaw || remoteRaw || topLevelRaw || upstreamRaw) {
            info.hasUpstream = Boolean(upstreamRaw);
        }

        if (remoteRaw) {
            const sanitized = sanitizeGitUrl(remoteRaw);
            if (sanitized) {
                info.remoteUrl = sanitized;
            }
        }

        // Determine repoName: prefer extracted name from remoteUrl, then fallback to git top-level directory
        if (info.remoteUrl) {
            const nameFromRemote = extractRepoNameFromUrl(info.remoteUrl);
            if (nameFromRemote) {
                info.repoName = nameFromRemote;
            }
        }

        if (!info.repoName && topLevelRaw) {
            const normalized = topLevelRaw.replace(/\\/g, "/");
            const base = path.basename(normalized);
            if (base) {
                info.repoName = base;
            }
        }

        return { info, timedOut };
    } catch (error) {
        return { info: {}, timedOut: isGitTimeoutError(error) };
    }
}

/**
 * Safely inspects a directory for Git branch, repository name, and remote URL.
 * Runs non-blocking git commands with a short timeout (2000ms).
 * Sanitizes any remote URLs to remove credentials.
 * Never throws; returns empty object on non-git directories or errors.
 */
export async function getGitInfo(dirPath: string): Promise<GitInfo> {
    const result = await getGitInfoWithMeta(dirPath);
    return result.info;
}

const BRANCH_PATH_PREFIXES: ReadonlyArray<readonly [string, string]> = [
    ["github", "/tree/"],
    ["gitlab", "/-/tree/"],
    ["bitbucket", "/src/"]
];

/**
 * Builds a host-aware web URL pointing to the active branch when upstream tracking exists.
 * Supports GitHub, GitLab, and Bitbucket; returns undefined for local-only branches,
 * unknown hosts, invalid schemes, or URLs exceeding Discord's 512-character limit.
 */
export function buildBranchUrl(
    remoteUrl?: string,
    branch?: string,
    hasUpstream?: boolean
): string | undefined {
    if (!remoteUrl || !branch || !hasUpstream) {
        return undefined;
    }

    let parsed: URL;
    try {
        parsed = new URL(remoteUrl);
    } catch {
        return undefined;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return undefined;
    }

    const encodedBranch = branch
        .split("/")
        .filter((segment) => segment.length > 0)
        .map((segment) => encodeURIComponent(segment))
        .join("/");

    if (!encodedBranch) {
        return undefined;
    }

    const host = parsed.hostname.toLowerCase();
    const matched = BRANCH_PATH_PREFIXES.find(([keyword]) => host.includes(keyword));
    if (!matched) {
        return undefined;
    }

    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    const candidate = `${parsed.origin}${cleanPath}${matched[1]}${encodedBranch}`;
    return validateRpcButtonUrl(candidate);
}
