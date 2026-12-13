import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    assertNoSymlinkInChainSync,
    resolvePluginDataDir,
    writeFileAtomicSync
} from "./fs-atomic.js";

const DEFAULT_LOCK_FILE_MODE = 0o600;
const DEFAULT_RECHECK_DELAY_MS = 80;
const MAX_RECHECK_DELAY_MS = 5000;
const SECURITY_FS_ERROR_RE = /symbolic link|non-regular|hardlink|expected directory|outside stopRoot/i;

export const DAEMON_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const;

export interface PidLockPayload {
    pid: number;
    token: string;
    startedAt: number;
}

export type PidLockClaimReason =
    | "acquired"
    | "already_running"
    | "unresponsive_pid"
    | "security_error";

export interface PidLockClaimResult {
    acquired: boolean;
    existingPid?: number;
    reason: PidLockClaimReason;
}

export interface PidLockManagerOptions {
    pidFile: string;
    ownerToken?: string;
    processNamePattern?: RegExp;
}

export interface PidLockClaimOptions {
    probeIpc?: () => Promise<boolean>;
    recheckDelayMs?: number;
    forceOverwriteStale?: boolean;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function boundDelayMs(ms: number | undefined): number {
    if (typeof ms !== "number" || !Number.isFinite(ms)) {
        return DEFAULT_RECHECK_DELAY_MS;
    }
    return Math.max(0, Math.min(MAX_RECHECK_DELAY_MS, Math.trunc(ms)));
}

function isSecurityFsError(err: unknown): boolean {
    return err instanceof Error && SECURITY_FS_ERROR_RE.test(err.message);
}

function readExistingLockPayload(pidFile: string): PidLockPayload | null {
    let raw: string;
    try {
        raw = fs.readFileSync(pidFile, "utf8");
    } catch {
        return null;
    }
    try {
        const parsed = JSON.parse(raw) as Partial<PidLockPayload> | null;
        if (!parsed || typeof parsed !== "object") {
            return null;
        }
        if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
            return null;
        }
        return {
            pid: parsed.pid,
            token: typeof parsed.token === "string" ? parsed.token : "",
            startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0
        };
    } catch {
        return null;
    }
}

async function safeProbeIpc(probeIpc?: () => Promise<boolean>): Promise<boolean> {
    if (!probeIpc) {
        return false;
    }
    try {
        return Boolean(await probeIpc());
    } catch {
        return false;
    }
}

/**
 * Resolves the default daemon PID lockfile path.
 * Uses `AGY_DISCORD_PID_FILE` when non-empty; otherwise `<resolvePluginDataDir()>/daemon.pid`.
 */
export function resolveDefaultPidFilePath(options?: {
    env?: NodeJS.ProcessEnv;
    homedir?: string;
}): string {
    const env = options?.env ?? process.env;
    const raw = env.AGY_DISCORD_PID_FILE?.trim();
    if (raw && raw.length > 0) {
        return path.resolve(raw);
    }
    return path.join(resolvePluginDataDir(options), "daemon.pid");
}

/**
 * Checks whether a positive integer OS PID is alive using signal 0 (`EPERM` counts as alive).
 */
export function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
    }
}

/**
 * Manages atomic, symlink-safe daemon PID lockfile ownership and token-guarded release.
 */
export class PidLockManager {
    public readonly pidFile: string;
    public readonly ownerToken: string;
    public readonly processNamePattern?: RegExp;

    constructor(options: PidLockManagerOptions) {
        this.pidFile = path.resolve(options.pidFile);
        this.ownerToken = options.ownerToken ?? crypto.randomBytes(16).toString("hex");
        this.processNamePattern = options.processNamePattern;
    }

    /**
     * Claims ownership of `pidFile`, probing IPC to protect live sibling daemons during cold-start
     * races, failing closed on symlinked paths, and avoiding blind kills on unresponsive PIDs.
     */
    async claimOwnership(options?: PidLockClaimOptions): Promise<PidLockClaimResult> {
        try {
            assertNoSymlinkInChainSync(this.pidFile, { expectDir: false });
        } catch {
            return { acquired: false, reason: "security_error" };
        }

        const existing = readExistingLockPayload(this.pidFile);
        if (
            existing &&
            existing.pid !== process.pid &&
            isPidAlive(existing.pid) &&
            !options?.forceOverwriteStale
        ) {
            if (await safeProbeIpc(options?.probeIpc)) {
                return {
                    acquired: false,
                    existingPid: existing.pid,
                    reason: "already_running"
                };
            }

            if (options?.probeIpc) {
                const delayMs = boundDelayMs(options.recheckDelayMs);
                if (delayMs > 0) {
                    await sleep(delayMs);
                }
                if (await safeProbeIpc(options.probeIpc)) {
                    return {
                        acquired: false,
                        existingPid: existing.pid,
                        reason: "already_running"
                    };
                }
            }

            return {
                acquired: false,
                existingPid: existing.pid,
                reason: "unresponsive_pid"
            };
        }

        const payload: PidLockPayload = {
            pid: process.pid,
            token: this.ownerToken,
            startedAt: Date.now()
        };

        try {
            writeFileAtomicSync(this.pidFile, `${JSON.stringify(payload)}\n`, {
                mode: DEFAULT_LOCK_FILE_MODE
            });
        } catch (err) {
            if (isSecurityFsError(err)) {
                return { acquired: false, reason: "security_error" };
            }
            throw err;
        }

        return { acquired: true, reason: "acquired" };
    }

    /**
     * Releases `pidFile` only if it is a regular non-symlink file owned by `this.ownerToken`.
     */
    releaseOwnership(): void {
        let stats: fs.Stats;
        try {
            stats = fs.lstatSync(this.pidFile);
        } catch {
            return;
        }

        if (stats.isSymbolicLink() || !stats.isFile()) {
            return;
        }

        let raw: string;
        try {
            raw = fs.readFileSync(this.pidFile, "utf8");
        } catch {
            return;
        }

        try {
            const parsed = JSON.parse(raw) as Partial<PidLockPayload> | null;
            if (parsed && typeof parsed === "object" && parsed.token === this.ownerToken) {
                fs.unlinkSync(this.pidFile);
            }
        } catch {
            // Ignore malformed JSON or unlink races during shutdown.
        }
    }
}

/**
 * Registers an idempotent shutdown callback across all daemon shutdown signals
 * (`SIGINT`, `SIGTERM`, `SIGHUP`, `SIGBREAK`) and returns a cleanup `dispose()` function.
 */
export function registerDaemonShutdownSignals(
    onShutdown: () => Promise<void> | void,
    proc: NodeJS.EventEmitter = process
): () => void {
    let invoked = false;
    const handler = () => {
        if (invoked) {
            return;
        }
        invoked = true;
        try {
            void Promise.resolve(onShutdown()).catch(() => {
                // Prevent unhandled rejection during signal shutdown.
            });
        } catch {
            // Ignore synchronous error during signal shutdown.
        }
    };

    const registered: Array<(typeof DAEMON_SHUTDOWN_SIGNALS)[number]> = [];
    for (const signal of DAEMON_SHUTDOWN_SIGNALS) {
        try {
            proc.on(signal, handler);
            registered.push(signal);
        } catch {
            // Ignore unsupported signals on specific platforms/emitters.
        }
    }

    let disposed = false;
    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        for (const signal of registered) {
            try {
                proc.removeListener(signal, handler);
            } catch {
                // Ignore listener removal errors.
            }
        }
    };
}
