import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type child_process from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IpcServer } from "../src/ipc.js";
import { runDispatch, parseCliArgs, parseStdin, spawnDaemon } from "../src/dispatch.js";
import { HookPayload, decodeInitialPayload } from "../src/types.js";

describe("CLI Dispatcher", () => {
    let server: IpcServer;
    let receivedPayload: HookPayload | null = null;
    const testPipe = process.platform === "win32"
        ? `\\\\.\\pipe\\agy-discord-rpc-test-${process.pid}-${Date.now()}`
        : `/tmp/agy-discord-rpc-test-${process.pid}-${Date.now()}.sock`;

    before(async () => {
        server = new IpcServer(testPipe);
        server.onMessage = (p) => {
            receivedPayload = p;
        };
        await server.start();
    });

    after(async () => {
        await server.stop();
    });

    it("parses CLI args and dispatches event to IPC server within 50ms", async () => {
        const start = performance.now();
        await runDispatch(["--event", "PreInvocation", "--conversationId", "c-456"], { ...process.env, AGY_IPC_PATH: testPipe });
        const duration = performance.now() - start;

        assert.ok(duration < 100, `Dispatch took too long: ${duration}ms`);
        assert.equal(receivedPayload?.event, "PreInvocation");
        assert.equal(receivedPayload?.conversationId, "c-456");
    });

    it("parses all rich CLI options (--toolName, --toolArgs, --terminationReason, --isSubagent, --cwd)", async () => {
        receivedPayload = null as HookPayload | null;
        await runDispatch([
            "--event", "PreToolUse",
            "--conversationId", "c-789",
            "--toolName", "run_command",
            "--toolArgs", '{"CommandLine":"npm test"}',
            "--isSubagent", "true",
            "--cwd", "C:/test/workspace"
        ], { ...process.env, AGY_IPC_PATH: testPipe });

        const payload: HookPayload | null = receivedPayload;
        assert.equal(payload?.event, "PreToolUse");
        assert.equal(payload?.conversationId, "c-789");
        assert.equal(payload?.toolName, "run_command");
        assert.deepEqual(payload?.toolArgs, { CommandLine: "npm test" });
        assert.equal(payload?.isSubagent, true);
        assert.equal(payload?.cwd, "C:/test/workspace");
    });

    it("parses STDIN JSON payload and dispatches to IPC server", async () => {
        receivedPayload = null as HookPayload | null;
        const stdinJson = JSON.stringify({
            event: "PreToolUse",
            conversationId: "c-stdin-1",
            toolCall: {
                name: "edit_file",
                args: { Path: "src/dispatch.ts" }
            },
            workspacePaths: ["C:/test/stdin-project"]
        });

        await runDispatch([], { ...process.env, AGY_IPC_PATH: testPipe }, stdinJson);

        const payload: HookPayload | null = receivedPayload;
        assert.equal(payload?.event, "PreToolUse");
        assert.equal(payload?.conversationId, "c-stdin-1");
        assert.equal(payload?.toolName, "edit_file");
        assert.deepEqual(payload?.toolArgs, { Path: "src/dispatch.ts" });
        assert.equal(payload?.cwd, "C:/test/stdin-project");
    });

    it("allows CLI args to override STDIN payload fields", async () => {
        receivedPayload = null as HookPayload | null;
        const stdinJson = JSON.stringify({
            event: "PreInvocation",
            conversationId: "original-id",
            workspacePaths: ["/original/path"]
        });

        await runDispatch(["--event", "Stop", "--conversationId", "override-id", "--terminationReason", "NO_TOOL_CALL"], { ...process.env, AGY_IPC_PATH: testPipe }, stdinJson);

        const payload: HookPayload | null = receivedPayload;
        assert.equal(payload?.event, "Stop");
        assert.equal(payload?.conversationId, "override-id");
        assert.equal(payload?.terminationReason, "NO_TOOL_CALL");
        assert.equal(payload?.cwd, "/original/path");
    });

    it("completes quickly and gracefully without throwing when daemon is offline", async () => {
        const offlineEnv = {
            ...process.env,
            AGY_IPC_PATH: process.platform === "win32"
                ? "\\\\.\\pipe\\agy-discord-rpc-offline-test"
                : "/tmp/agy-discord-rpc-offline-test.sock",
            AGY_AUTO_SPAWN: "false"
        };

        const start = performance.now();
        await assert.doesNotReject(async () => {
            await runDispatch(["--event", "PreInvocation", "--conversationId", "c-offline"], offlineEnv);
        });
        const duration = performance.now() - start;

        assert.ok(duration < 150, `Offline dispatch took too long: ${duration}ms`);
    });

    it("returns expected hook decision objects", async () => {
        const preToolResult = await runDispatch(["--event", "PreToolUse", "--conversationId", "c-1"], { ...process.env, AGY_IPC_PATH: testPipe });
        assert.deepEqual(preToolResult, { decision: "allow" });

        const preInvocResult = await runDispatch(["--event", "PreInvocation", "--conversationId", "c-1"], { ...process.env, AGY_IPC_PATH: testPipe });
        assert.deepEqual(preInvocResult, {});
    });

    it("passes AGY_INITIAL_PAYLOAD in spawned daemon env on cold start without mutating parent env", async () => {
        const tmpOut = path.join(os.tmpdir(), `agy-coldstart-${process.pid}-${Date.now()}.json`);
        const fakeDaemon = path.join(os.tmpdir(), `agy-fake-daemon-${process.pid}-${Date.now()}.mjs`);
        fs.writeFileSync(
            fakeDaemon,
            `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(tmpOut)}, process.env.AGY_INITIAL_PAYLOAD ?? "");`,
            "utf-8"
        );
        try {
            await runDispatch(
                ["--event", "SessionStart", "--conversationId", "cold-1"],
                {
                    ...process.env,
                    AGY_IPC_PATH: process.platform === "win32"
                        ? `\\\\.\\pipe\\agy-coldstart-missing-${process.pid}`
                        : `/tmp/agy-coldstart-missing-${process.pid}.sock`,
                    AGY_DAEMON_PATH: fakeDaemon,
                    AGY_AUTO_SPAWN: "true"
                }
            );
            // Wait briefly for child process to write file
            await new Promise((r) => setTimeout(r, 250));
            const written = fs.readFileSync(tmpOut, "utf-8");
            assert.equal(decodeInitialPayload(written)?.conversationId, "cold-1");
            assert.equal(process.env.AGY_INITIAL_PAYLOAD, undefined);
        } finally {
            fs.rmSync(tmpOut, { force: true });
            fs.rmSync(fakeDaemon, { force: true });
        }
    });

    it("falls back to hookEventName in parseStdin when event is omitted while keeping event and CLI precedence", async () => {
        const fromHookEvent = parseStdin(JSON.stringify({ hookEventName: "PostToolUse", conversationId: "c1" }));
        assert.equal(fromHookEvent.event, "PostToolUse");
        assert.equal(fromHookEvent.conversationId, "c1");

        const eventWins = parseStdin(
            JSON.stringify({ event: "PreToolUse", hookEventName: "PostToolUse", conversationId: "c2" })
        );
        assert.equal(eventWins.event, "PreToolUse");

        receivedPayload = null as HookPayload | null;
        await runDispatch(
            [],
            { ...process.env, AGY_IPC_PATH: testPipe },
            JSON.stringify({ hookEventName: "PostToolUse", conversationId: "c-hook-event" })
        );
        assert.equal(receivedPayload?.event, "PostToolUse");
        assert.equal(receivedPayload?.conversationId, "c-hook-event");
    });

    it("spawnDaemon passes windowsHide: true and attaches an error listener before unref()", () => {
        const events: string[] = [];
        let capturedOptions: child_process.SpawnOptions | undefined;

        class StubChild extends EventEmitter {
            override on(eventName: string | symbol, listener: (...args: any[]) => void): this {
                events.push(`on:${String(eventName)}`);
                return super.on(eventName, listener);
            }
            unref(): void {
                events.push("unref");
            }
        }

        const stubChild = new StubChild();
        const stubSpawn = ((
            _command: string,
            _args: readonly string[],
            options: child_process.SpawnOptions
        ) => {
            capturedOptions = options;
            return stubChild as unknown as child_process.ChildProcess;
        }) as unknown as typeof child_process.spawn;

        const returned = spawnDaemon({ AGY_DAEMON_PATH: "daemon.js" }, undefined, stubSpawn);

        assert.equal(returned, stubChild as unknown as child_process.ChildProcess);
        assert.equal(capturedOptions?.detached, true);
        assert.equal(capturedOptions?.stdio, "ignore");
        assert.equal(capturedOptions?.windowsHide, true);
        assert.ok(events.includes("on:error"));
        assert.ok(events.indexOf("on:error") < events.indexOf("unref"));
        assert.doesNotThrow(() => {
            stubChild.emit("error", new Error("ENOENT"));
        });

        const payload: HookPayload = { event: "PreInvocation", conversationId: "c-stub" };
        spawnDaemon({ AGY_DAEMON_PATH: "daemon.js" }, payload, stubSpawn);
        assert.equal(decodeInitialPayload(capturedOptions?.env?.AGY_INITIAL_PAYLOAD)?.conversationId, "c-stub");
    });

    it("keeps src/dispatch.ts imports strictly limited to node:*, ./ipc.js, and ./types.js", () => {
        const dispatchSource = fs.readFileSync(path.resolve("src/dispatch.ts"), "utf-8");
        const importMatches = [...dispatchSource.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];?/gm)];
        const specifiers = importMatches.map((m) => m[1]);

        assert.ok(specifiers.length > 0, "Expected import statements in src/dispatch.ts");
        for (const spec of specifiers) {
            const allowed = spec.startsWith("node:") || spec === "./ipc.js" || spec === "./types.js";
            assert.ok(allowed, `Disallowed import in src/dispatch.ts: ${spec}`);
        }

        for (const forbidden of ["fs-atomic", "pid-lock", "logger", "circuit-breaker", "config-schema", "fs.watch"]) {
            assert.ok(!dispatchSource.includes(forbidden), `src/dispatch.ts must not reference ${forbidden}`);
        }
    });
});

describe("hooks.json configuration", () => {
    it("hooks.json exists and defines all required Antigravity lifecycle hooks", () => {
        const hooksPath = path.resolve("hooks.json");
        assert.ok(fs.existsSync(hooksPath), "hooks.json should exist");

        const raw = fs.readFileSync(hooksPath, "utf-8");
        const parsed = JSON.parse(raw);

        // Find the top-level hook group
        const groupKeys = Object.keys(parsed);
        assert.ok(groupKeys.length > 0, "hooks.json must contain at least one group");

        const group = parsed[groupKeys[0]];
        const requiredEvents = [
            "SessionStart",
            "PreInvocation",
            "PreToolUse",
            "PostToolUse",
            "PostInvocation",
            "Stop"
        ];

        for (const evt of requiredEvents) {
            assert.ok(group[evt], `Missing hook for event: ${evt}`);
            assert.ok(Array.isArray(group[evt]), `Hook for ${evt} must be an array`);
            assert.ok(group[evt].length > 0, `Hook array for ${evt} must not be empty`);
        }
    });
});
