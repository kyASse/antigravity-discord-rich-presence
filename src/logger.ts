import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertNoSymlinkInChainSync, resolvePluginDataDir } from "./fs-atomic.js";
import { sanitizeLogLine } from "./sanitizer.js";

export const DAEMON_LOG_MAX_BYTES = 524_288; // 512 KB

const LOG_FILE_MODE = 0o600;
const BUFFER_FLUSH_DELAY_MS = 120;
const BUFFER_FLUSH_BYTES = 4096;
const DEFAULT_MAX_RECENT_LINES = 200;
const PRE_SEED_TAIL_BYTES = 65_536;

export type LogLevel = "INFO" | "WARN" | "ERROR";

export interface LogOptions {
    sync?: boolean;
}

export interface DaemonLoggerOptions {
    logFile?: string;
    silent?: boolean;
    maxBytes?: number;
    homeDir?: string;
    maxRecentLines?: number;
}

const activeLoggerRefs = new Set<WeakRef<DaemonLogger>>();
let exitHookRegistered = false;

function registerExitFlush(logger: DaemonLogger): void {
    for (const ref of activeLoggerRefs) {
        if (!ref.deref()) {
            activeLoggerRefs.delete(ref);
        }
    }
    activeLoggerRefs.add(new WeakRef(logger));

    if (exitHookRegistered) {
        return;
    }
    exitHookRegistered = true;

    process.once("exit", () => {
        for (const ref of activeLoggerRefs) {
            ref.deref()?.flush();
        }
        activeLoggerRefs.clear();
    });
}

