import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sendIpcMessage } from "../src/ipc.js";

describe("E2E Integration & Build Verification", () => {
    it("ensures build script generates standalone bin/daemon.js and bin/dispatch.js", () => {
        execFileSync("node", ["scripts/build.mjs"], { stdio: "pipe" });
        const daemonPath = path.resolve("bin/daemon.js");
        const dispatchPath = path.resolve("bin/dispatch.js");
        assert.ok(fs.existsSync(daemonPath), "bin/daemon.js should exist");
        assert.ok(fs.existsSync(dispatchPath), "bin/dispatch.js should exist");

        const daemonContent = fs.readFileSync(daemonPath, "utf-8");
        const dispatchContent = fs.readFileSync(dispatchPath, "utf-8");
        assert.ok(daemonContent.startsWith("#!/usr/bin/env node"), "bin/daemon.js must include shebang");
        assert.ok(dispatchContent.startsWith("#!/usr/bin/env node"), "bin/dispatch.js must include shebang");
    });

    it("validates plugin.json and hooks.json manifests", () => {
        const pkg = JSON.parse(fs.readFileSync("package.json", "utf-8"));
        const plugin = JSON.parse(fs.readFileSync("plugin.json", "utf-8"));
        const hooks = JSON.parse(fs.readFileSync("hooks.json", "utf-8"));
        assert.equal(plugin.name, "antigravity-discord-presence");
        assert.equal(plugin.version, pkg.version, "plugin.json version must match package.json version");
        assert.ok(hooks["discord-presence"] !== undefined, "hooks.json must contain discord-presence group");
        const groupKeys = Object.keys(hooks);
        assert.equal(groupKeys.length, 1, "hooks.json must not register duplicate hook groups");
        assert.equal(groupKeys[0], "discord-presence");
    });

    it("verifies bin/daemon.js boots cleanly under Node ESM and accepts an IPC hook", async () => {
        const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-data-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-e2e-daemon-${process.pid}-${Date.now()}`
            : path.join(tmpDataDir, "daemon.sock");

        const child = spawn("node", ["bin/daemon.js"], {
            stdio: ["ignore", "pipe", "pipe"],
            env: {
                ...process.env,
                PLUGIN_DATA: tmpDataDir,
                AGY_IPC_PATH: testPipe,
                AGY_DISCORD_PID_FILE: "",
                AGY_DISCORD_LOG_FILE: "",
                AGY_DISCORD_WATCHDOG_TIMEOUT: "60"
            }
        });

        let stderr = "";
        let childExitedEarly = false;
        child.stderr?.on("data", (chunk: Buffer | string) => {
            stderr += chunk.toString();
        });
        const onExit = () => {
            childExitedEarly = true;
        };
        child.once("exit", onExit);

        try {
            let delivered = false;
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline && !childExitedEarly) {
                delivered = await sendIpcMessage(
                    { event: "PreInvocation", conversationId: "e2e-boot" },
                    200,
                    testPipe
                );
                if (delivered) break;
                await new Promise((r) => setTimeout(r, 50));
            }

            assert.equal(childExitedEarly, false, `bin/daemon.js exited early. stderr: ${stderr}`);
            assert.equal(stderr.includes("Dynamic require"), false, `Unexpected ESM dynamic require error: ${stderr}`);
            assert.equal(delivered, true, "bin/daemon.js did not accept IPC hook within 3s");
        } finally {
            child.removeListener("exit", onExit);
            if (!child.killed && child.exitCode === null) {
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, 1500);
                    timer.unref();
                    child.once("exit", () => {
                        clearTimeout(timer);
                        resolve();
                    });
                    child.kill();
                });
            }
            fs.rmSync(tmpDataDir, { recursive: true, force: true });
        }
    });

    it("verifies bin/dispatch.js responds correctly as a hook command", () => {
        const offlinePipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-e2e-dispatch-offline-${process.pid}-${Date.now()}`
            : `/tmp/agy-e2e-dispatch-offline-${process.pid}-${Date.now()}.sock`;
        const output = execFileSync("node", ["bin/dispatch.js", "--event", "PreToolUse"], {
            encoding: "utf-8",
            env: {
                ...process.env,
                AGY_IPC_PATH: offlinePipe,
                AGY_AUTO_SPAWN: "false"
            }
        });
        const parsed = JSON.parse(output.trim());
        assert.equal(parsed.decision, "allow");
    });

    it("validates package.json contains required build and prepack scripts", () => {
        const pkg = JSON.parse(fs.readFileSync("package.json", "utf-8"));
        assert.equal(pkg.scripts?.build, "node scripts/build.mjs");
        assert.equal(pkg.scripts?.prepack, "npm run build");
    });
});
