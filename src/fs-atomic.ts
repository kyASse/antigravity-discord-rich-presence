import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_FILE_MODE = 0o600;
const RENAME_RETRY_DELAYS_MS = [15, 30, 60] as const;
const TRANSIENT_RENAME_ERRORS = new Set(["EBUSY", "EPERM", "EACCES", "EEXIST"]);

function isEnoent(err: unknown): boolean {
    return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function sleepSync(ms: number): void {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

function relativeIfWithin(candidate: string, base: string): string | null {
    const rel = path.relative(base, candidate);
    if (rel === "") {
        return "";
    }
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return null;
    }
    return rel;
}

function resolveTrustedChainTarget(
    resolved: string,
    explicitStopRoot?: string
): { stopRoot: string; checkTarget: string; rel: string } {
    if (explicitStopRoot !== undefined) {
        const stopRoot = path.resolve(explicitStopRoot);
        const rel = relativeIfWithin(resolved, stopRoot);
        if (rel === null) {
            throw new Error(`Path ${resolved} is outside stopRoot ${stopRoot}`);
        }
        return { stopRoot, checkTarget: resolved, rel };
    }

    // Check tmpdir before homedir: on Windows os.tmpdir() lives inside os.homedir().
    for (const candidateRoot of [os.tmpdir(), os.homedir()]) {
        const resolvedBase = path.resolve(candidateRoot);
        let realBase = resolvedBase;
        try {
            realBase = fs.realpathSync(resolvedBase);
        } catch {
            // Fall back to path.resolve form if realpathSync fails.
        }

        const relFromReal = relativeIfWithin(resolved, realBase);
        if (relFromReal !== null) {
            return { stopRoot: realBase, checkTarget: resolved, rel: relFromReal };
        }

        const relFromRaw = relativeIfWithin(resolved, resolvedBase);
        if (relFromRaw !== null) {
            // Map OS-managed aliases (e.g. macOS /var -> /private/var) onto realBase.
            const checkTarget = relFromRaw === "" ? realBase : path.join(realBase, relFromRaw);
            return { stopRoot: realBase, checkTarget, rel: relFromRaw };
        }
    }

    const fsRoot = path.parse(resolved).root;
    return {
        stopRoot: fsRoot,
        checkTarget: resolved,
        rel: path.relative(fsRoot, resolved)
    };
}

function assertRegularNonHardlinkedFile(stats: fs.Stats, targetPath: string): void {
    if (!stats.isFile()) {
        throw new Error(`Refusing non-regular file at ${targetPath}`);
    }
    if (stats.nlink > 1) {
        throw new Error(`Refusing hardlinked file (nlink=${stats.nlink}) at ${targetPath}`);
    }
}

/**
 * Resolves the plugin's persistent runtime data directory.
 * Uses `PLUGIN_DATA` when non-empty; otherwise falls back to `~/.gemini/antigravity-discord-rpc`.
 */
export function resolvePluginDataDir(options?: { env?: NodeJS.ProcessEnv; homedir?: string }): string {
    const env = options?.env ?? process.env;
    const raw = env.PLUGIN_DATA;
    if (typeof raw === "string" && raw.trim().length > 0) {
        return path.resolve(raw.trim());
    }
    const home = options?.homedir ?? os.homedir();
    return path.join(home, ".gemini", "antigravity-discord-rpc");
}

/**
 * Verifies via `lstatSync` that `targetPath` is not a symbolic link.
 * Returns `null` when `targetPath` does not exist (`ENOENT`), or `fs.Stats` otherwise.
 */
export function assertNotSymlinkSync(targetPath: string, label = "path"): fs.Stats | null {
    try {
        const stats = fs.lstatSync(targetPath);
        if (stats.isSymbolicLink()) {
            throw new Error(`Refusing symbolic link for ${label}: ${targetPath}`);
        }
        return stats;
    } catch (err) {
        if (isEnoent(err)) {
            return null;
        }
        throw err;
    }
}

/**
 * Walks downward from a trusted root (`stopRoot`, or realpath-resolved `tmpdir`/`homedir`,
 * or filesystem root) ensuring no existing segment is a symbolic link, and validates an
 * existing final target as either a directory (`expectDir: true`) or a regular file with
 * `nlink <= 1` (`expectDir: false`).
 */
export function assertNoSymlinkInChainSync(
    targetPath: string,
    options?: { expectDir?: boolean; stopRoot?: string }
): string {
    const expectDir = options?.expectDir ?? false;
    const resolved = path.resolve(targetPath);
    const { stopRoot, checkTarget, rel } = resolveTrustedChainTarget(resolved, options?.stopRoot);

    const segments = rel.length > 0 ? rel.split(path.sep).filter(Boolean) : [];
    let cur = stopRoot;
    for (const seg of segments) {
        cur = path.join(cur, seg);
        let stats: fs.Stats;
        try {
            stats = fs.lstatSync(cur);
        } catch (err) {
            if (isEnoent(err)) {
                return checkTarget;
            }
            throw err;
        }
        if (stats.isSymbolicLink()) {
            throw new Error(`Refusing symbolic link in path: ${cur}`);
        }
    }

    let finalStats: fs.Stats;
    try {
        finalStats = fs.lstatSync(checkTarget);
    } catch (err) {
        if (isEnoent(err)) {
            return checkTarget;
        }
        throw err;
    }

    if (finalStats.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link in path: ${checkTarget}`);
    }
    if (expectDir) {
        if (!finalStats.isDirectory()) {
            throw new Error(`Expected directory at ${checkTarget}`);
        }
    } else {
        assertRegularNonHardlinkedFile(finalStats, checkTarget);
    }

    return checkTarget;
}

/**
 * Atomically writes `content` to `targetPath` using an exclusive temp file (`0o600` default),
 * best-effort `fsyncSync`, symlink/hardlink checks, and bounded Windows rename retries.
 */
export function writeFileAtomicSync(
    targetPath: string,
    content: string | Buffer,
    options?: { mode?: number; stopRoot?: string }
): void {
    const mode = options?.mode ?? DEFAULT_FILE_MODE;
    const resolvedTarget = path.resolve(targetPath);
    const rawDir = path.dirname(resolvedTarget);

    // Check existing ancestors before mkdirSync so we never create directories through a symlink.
    assertNoSymlinkInChainSync(rawDir, { expectDir: true, stopRoot: options?.stopRoot });
    fs.mkdirSync(rawDir, { recursive: true });
    const safeDir = assertNoSymlinkInChainSync(rawDir, { expectDir: true, stopRoot: options?.stopRoot });
    const safeTarget = assertNoSymlinkInChainSync(resolvedTarget, { expectDir: false, stopRoot: options?.stopRoot });

    const base = path.basename(safeTarget);
    const randomHex = crypto.randomBytes(6).toString("hex");
    const tmpPath = path.join(safeDir, `.${base}.${process.pid}.${randomHex}.tmp`);
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");

    let fd: number | undefined;
    try {
        fd = fs.openSync(tmpPath, "wx", mode);
        let offset = 0;
        while (offset < data.length) {
            offset += fs.writeSync(fd, data, offset, data.length - offset);
        }
        try {
            fs.fsyncSync(fd);
        } catch {
            // Best-effort fsync; ignore unsupported filesystem errors.
        }
        try {
            fs.chmodSync(tmpPath, mode);
        } catch {
            // Best-effort chmod; Windows/virtual filesystems may ignore POSIX mode bits.
        }
        fs.closeSync(fd);
        fd = undefined;

        for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
            const existing = assertNotSymlinkSync(safeTarget, "target");
            if (existing) {
                assertRegularNonHardlinkedFile(existing, safeTarget);
            }
            try {
                fs.renameSync(tmpPath, safeTarget);
                return;
            } catch (err) {
                const code = (err as NodeJS.ErrnoException | null)?.code;
                if (
                    process.platform === "win32" &&
                    code &&
                    TRANSIENT_RENAME_ERRORS.has(code) &&
                    attempt < RENAME_RETRY_DELAYS_MS.length
                ) {
                    sleepSync(RENAME_RETRY_DELAYS_MS[attempt]);
                    continue;
                }
                throw err;
            }
        }
    } catch (err) {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // Ignore close error during failure cleanup.
            }
            fd = undefined;
        }
        try {
            fs.unlinkSync(tmpPath);
        } catch {
            // Ignore unlink error during failure cleanup.
        }
        throw err;
    }
}

/**
 * Normalizes a directory path via `fs.realpathSync.native` (resolving Windows 8.3 short paths)
 * before passing it to `fs.watch`, falling back cleanly when the directory does not exist.
 */
export function resolveSafeWatchDir(dirPath: string): string {
    try {
        if (typeof fs.realpathSync.native === "function") {
            return fs.realpathSync.native(dirPath);
        }
    } catch {
        // Fall through to standard realpathSync / path.resolve.
    }
    try {
        return fs.realpathSync(dirPath);
    } catch {
        return path.resolve(dirPath);
    }
}