function isEnoent(err: unknown): boolean {
    return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function bestEffortChmod(targetPath: string, mode: number): void {
    try {
        fs.chmodSync(targetPath, mode);
    } catch {
        // Ignore chmod failures on filesystems without POSIX mode support.
    }
}

/**
 * Resolves the default daemon log file path.
 * Uses `AGY_DISCORD_LOG_FILE` when non-empty; otherwise `<resolvePluginDataDir()>/daemon.log`.
 */
export function resolveDefaultLogFilePath(options?: {
    env?: NodeJS.ProcessEnv;
    homedir?: string;
}): string {
    const env = options?.env ?? process.env;
    const raw = env.AGY_DISCORD_LOG_FILE?.trim();
    if (raw && raw.length > 0) {
        return path.resolve(raw);
    }
    return path.join(resolvePluginDataDir(options), "daemon.log");
}

/**
 * Rotating, buffered + crash-safe, redacted daemon logger writing `0o600` log files.
 * All filesystem operations fail cleanly without throwing.
 */
export class DaemonLogger {
    private readonly logFile: string;
    private readonly maxBytes: number;
    private readonly homeDir: string;
    private readonly maxRecentLines: number;
    private silent: boolean;

    private recentLines: string[] = [];
    private pendingLines: string[] = [];
    private pendingBytes = 0;
    private flushTimer: ReturnType<typeof setTimeout> | null = null;
    private flushingPromise: Promise<void> | null = null;
    private logBytes = 0;
    private bytesInitialized = false;
    private lastLogAt = 0;

    constructor(options: DaemonLoggerOptions = {}) {
        const trimmedLogFile = options.logFile?.trim();
        this.logFile = trimmedLogFile
            ? path.resolve(trimmedLogFile)
            : resolveDefaultLogFilePath();
        this.silent = Boolean(options.silent);
        this.maxBytes =
            typeof options.maxBytes === "number" &&
            Number.isFinite(options.maxBytes) &&
            options.maxBytes > 0
                ? Math.trunc(options.maxBytes)
                : DAEMON_LOG_MAX_BYTES;
        this.homeDir = options.homeDir ?? os.homedir();
        this.maxRecentLines =
            typeof options.maxRecentLines === "number" &&
            Number.isFinite(options.maxRecentLines) &&
            options.maxRecentLines >= 1
                ? Math.trunc(options.maxRecentLines)
                : DEFAULT_MAX_RECENT_LINES;

        this.preSeedRecentLines();
        registerExitFlush(this);
    }

    /**
     * Returns recent redacted log lines from the in-memory ring buffer (oldest -> newest).
     * When `limit` is provided, clamps it to `1..maxRecentLines`.
     */
    getRecentLines(limit?: number): string[] {
        if (this.recentLines.length === 0) {
            return [];
        }
        if (limit === undefined) {
            return this.recentLines.slice();
        }
        const normalized = Number.isFinite(limit) ? Math.trunc(limit) : this.maxRecentLines;
        const clamped = Math.min(this.maxRecentLines, Math.max(1, normalized));
        if (clamped >= this.recentLines.length) {
            return this.recentLines.slice();
        }
        return this.recentLines.slice(this.recentLines.length - clamped);
    }

    setSilent(silent: boolean): void {
        this.silent = Boolean(silent);
    }

    isSilent(): boolean {
        return this.silent;
    }

    info(msg: string, opts?: LogOptions): void {
        this.log("INFO", msg, opts);
    }

    warn(msg: string, opts?: LogOptions): void {
        this.log("WARN", msg, opts);
    }

    error(msg: string, opts?: LogOptions): void {
        this.log("ERROR", msg, opts);
    }

    log(level: LogLevel, msg: string, opts?: LogOptions): void {
        if (this.silent) {
            return;
        }

        const sanitized = sanitizeLogLine(String(msg ?? ""), this.homeDir);
        const formatted = `[${new Date().toISOString()}] [${level}] ${sanitized}`;
        const line = `${formatted}\n`;
        const lineBytes = Buffer.byteLength(line, "utf8");

        this.pushRecentLine(formatted);

        const isColdFirstLine = this.lastLogAt === 0;
        const shouldSync =
            opts?.sync === true ||
            level === "ERROR" ||
            level === "WARN" ||
            sanitized.includes("[boot]") ||
            isColdFirstLine;

        this.lastLogAt = Date.now();

        try {
            this.ensureLogBytesInitialized();
            if (this.logBytes + this.pendingBytes + lineBytes > this.maxBytes) {
                if (this.pendingLines.length > 0) {
                    this.flush();
                }
                if (this.logBytes > 0 && this.logBytes + lineBytes > this.maxBytes) {
                    this.ensureSafeTargetSync();
                    this.rotateLogFile();
                }
            }
        } catch {
            // Never allow pre-flight check failures to throw out of logger calls.
        }

        this.pendingLines.push(line);
        this.pendingBytes += lineBytes;

        if (shouldSync) {
            this.flush();
            return;
        }

        if (this.pendingBytes >= BUFFER_FLUSH_BYTES) {
            this.clearFlushTimer();
            void this.flushAsync();
            return;
        }

        if (!this.flushTimer) {
            this.flushTimer = setTimeout(() => {
                this.flushTimer = null;
                void this.flushAsync();
            }, BUFFER_FLUSH_DELAY_MS);
            this.flushTimer.unref();
        }
    }

    flush(): void {
        this.clearFlushTimer();
        if (this.pendingLines.length === 0) {
            return;
        }

        const lines = this.pendingLines.splice(0, this.pendingLines.length);
        this.pendingBytes = 0;
        const payload = lines.join("");
        const payloadBytes = Buffer.byteLength(payload, "utf8");

        try {
            const isNewFile = this.prepareAppendSync(payloadBytes);
            fs.appendFileSync(this.logFile, payload, { encoding: "utf8", mode: LOG_FILE_MODE });
            if (isNewFile) {
                bestEffortChmod(this.logFile, LOG_FILE_MODE);
            }
            this.logBytes += payloadBytes;
        } catch {
            // Logger failures must never throw or terminate the daemon.
        }
    }

    async flushAsync(): Promise<void> {
        this.clearFlushTimer();
        if (this.flushingPromise) {
            await this.flushingPromise;
            if (this.pendingLines.length === 0) {
                return;
            }
        }

        const run = async (): Promise<void> => {
            while (this.pendingLines.length > 0) {
                const lines = this.pendingLines.splice(0, this.pendingLines.length);
                this.pendingBytes = 0;
                const payload = lines.join("");
                const payloadBytes = Buffer.byteLength(payload, "utf8");

                try {
                    const isNewFile = this.prepareAppendSync(payloadBytes);
                    await fs.promises.appendFile(this.logFile, payload, {
                        encoding: "utf8",
                        mode: LOG_FILE_MODE
                    });
                    if (isNewFile) {
                        try {
                            await fs.promises.chmod(this.logFile, LOG_FILE_MODE);
                        } catch {
                            // Ignore chmod failures on filesystems without POSIX mode support.
                        }
                    }
                    this.logBytes += payloadBytes;
                } catch {
                    // Logger failures must never throw or terminate the daemon.
                }
            }
        };

        this.flushingPromise = run().finally(() => {
            this.flushingPromise = null;
        });
        await this.flushingPromise;
    }

    private pushRecentLine(line: string): void {
        this.recentLines.push(line);
        if (this.recentLines.length > this.maxRecentLines) {
            this.recentLines.splice(0, this.recentLines.length - this.maxRecentLines);
        }
    }

    private preSeedRecentLines(): void {
        let fd: number | undefined;
        try {
            assertNoSymlinkInChainSync(this.logFile, { expectDir: false });
            fd = fs.openSync(this.logFile, "r");
            const stats = fs.fstatSync(fd);
            if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1 || stats.size <= 0) {
                return;
            }

            const readSize = Math.min(stats.size, PRE_SEED_TAIL_BYTES);
            const offset = stats.size - readSize;
            const buf = Buffer.allocUnsafe(readSize);
            let bytesReadTotal = 0;
            while (bytesReadTotal < readSize) {
                const read = fs.readSync(
                    fd,
                    buf,
                    bytesReadTotal,
                    readSize - bytesReadTotal,
                    offset + bytesReadTotal
                );
                if (read <= 0) {
                    break;
                }
                bytesReadTotal += read;
            }

            let text = buf.subarray(0, bytesReadTotal).toString("utf8");
            if (offset > 0) {
                const firstNewline = text.indexOf("\n");
                if (firstNewline === -1) {
                    return;
                }
                text = text.slice(firstNewline + 1);
            } else {
                text = text.replace(/^\uFEFF/, "");
            }

            const seeded: string[] = [];
            for (const rawLine of text.split(/\r?\n/)) {
                if (rawLine.length === 0) {
                    continue;
                }
                seeded.push(sanitizeLogLine(rawLine, this.homeDir));
            }
            this.recentLines =
                seeded.length > this.maxRecentLines
                    ? seeded.slice(seeded.length - this.maxRecentLines)
                    : seeded;
        } catch {
            // Fail silently on missing, symlinked, or unreadable log files.
        } finally {
            if (fd !== undefined) {
                try {
                    fs.closeSync(fd);
                } catch {
                    // Ignore close errors.
                }
            }
        }
    }

    private prepareAppendSync(payloadBytes: number): boolean {
        this.ensureSafeTargetSync();
        this.ensureLogBytesInitialized();
        if (this.logBytes > 0 && this.logBytes + payloadBytes > this.maxBytes) {
            this.rotateLogFile();
        }
        return this.logBytes === 0;
    }

    private clearFlushTimer(): void {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
    }

    private ensureSafeTargetSync(): void {
        const dir = path.dirname(this.logFile);
        assertNoSymlinkInChainSync(dir, { expectDir: true });
        fs.mkdirSync(dir, { recursive: true });
        assertNoSymlinkInChainSync(dir, { expectDir: true });
        assertNoSymlinkInChainSync(this.logFile, { expectDir: false });
    }

    private ensureLogBytesInitialized(): void {
        if (this.bytesInitialized) {
            return;
        }
        try {
            const stats = fs.lstatSync(this.logFile);
            if (!stats.isSymbolicLink() && stats.isFile()) {
                this.logBytes = stats.size;
            }
        } catch (err) {
            if (!isEnoent(err)) {
                return;
            }
            this.logBytes = 0;
        }
        this.bytesInitialized = true;
    }

    private rotateLogFile(): void {
        const backupFile = `${this.logFile}.1`;

        let currentStats: fs.Stats;
        try {
            currentStats = fs.lstatSync(this.logFile);
        } catch (err) {
            if (isEnoent(err)) {
                this.logBytes = 0;
                return;
            }
            throw err;
        }
        if (currentStats.isSymbolicLink() || !currentStats.isFile()) {
            throw new Error(`Refusing rotation for non-regular/symlink logFile: ${this.logFile}`);
        }

        try {
            const backupStats = fs.lstatSync(backupFile);
            if (backupStats.isSymbolicLink() || !backupStats.isFile()) {
                throw new Error(`Refusing rotation onto non-regular/symlink backup: ${backupFile}`);
            }
        } catch (err) {
            if (!isEnoent(err)) {
                throw err;
            }
        }

        assertNoSymlinkInChainSync(this.logFile, { expectDir: false });
        assertNoSymlinkInChainSync(backupFile, { expectDir: false });

        let rotatedViaCopy = false;
        try {
            fs.renameSync(this.logFile, backupFile);
        } catch {
            try {
                assertNoSymlinkInChainSync(backupFile, { expectDir: false });
                try {
                    fs.unlinkSync(backupFile);
                } catch (unlinkErr) {
                    if (!isEnoent(unlinkErr)) {
                        throw unlinkErr;
                    }
                }
                fs.renameSync(this.logFile, backupFile);
            } catch {
                assertNoSymlinkInChainSync(backupFile, { expectDir: false });
                fs.copyFileSync(this.logFile, backupFile);
                bestEffortChmod(backupFile, LOG_FILE_MODE);
                fs.writeFileSync(this.logFile, "", { mode: LOG_FILE_MODE });
                bestEffortChmod(this.logFile, LOG_FILE_MODE);
                rotatedViaCopy = true;
            }
        }

        bestEffortChmod(backupFile, LOG_FILE_MODE);
        if (!rotatedViaCopy) {
            fs.writeFileSync(this.logFile, "", { mode: LOG_FILE_MODE });
            bestEffortChmod(this.logFile, LOG_FILE_MODE);
        }
        this.logBytes = 0;
    }
}
