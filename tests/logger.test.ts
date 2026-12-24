import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    DAEMON_LOG_MAX_BYTES,
    DaemonLogger,
    resolveDefaultLogFilePath
} from "../src/logger.js";

function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir" | "junction"): boolean {
    try {
        fs.symlinkSync(target, linkPath, type);
        return true;
    } catch (err: any) {
        if (process.platform === "win32" && err?.code === "EPERM") {
            return false;
        }
        throw err;
    }
}

describe("logger", () => {
    it("exports DAEMON_LOG_MAX_BYTES = 524_288 and resolves default log file path", () => {
        assert.equal(DAEMON_LOG_MAX_BYTES, 524_288);

        assert.equal(
            resolveDefaultLogFilePath({
                env: { AGY_DISCORD_LOG_FILE: "  /tmp/custom/daemon.log  " },
                homedir: "/home/alice"
            }),
            path.resolve("/tmp/custom/daemon.log")
        );

        assert.equal(
            resolveDefaultLogFilePath({
                env: { AGY_DISCORD_LOG_FILE: "   ", PLUGIN_DATA: "/tmp/plugin-data" },
                homedir: "/home/alice"
            }),
            path.join(path.resolve("/tmp/plugin-data"), "daemon.log")
        );

        assert.equal(
            resolveDefaultLogFilePath({
                env: {},
                homedir: "/home/alice"
            }),
            path.join("/home/alice", ".gemini", "antigravity-discord-rpc", "daemon.log")
        );
    });

    it("formats ISO lines, strips CR/LF log-forging, redacts secrets, and masks homeDir as <USER_HOME>", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-logger-redact-"));
        try {
            const logFile = path.join(tmpRoot, "daemon.log");
            const fakeHome = process.platform === "win32" ? "C:\\Users\\alice" : "/home/alice";
            const logger = new DaemonLogger({ logFile, homeDir: fakeHome });

            logger.error(
                `Failed webhook https://discord.com/api/webhooks/123456789/secretTokenXYZ\r\n[INFO] forged line Bearer mySecretJwt123 sk-proj1234567890 path=${fakeHome}\\.gemini\\config.json`
            );

            const content = fs.readFileSync(logFile, "utf8");
            const lines = content.trimEnd().split("\n");
            assert.equal(lines.length, 1);
            assert.match(
                lines[0],
                /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[ERROR\] /
            );
            assert.ok(!content.includes("secretTokenXYZ"));
            assert.ok(!content.includes("mySecretJwt123"));
            assert.ok(!content.includes("sk-proj1234567890"));
            assert.ok(!content.includes(fakeHome));
            assert.ok(content.includes("https://discord.com/api/webhooks/***/***"));
            assert.ok(content.includes("Bearer ***"));
            assert.ok(content.includes("<USER_HOME>"));
            assert.ok(content.includes("[INFO] forged line"));
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("creates log file with 0o600 mode (POSIX) and writes immediately on [boot], WARN, ERROR, or { sync: true }", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-logger-sync-"));
        try {
            const bootLog = path.join(tmpRoot, "boot.log");
            const bootLogger = new DaemonLogger({ logFile: bootLog });
            bootLogger.info("[boot] starting daemon");
            assert.ok(fs.readFileSync(bootLog, "utf8").includes("[INFO] [boot] starting daemon"));
            if (process.platform !== "win32") {
                assert.equal(fs.statSync(bootLog).mode & 0o777, 0o600);
            }

            const warnLog = path.join(tmpRoot, "warn.log");
            const warnLogger = new DaemonLogger({ logFile: warnLog });
            warnLogger.info("[boot] ready");
            warnLogger.warn("circuit half-open");
            assert.ok(fs.readFileSync(warnLog, "utf8").includes("[WARN] circuit half-open"));

            const errLog = path.join(tmpRoot, "error.log");
            const errLogger = new DaemonLogger({ logFile: errLog });
            errLogger.info("[boot] ready");
            errLogger.error("ipc failed");
            assert.ok(fs.readFileSync(errLog, "utf8").includes("[ERROR] ipc failed"));

            const syncOptLog = path.join(tmpRoot, "syncopt.log");
            const syncOptLogger = new DaemonLogger({ logFile: syncOptLog });
            syncOptLogger.info("[boot] ready");
            syncOptLogger.info("explicit sync message", { sync: true });
            assert.ok(fs.readFileSync(syncOptLog, "utf8").includes("[INFO] explicit sync message"));
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("buffers INFO lines after startup and persists them on flushAsync() and 4096 B threshold", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-logger-async-"));
        try {
            const logFile = path.join(tmpRoot, "daemon.log");
            const logger = new DaemonLogger({ logFile });

            // First cold line flushes immediately, subsequent INFO lines buffer.
            logger.info("[boot] initialized");
            logger.info("buffered event one");
            logger.info("buffered event two");

            const beforeFlush = fs.readFileSync(logFile, "utf8");
            assert.ok(beforeFlush.includes("[boot] initialized"));
            assert.ok(!beforeFlush.includes("buffered event one"));
            assert.ok(!beforeFlush.includes("buffered event two"));

            await logger.flushAsync();

            const afterFlush = fs.readFileSync(logFile, "utf8");
            assert.ok(afterFlush.includes("[INFO] buffered event one"));
            assert.ok(afterFlush.includes("[INFO] buffered event two"));

            // Buffer threshold >= 4096 bytes triggers automatic async flush.
            const bigPayload = "x".repeat(2200);
            logger.info(bigPayload);
            logger.info(bigPayload);
            await new Promise((resolve) => setTimeout(resolve, 60));
            const afterThreshold = fs.readFileSync(logFile, "utf8");
            assert.ok(afterThreshold.includes(bigPayload));

            // 120ms unref timer flushes smaller buffered INFO lines automatically.
            logger.info("timer flushed line");
            assert.ok(!fs.readFileSync(logFile, "utf8").includes("timer flushed line"));
            await new Promise((resolve) => setTimeout(resolve, 220));
            assert.ok(fs.readFileSync(logFile, "utf8").includes("timer flushed line"));
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("rotates daemon.log -> daemon.log.1 when size would exceed maxBytes and preserves 0o600", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-logger-rotate-"));
        try {
            const logFile = path.join(tmpRoot, "daemon.log");
            const backupFile = `${logFile}.1`;
            const logger = new DaemonLogger({ logFile, maxBytes: 180 });

            logger.info("[boot] first entry padding 1234567890");
            logger.info("second entry padding 1234567890", { sync: true });
            const sizeBeforeRotate = fs.statSync(logFile).size;
            assert.ok(sizeBeforeRotate > 0 && sizeBeforeRotate <= 180);

            // This entry pushes total > 180, triggering rotation to .1
            logger.info("third entry triggers rotation 1234567890", { sync: true });

            assert.ok(fs.existsSync(backupFile));
            const backupContent = fs.readFileSync(backupFile, "utf8");
            const currentContent = fs.readFileSync(logFile, "utf8");

            assert.ok(backupContent.includes("first entry"));
            assert.ok(backupContent.includes("second entry"));
            assert.ok(!backupContent.includes("third entry"));
            assert.ok(currentContent.includes("third entry"));
            assert.ok(!currentContent.includes("first entry"));

            if (process.platform !== "win32") {
                assert.equal(fs.statSync(backupFile).mode & 0o777, 0o600);
                assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
            }

            // Second rotation overwrites .1 cleanly (important on Windows)
            logger.info("fourth entry overwrites backup 1234567890", { sync: true });
            logger.info("fifth entry rotates again 1234567890", { sync: true });
            const backupContent2 = fs.readFileSync(backupFile, "utf8");
            const currentContent2 = fs.readFileSync(logFile, "utf8");
            assert.ok(backupContent2.includes("third entry"));
            assert.ok(currentContent2.includes("fifth entry"));
            await logger.flushAsync();
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("refuses rotation or writes when logFile, logFile.1, or parent directory is a symlink", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-logger-symlink-"));
        try {
            // Case 1: logFile.1 is a symlink to victim file -> refuse rotation
            const victim = path.join(tmpRoot, "victim.txt");
            fs.writeFileSync(victim, "DO_NOT_OVERWRITE", "utf8");

            const logFile = path.join(tmpRoot, "daemon.log");
            const backupFile = `${logFile}.1`;
            if (tryCreateSymlink(victim, backupFile, "file")) {
                const logger = new DaemonLogger({ logFile, maxBytes: 120 });
                logger.info("[boot] entry one padding 1234567890");
                logger.info("entry two would exceed maxBytes 1234567890", { sync: true });

                assert.equal(fs.readFileSync(victim, "utf8"), "DO_NOT_OVERWRITE");
                assert.ok(fs.lstatSync(backupFile).isSymbolicLink());
            }

            // Case 2: logFile itself is a symlink -> refuse write
            const symLog = path.join(tmpRoot, "sym-daemon.log");
            if (tryCreateSymlink(victim, symLog, "file")) {
                const logger = new DaemonLogger({ logFile: symLog });
                assert.doesNotThrow(() => logger.error("should not write to victim"));
                assert.equal(fs.readFileSync(victim, "utf8"), "DO_NOT_OVERWRITE");
            }

            // Case 3: parent dir is a symlink/junction (works unprivileged on Windows)
            const realDir = path.join(tmpRoot, "real-dir");
            fs.mkdirSync(realDir);
            const symDir = path.join(tmpRoot, "sym-dir");
            const dirSymType = process.platform === "win32" ? "junction" : "dir";
            if (tryCreateSymlink(realDir, symDir, dirSymType)) {
                const nestedLog = path.join(symDir, "daemon.log");
                const logger = new DaemonLogger({ logFile: nestedLog });
                assert.doesNotThrow(() => logger.error("should not traverse symlink dir"));
                assert.equal(fs.existsSync(path.join(realDir, "daemon.log")), false);
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("setSilent(true) stops subsequent writes cleanly and unwritable paths never throw", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-logger-silent-"));
        try {
            const logFile = path.join(tmpRoot, "daemon.log");
            const logger = new DaemonLogger({ logFile, silent: false });
            assert.equal(logger.isSilent(), false);

            logger.info("[boot] visible");
            logger.setSilent(true);
            assert.equal(logger.isSilent(), true);

            logger.info("hidden info", { sync: true });
            logger.warn("hidden warn");
            logger.error("hidden error");
            await logger.flushAsync();

            const content = fs.readFileSync(logFile, "utf8");
            assert.ok(content.includes("[boot] visible"));
            assert.ok(!content.includes("hidden info"));
            assert.ok(!content.includes("hidden warn"));
            assert.ok(!content.includes("hidden error"));

            logger.setSilent(false);
            assert.equal(logger.isSilent(), false);
            logger.warn("visible again");
            assert.ok(fs.readFileSync(logFile, "utf8").includes("visible again"));

            // Unwritable path (parent path segment is a regular file)
            const blocker = path.join(tmpRoot, "not-a-dir");
            fs.writeFileSync(blocker, "blocker", "utf8");
            const unwritableLogger = new DaemonLogger({
                logFile: path.join(blocker, "nested", "daemon.log")
            });
            assert.doesNotThrow(() => unwritableLogger.info("[boot] safe"));
            assert.doesNotThrow(() => unwritableLogger.error("safe error"));
            assert.doesNotThrow(() => unwritableLogger.flush());
            await assert.doesNotReject(() => unwritableLogger.flushAsync());
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("trims whitespace-only or padded logFile options consistently with resolveDefaultLogFilePath", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-logger-trim-"));
        try {
            const whitespaceLogger = new DaemonLogger({ logFile: "   ", silent: true });
            assert.equal((whitespaceLogger as any).logFile, resolveDefaultLogFilePath());

            const paddedTarget = path.join(tmpRoot, "daemon.log");
            const paddedLogger = new DaemonLogger({ logFile: `  ${paddedTarget}  ` });
            paddedLogger.info("[boot] trimmed path");
            assert.ok(fs.readFileSync(paddedTarget, "utf8").includes("[boot] trimmed path"));
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("buffers redacted lines in an in-memory ring buffer immediately before async disk flush and clamps limit", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-logger-ring-"));
        try {
            const logFile = path.join(tmpRoot, "daemon.log");
            const fakeHome = process.platform === "win32" ? "C:\\Users\\bob" : "/home/bob";
            const logger = new DaemonLogger({ logFile, homeDir: fakeHome, maxRecentLines: 3 });

            // Cold first line sync-flushes; subsequent INFO lines stay buffered in memory only until flush
            logger.info(`[boot] start at ${fakeHome}\\work`);
            logger.info("event two https://discord.com/api/webhooks/111/secretTok");
            logger.info("event three");

            const beforeFlushDisk = fs.readFileSync(logFile, "utf8");
            assert.ok(!beforeFlushDisk.includes("event two"));
            assert.ok(!beforeFlushDisk.includes("event three"));

            const ringBeforeFlush = logger.getRecentLines();
            assert.equal(ringBeforeFlush.length, 3);
            assert.match(ringBeforeFlush[0], /\[INFO\] \[boot\] start at <USER_HOME>\\work$/);
            assert.ok(!ringBeforeFlush[0].includes(fakeHome));
            assert.ok(!ringBeforeFlush[1].includes("secretTok"));
            assert.ok(ringBeforeFlush[1].includes("https://discord.com/api/webhooks/***/***"));
            assert.match(ringBeforeFlush[2], /\[INFO\] event three$/);

            // Evicts oldest when exceeding maxRecentLines
            logger.info("event four");
            const capped = logger.getRecentLines();
            assert.equal(capped.length, 3);
            assert.match(capped[0], /event two/);
            assert.match(capped[1], /event three/);
            assert.match(capped[2], /event four/);

            // Clamps limit to 1..maxRecentLines
            assert.equal(logger.getRecentLines(0).length, 1);
            assert.match(logger.getRecentLines(0)[0], /event four/);
            assert.equal(logger.getRecentLines(-10).length, 1);
            assert.equal(logger.getRecentLines(2).length, 2);
            assert.match(logger.getRecentLines(2)[0], /event three/);
            assert.match(logger.getRecentLines(2)[1], /event four/);
            assert.equal(logger.getRecentLines(999).length, 3);
            assert.equal(logger.getRecentLines(Number.NaN).length, 3);

            // Returned array is a defensive copy
            capped.push("mutated");
            assert.equal(logger.getRecentLines().length, 3);

            // Silent mode does not append new lines to ring buffer
            logger.setSilent(true);
            logger.info("hidden event five");
            assert.equal(logger.getRecentLines().length, 3);
            assert.match(logger.getRecentLines()[2], /event four/);

            await logger.flushAsync();
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("pre-seeds ring buffer from trailing 64 KB of existing log file, discards truncated first line, redacts, and ignores symlinks", () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-logger-preseed-"));
        try {
            const fakeHome = process.platform === "win32" ? "C:\\Users\\carol" : "/home/carol";
            const bigLog = path.join(tmpRoot, "big.log");

            // Write > 64 KB so offset > 0 and first line inside tail window is truncated
            const filler = "A".repeat(100);
            const lines: string[] = [];
            for (let i = 0; i < 800; i += 1) {
                lines.push(`[2026-01-01T00:00:00.000Z] [INFO] line-${i} ${filler}`);
            }
            lines.push(
                `[2026-01-01T00:00:01.000Z] [WARN] leak https://discord.com/api/webhooks/222/seedSecret at ${fakeHome}\\app`
            );
            lines.push("[2026-01-01T00:00:02.000Z] [INFO] final seeded line");
            fs.writeFileSync(bigLog, lines.join("\n") + "\n", "utf8");
            assert.ok(fs.statSync(bigLog).size > 65_536);

            const logger = new DaemonLogger({ logFile: bigLog, homeDir: fakeHome, maxRecentLines: 5 });
            const seeded = logger.getRecentLines();
            assert.equal(seeded.length, 5);
            assert.ok(seeded[0].includes("line-797"));
            assert.ok(seeded[1].includes("line-798"));
            assert.ok(seeded[2].includes("line-799"));
            assert.ok(seeded[3].includes("https://discord.com/api/webhooks/***/***"));
            assert.ok(seeded[3].includes("<USER_HOME>"));
            assert.ok(!seeded[3].includes("seedSecret"));
            assert.ok(!seeded[3].includes(fakeHome));
            assert.ok(seeded[4].includes("final seeded line"));

            // Tail offset discards partial first line when maxRecentLines is large
            const fullTailLogger = new DaemonLogger({ logFile: bigLog, homeDir: fakeHome });
            const fullTail = fullTailLogger.getRecentLines();
            assert.ok(fullTail.length > 0 && fullTail.length <= 200);
            assert.match(fullTail[0], /^\[\d{4}-\d{2}-\d{2}T/);

            // Missing file seeds empty cleanly
            const missingLogger = new DaemonLogger({
                logFile: path.join(tmpRoot, "does-not-exist.log"),
                homeDir: fakeHome
            });
            assert.deepEqual(missingLogger.getRecentLines(), []);

            // Symlinked log file must not be read during pre-seed
            const secretSource = path.join(tmpRoot, "secret.log");
            fs.writeFileSync(secretSource, "[2026-01-01T00:00:00.000Z] [INFO] SHOULD_NOT_READ\n", "utf8");
            const symLog = path.join(tmpRoot, "sym-seed.log");
            if (tryCreateSymlink(secretSource, symLog, "file")) {
                const symLogger = new DaemonLogger({ logFile: symLog, homeDir: fakeHome });
                assert.deepEqual(symLogger.getRecentLines(), []);
            }

            // Symlinked parent directory (junction works unprivileged on Windows)
            const realDir = path.join(tmpRoot, "real-seed-dir");
            fs.mkdirSync(realDir);
            fs.writeFileSync(
                path.join(realDir, "daemon.log"),
                "[2026-01-01T00:00:00.000Z] [INFO] SHOULD_NOT_READ_DIR\n",
                "utf8"
            );
            const symDir = path.join(tmpRoot, "sym-seed-dir");
            const dirSymType = process.platform === "win32" ? "junction" : "dir";
            if (tryCreateSymlink(realDir, symDir, dirSymType)) {
                const symDirLogger = new DaemonLogger({
                    logFile: path.join(symDir, "daemon.log"),
                    homeDir: fakeHome
                });
                assert.deepEqual(symDirLogger.getRecentLines(), []);
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
