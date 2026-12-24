import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PLUGIN_DIR_NAMES = [
    "antigravity-discord-presence",
    "antigravity-discord-rich-presence"
] as const;

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 16;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface HostConfigCheckOptions {
    configPath?: string;
    pluginDirName?: string;
    fallbackDirNames?: readonly string[];
    maxBytes?: number;
}

interface HostConfigCacheEntry {
    sig: string;
    enabled: boolean;
}

const hostConfigCache = new Map<string, HostConfigCacheEntry>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function buildCandidateKeys(options?: HostConfigCheckOptions): string[] {
    const primaryDir = options?.pluginDirName !== undefined
        ? options.pluginDirName
        : inferInstalledPluginDirName();
    const fallbacks = options?.fallbackDirNames ?? DEFAULT_PLUGIN_DIR_NAMES;

    const candidateKeys: string[] = [];
    const seen = new Set<string>();

    const addKey = (key: string | undefined): void => {
        if (typeof key !== "string" || key.length === 0 || seen.has(key)) {
            return;
        }
        seen.add(key);
        candidateKeys.push(key);
    };

    addKey(primaryDir);
    for (const fallback of fallbacks) {
        addKey(fallback);
    }

    return candidateKeys;
}

/**
 * Returns the host Antigravity config path (`~/.gemini/config/config.json`).
 */
export function getHostConfigPath(homedir?: string): string {
    const home = homedir ?? os.homedir();
    return path.join(home, ".gemini", "config", "config.json");
}

/**
 * Infers the installed plugin directory name from a module path containing
 * `.../plugins/<dir>/...` (matching `plugins` case-insensitively on `win32`).
 */
export function inferInstalledPluginDirName(modulePath?: string): string | undefined {
    let targetPath = modulePath;
    if (targetPath === undefined) {
        targetPath = fileURLToPath(import.meta.url);
    } else if (typeof targetPath !== "string" || targetPath.length === 0) {
        return undefined;
    } else if (targetPath.startsWith("file://")) {
        try {
            targetPath = fileURLToPath(targetPath);
        } catch {
            return undefined;
        }
    }

    const segments = targetPath.split(/[\\/]+/).filter(Boolean);
    const isWin32 = process.platform === "win32";

    for (let i = segments.length - 3; i >= 0; i--) {
        const segment = segments[i];
        const isPluginsDir = isWin32 ? segment.toLowerCase() === "plugins" : segment === "plugins";
        if (isPluginsDir) {
            const dirName = segments[i + 1];
            if (dirName && dirName !== "." && dirName !== "..") {
                return dirName;
            }
        }
    }

    return undefined;
}

/**
 * Clears the bounded LRU cache used by `isPluginEnabledInHostConfig()`.
 */
export function clearHostConfigCache(): void {
    hostConfigCache.clear();
}

/**
 * Strictly read-only check of whether this plugin is enabled in Antigravity's
 * host `config.json`. Fails open (`true`) on missing, oversized, non-regular,
 * or malformed files so standalone/test runs are never blocked.
 */
export function isPluginEnabledInHostConfig(options?: HostConfigCheckOptions): boolean {
    const candidateKeys = buildCandidateKeys(options);
    if (candidateKeys.length === 0) {
        return true;
    }

    const configPath = options?.configPath ?? getHostConfigPath();
    const resolvedPath = path.resolve(configPath);
    const maxBytes =
        typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 0
            ? options.maxBytes
            : DEFAULT_MAX_BYTES;

    let st: fs.Stats;
    try {
        st = fs.statSync(resolvedPath);
    } catch {
        return true;
    }

    if (!st.isFile() || st.size > maxBytes) {
        return true;
    }

    const sig = `${st.mtimeMs}:${st.size}:${st.ctimeMs}`;
    const cacheKey = `${resolvedPath}\0${candidateKeys.join("\0")}`;

    const cached = hostConfigCache.get(cacheKey);
    if (cached && cached.sig === sig) {
        hostConfigCache.delete(cacheKey);
        hostConfigCache.set(cacheKey, cached);
        return cached.enabled;
    }

    let enabled = true;
    try {
        let raw = fs.readFileSync(resolvedPath, "utf8");
        if (raw.charCodeAt(0) === 0xfeff) {
            raw = raw.slice(1);
        }

        const parsed: unknown = JSON.parse(raw);
        if (isPlainObject(parsed) && isPlainObject(parsed.plugins)) {
            const plugins = parsed.plugins;
            for (const key of candidateKeys) {
                if (PROTOTYPE_KEYS.has(key)) {
                    continue;
                }
                if (!Object.prototype.hasOwnProperty.call(plugins, key)) {
                    continue;
                }
                const entry = plugins[key];
                if (!isPlainObject(entry)) {
                    continue;
                }
                enabled = entry.enabled !== false;
                break;
            }
        }
    } catch {
        return true;
    }

    if (hostConfigCache.has(cacheKey)) {
        hostConfigCache.delete(cacheKey);
    } else if (hostConfigCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = hostConfigCache.keys().next().value;
        if (oldestKey !== undefined) {
            hostConfigCache.delete(oldestKey);
        }
    }
    hostConfigCache.set(cacheKey, { sig, enabled });

    return enabled;
}
