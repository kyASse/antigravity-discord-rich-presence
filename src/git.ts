import { execFile } from "node:child_process";
import path from "node:path";
import { sanitizeGitUrl, validateRpcButtonUrl } from "./sanitizer.js";

export interface GitInfo {
    branch?: string;
    repoName?: string;
    remoteUrl?: string;
    hasUpstream?: boolean;
}

const DEFAULT_GIT_TIMEOUT_MS = 2000;

function execGit(args: string[], cwd: string, timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS): Promise<string | undefined> {
    return new Promise((resolve) => {
        try {
            execFile(
                "git",
                args,
                {
                    cwd,
                    timeout: timeoutMs,
                    windowsHide: true,
                    encoding: "utf-8",
                    maxBuffer: 1024 * 64
                },
                (error, stdout) => {
                    if (error || !stdout) {
                        resolve(undefined);
                        return;
                    }
                    const trimmed = stdout.trim();
                    resolve(trimmed.length > 0 ? trimmed : undefined);
                }
            );
        } catch {
            resolve(undefined);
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

/**
 * Safely inspects a directory for Git branch, repository name, and remote URL.
 * Runs non-blocking git commands with a short timeout (2000ms).
 * Sanitizes any remote URLs to remove credentials.
 * Never throws; returns empty object on non-git directories or errors.
 */
export async function getGitInfo(dirPath: string): Promise<GitInfo> {
    if (!dirPath || typeof dirPath !== "string") {
        return {};
    }

    try {
        const [branchRaw, remoteRaw, topLevelRaw, upstreamRaw] = await Promise.all([
            execGit(["rev-parse", "--abbrev-ref", "HEAD"], dirPath),
            execGit(["config", "--get", "remote.origin.url"], dirPath),
            execGit(["rev-parse", "--show-toplevel"], dirPath),
            execGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], dirPath)
        ]);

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

        return info;
    } catch {
        return {};
    }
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
