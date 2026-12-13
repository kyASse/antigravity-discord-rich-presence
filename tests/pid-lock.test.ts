import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    DAEMON_SHUTDOWN_SIGNALS,
    PidLockManager,
    isPidAlive,
    registerDaemonShutdownSignals,
    resolveDefaultPidFilePath
} from "../src/pid-lock.js";

function spawnSleepChild(ms = 10_000) {
    return spawn(process.execPath, ["-e", `setTimeout(() => {}, ${ms})`], {
        stdio: "ignore"
    });
}

describe("pid-lock", () => {
    it("resolves default pid file path from AGY_DISCORD_PID_FILE or plugin data dir", () => {
        assert.equal(
            resolveDefaultPidFilePath({
                env: { AGY_DISCORD_PID_FILE: "  /custom/run/my.pid  ", PLUGIN_DATA: "/ignored" },
                homedir: "/home/alice"
            }),
            path.resolve("/custom/run/my.pid")
        );
        assert.equal(
            resolveDefaultPidFilePath({
                env: { AGY_DISCORD_PID_FILE: "   ", PLUGIN_DATA: "/custom/data" },
                homedir: "/home/alice"
            }),
            path.join(path.resolve("/custom/data"), "daemon.pid")
        );
        assert.equal(
            resolveDefaultPidFilePath({ env: {}, homedir: "/home/alice" }),
            path.join("/home/alice", ".gemini", "antigravity-discord-rpc", "daemon.pid")
        );
    });

    it("checks PID liveness safely for valid, invalid, and dead PIDs", () => {
        assert.equal(isPidAlive(process.pid), true);
        assert.equal(isPidAlive(0), false);
        assert.equal(isPidAlive(-1), false);
        assert.equal(isPidAlive(1.5), false);
        assert.equal(isPidAlive(99_999_999), false);
    });

    it("claimOwnership writes { pid, token, startedAt } at 0o600 and returns acquired", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pid-claim-"));
        try {
            const pidFile = path.join(tmpRoot, "daemon.pid");
            const manager = new PidLockManager({ pidFile, ownerToken: "tok-initial" });
            assert.equal(manager.pidFile, path.resolve(pidFile));
            assert.equal(manager.ownerToken, "tok-initial");

            const result = await manager.claimOwnership();
            assert.deepEqual(result, { acquired: true, reason: "acquired" });

            const raw = fs.readFileSync(pidFile, "utf8");
            const parsed = JSON.parse(raw) as { pid: number; token: string; startedAt: number };
            assert.equal(parsed.pid, process.pid);
            assert.equal(parsed.token, "tok-initial");
            assert.equal(typeof parsed.startedAt, "number");
            assert.ok(parsed.startedAt > 0);

            if (process.platform !== "win32") {
                assert.equal(fs.statSync(pidFile).mode & 0o777, 0o600);
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("yields already_running without overwriting when live PID passes probeIpc", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pid-live-"));
        const child = spawnSleepChild();
        try {
            assert.ok(child.pid && child.pid > 0);
            const pidFile = path.join(tmpRoot, "daemon.pid");
            const originalPayload = JSON.stringify({
                pid: child.pid,
                token: "existing-owner",
                startedAt: 1700000000000
            });
            fs.writeFileSync(pidFile, originalPayload, "utf8");

            const manager = new PidLockManager({ pidFile, ownerToken: "challenger" });
            const result = await manager.claimOwnership({
                probeIpc: async () => true
            });

            assert.deepEqual(result, {
                acquired: false,
                existingPid: child.pid,
                reason: "already_running"
            });
            assert.equal(fs.readFileSync(pidFile, "utf8"), originalPayload);
        } finally {
            child.kill();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("rechecks probeIpc once after recheckDelayMs and yields already_running when second probe succeeds", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pid-recheck-"));
        const child = spawnSleepChild();
        try {
            assert.ok(child.pid && child.pid > 0);
            const pidFile = path.join(tmpRoot, "daemon.pid");
            fs.writeFileSync(
                pidFile,
                JSON.stringify({ pid: child.pid, token: "spawning-owner", startedAt: Date.now() }),
                "utf8"
            );

            let calls = 0;
            const manager = new PidLockManager({ pidFile });
            const start = Date.now();
            const result = await manager.claimOwnership({
                recheckDelayMs: 30,
                probeIpc: async () => {
                    calls += 1;
                    return calls >= 2;
                }
            });
            const elapsed = Date.now() - start;

            assert.equal(calls, 2);
            assert.ok(elapsed >= 20, `expected delay before recheck, got ${elapsed}ms`);
            assert.deepEqual(result, {
                acquired: false,
                existingPid: child.pid,
                reason: "already_running"
            });
        } finally {
            child.kill();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("returns unresponsive_pid without killing live PID when probeIpc stays false, and reclaims with forceOverwriteStale", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pid-unresp-"));
        const child = spawnSleepChild();
        try {
            assert.ok(child.pid && child.pid > 0);
            const pidFile = path.join(tmpRoot, "daemon.pid");
            fs.writeFileSync(
                pidFile,
                JSON.stringify({ pid: child.pid, token: "recycled-pid-owner", startedAt: 1000 }),
                "utf8"
            );

            const manager = new PidLockManager({ pidFile, ownerToken: "new-owner" });
            const first = await manager.claimOwnership({
                recheckDelayMs: 10,
                probeIpc: async () => false
            });

            assert.deepEqual(first, {
                acquired: false,
                existingPid: child.pid,
                reason: "unresponsive_pid"
            });
            assert.equal(isPidAlive(child.pid), true);

            const forced = await manager.claimOwnership({ forceOverwriteStale: true });
            assert.deepEqual(forced, { acquired: true, reason: "acquired" });
            const updated = JSON.parse(fs.readFileSync(pidFile, "utf8")) as {
                pid: number;
                token: string;
            };
            assert.equal(updated.pid, process.pid);
            assert.equal(updated.token, "new-owner");
        } finally {
            child.kill();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("reclaims dead-PID and malformed-JSON lockfiles automatically", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pid-stale-"));
        try {
            const pidFile = path.join(tmpRoot, "daemon.pid");

            // Dead PID
            fs.writeFileSync(
                pidFile,
                JSON.stringify({ pid: 99_999_999, token: "dead-owner", startedAt: 1000 }),
                "utf8"
            );
            const managerA = new PidLockManager({ pidFile, ownerToken: "owner-a" });
            assert.deepEqual(await managerA.claimOwnership(), { acquired: true, reason: "acquired" });
            assert.equal(
                (JSON.parse(fs.readFileSync(pidFile, "utf8")) as { token: string }).token,
                "owner-a"
            );

            // Malformed JSON
            fs.writeFileSync(pidFile, "{not valid json", "utf8");
            const managerB = new PidLockManager({ pidFile, ownerToken: "owner-b" });
            assert.deepEqual(await managerB.claimOwnership(), { acquired: true, reason: "acquired" });
            assert.equal(
                (JSON.parse(fs.readFileSync(pidFile, "utf8")) as { token: string }).token,
                "owner-b"
            );
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("returns security_error when pidFile is a symlink", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pid-sym-"));
        try {
            const realTarget = path.join(tmpRoot, "real-target.txt");
            fs.writeFileSync(realTarget, "untouched", "utf8");
            const symPidFile = path.join(tmpRoot, "daemon.pid");

            let fileSymlinkCreated = false;
            try {
                fs.symlinkSync(
                    realTarget,
                    symPidFile,
                    process.platform === "win32" ? "file" : undefined
                );
                fileSymlinkCreated = true;
            } catch (err) {
                if (!((process.platform === "win32") && (err as NodeJS.ErrnoException).code === "EPERM")) {
                    throw err;
                }
            }

            if (fileSymlinkCreated) {
                const manager = new PidLockManager({ pidFile: symPidFile });
                const result = await manager.claimOwnership();
                assert.deepEqual(result, { acquired: false, reason: "security_error" });
                assert.equal(fs.readFileSync(realTarget, "utf8"), "untouched");
            }

            // Also verify symlinked/junction parent directory fails closed
            const realDir = path.join(tmpRoot, "real-dir");
            fs.mkdirSync(realDir);
            const symDir = path.join(tmpRoot, "sym-dir");
            let dirSymlinkCreated = false;
            try {
                fs.symlinkSync(
                    realDir,
                    symDir,
                    process.platform === "win32" ? "junction" : "dir"
                );
                dirSymlinkCreated = true;
            } catch (err) {
                if (!((process.platform === "win32") && (err as NodeJS.ErrnoException).code === "EPERM")) {
                    throw err;
                }
            }

            if (dirSymlinkCreated) {
                const nestedPid = path.join(symDir, "daemon.pid");
                const manager = new PidLockManager({ pidFile: nestedPid });
                const result = await manager.claimOwnership();
                assert.deepEqual(result, { acquired: false, reason: "security_error" });
                assert.equal(fs.existsSync(path.join(realDir, "daemon.pid")), false);
            }

            assert.ok(
                fileSymlinkCreated || dirSymlinkCreated,
                "Expected at least one symlink or junction check to run"
            );
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("releaseOwnership removes pidFile only when token matches ownerToken", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pid-rel-"));
        try {
            const pidFile = path.join(tmpRoot, "daemon.pid");
            const ownerA = new PidLockManager({ pidFile, ownerToken: "token-a" });
            const ownerB = new PidLockManager({ pidFile, ownerToken: "token-b" });

            await ownerA.claimOwnership();
            assert.equal(fs.existsSync(pidFile), true);

            // Simulate newer owner overwriting lockfile
            await ownerB.claimOwnership({ forceOverwriteStale: true });

            // Owner A releasing must not delete Owner B's lockfile
            ownerA.releaseOwnership();
            assert.equal(fs.existsSync(pidFile), true);
            assert.equal(
                (JSON.parse(fs.readFileSync(pidFile, "utf8")) as { token: string }).token,
                "token-b"
            );

            // Owner B releasing deletes it
            ownerB.releaseOwnership();
            assert.equal(fs.existsSync(pidFile), false);

            // Releasing when missing or corrupt does not throw
            ownerB.releaseOwnership();
            fs.writeFileSync(pidFile, "{bad", "utf8");
            ownerB.releaseOwnership();
            assert.equal(fs.existsSync(pidFile), true);

            // Default ownerToken is generated when omitted
            const autoOwner = new PidLockManager({ pidFile });
            assert.match(autoOwner.ownerToken, /^[0-9a-f]{32}$/);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("registerDaemonShutdownSignals covers all 4 signals, invokes onShutdown once, and cleans up on dispose", () => {
        assert.deepEqual(DAEMON_SHUTDOWN_SIGNALS, ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]);

        const emitter = new EventEmitter();
        let shutdownCalls = 0;
        const dispose = registerDaemonShutdownSignals(() => {
            shutdownCalls += 1;
        }, emitter);

        for (const sig of DAEMON_SHUTDOWN_SIGNALS) {
            assert.equal(emitter.listenerCount(sig), 1, `expected listener on ${sig}`);
        }

        emitter.emit("SIGINT");
        emitter.emit("SIGHUP");
        emitter.emit("SIGTERM");
        emitter.emit("SIGBREAK");
        assert.equal(shutdownCalls, 1);

        dispose();
        for (const sig of DAEMON_SHUTDOWN_SIGNALS) {
            assert.equal(emitter.listenerCount(sig), 0, `expected 0 listeners on ${sig} after dispose`);
        }

        // Emitting after dispose does nothing
        emitter.emit("SIGINT");
        assert.equal(shutdownCalls, 1);
    });
});
