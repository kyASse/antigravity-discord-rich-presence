import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IpcServer, sendIpcMessage, sendIpcRequest, getIpcAddress, probeSocketActive } from "../src/ipc";
import {
    DaemonAlreadyRunningError,
    PluginDisabledError,
    RpcDaemon,
    resolvePackageVersion,
    resolveSidecarWebPort
} from "../src/daemon";
import { NativeDiscordIpcClient } from "../src/discord-ipc";
import { clearHostConfigCache } from "../src/host-config";
import { DaemonLogger } from "../src/logger";
import { isPidAlive } from "../src/pid-lock";
import {
    HookPayload,
    PresenceStatus,
    encodeInitialPayload,
    DEFAULT_CONFIG,
    type DaemonStatusSnapshot
} from "../src/types";

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await predicate())) {
        if (Date.now() >= deadline) {
            throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

async function terminateChildAndWait(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
            resolve();
        }, 1500);
        timer.unref();
        child.once("exit", () => {
            clearTimeout(timer);
            resolve();
        });
        try {
            child.kill();
        } catch {
            clearTimeout(timer);
            resolve();
        }
    });
}

describe("Local IPC Channel", () => {
    let server: IpcServer;
    const testPipe = process.platform === "win32"
        ? `\\\\.\\pipe\\agy-discord-rpc-test-${process.pid}-${Date.now()}`
        : `/tmp/agy-discord-rpc-test-${process.pid}-${Date.now()}.sock`;

    before(async () => {
        server = new IpcServer(testPipe);
        await server.start();
    });

    after(async () => {
        await server.stop();
    });

    it("detects whether an existing IPC endpoint has a live listener", async () => {
        const activePipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-probe-active-${process.pid}`
            : `/tmp/agy-probe-active-${process.pid}.sock`;
        const srv = new IpcServer(activePipe);
        await srv.start();
        try {
            assert.equal(await probeSocketActive(activePipe, 100), true);
        } finally {
            await srv.stop();
        }
        assert.equal(await probeSocketActive(activePipe, 100), false);
    });

    it("rejects with EADDRINUSE on Unix when socket is active and unlinks when inactive", { skip: process.platform === "win32" ? "Unix domain sockets only" : false }, async () => {
        const socketPath = `/tmp/agy-probe-eaddrinuse-${process.pid}.sock`;
        const srv1 = new IpcServer(socketPath);
        await srv1.start();
        try {
            const srv2 = new IpcServer(socketPath);
            await assert.rejects(srv2.start(), (err: any) => {
                return err?.code === "EADDRINUSE" && err?.message?.includes("already in use");
            });
        } finally {
            await srv1.stop();
        }

        // Stale socket simulation: write a dummy file at socketPath
        fs.writeFileSync(socketPath, "stale");
        assert.equal(fs.existsSync(socketPath), true);

        const srv3 = new IpcServer(socketPath);
        await srv3.start(); // Should probe, see inactive, unlink, and start
        assert.equal(srv3.isListening, true);
        await srv3.stop();
        assert.equal(fs.existsSync(socketPath), false);
    });

    it("successfully sends and receives hook payloads across local IPC socket", async () => {
        let received: HookPayload | null = null;
        server.onMessage = (payload) => {
            received = payload;
        };

        const testPayload: HookPayload = {
            event: "PreInvocation",
            conversationId: "test-conv-123"
        };

        const success = await sendIpcMessage(testPayload, 1000, testPipe);
        assert.equal(success, true);
        assert.deepEqual(received, testPayload);
    });

    it("returns platform-specific IPC address", () => {
        const address = getIpcAddress();
        assert.ok(typeof address === "string");
        if (process.platform === "win32") {
            assert.ok(address.startsWith("\\\\.\\pipe\\"));
        } else {
            assert.ok(address.endsWith(".sock"));
        }
    });

    it("returns false gracefully when sending to an unlistening endpoint", async () => {
        const fakeAddress = process.platform === "win32"
            ? "\\\\.\\pipe\\non-existent-agy-test-pipe"
            : "/tmp/non-existent-agy-test.sock";

        const success = await sendIpcMessage(
            { event: "Stop", conversationId: "none" },
            200,
            fakeAddress
        );
        assert.equal(success, false);
    });

    it("dispatches status query to onQuery and returns envelope via sendIpcRequest", async () => {
        const receivedQueries: unknown[] = [];
        server.onQuery = async (query) => {
            receivedQueries.push(query);
            return { status: PresenceStatus.THINKING, pid: 123 };
        };
        try {
            const response = await sendIpcRequest<{ status: PresenceStatus; pid: number }>(
                { __query: "status" },
                1000,
                testPipe
            );
            assert.deepEqual(receivedQueries, [{ __query: "status" }]);
            assert.deepEqual(response, {
                ok: true,
                data: { status: PresenceStatus.THINKING, pid: 123 }
            });
        } finally {
            server.onQuery = undefined;
        }
    });

    it("returns unsupported_query for unknown __query or missing onQuery", async () => {
        server.onQuery = undefined;
        const missingHandler = await sendIpcRequest({ __query: "status" }, 1000, testPipe);
        assert.deepEqual(missingHandler, { ok: false, error: "unsupported_query" });

        let queryCalled = false;
        server.onQuery = async () => {
            queryCalled = true;
            return { status: PresenceStatus.IDLE };
        };
        try {
            const unknownQuery = await sendIpcRequest({ __query: "bogus" }, 1000, testPipe);
            assert.deepEqual(unknownQuery, { ok: false, error: "unsupported_query" });
            assert.equal(queryCalled, false);
        } finally {
            server.onQuery = undefined;
        }
    });

    it("keeps routing regular hook payloads to onMessage and returning { ok: true }", async () => {
        let receivedHook: HookPayload | null = null;
        let queryCalled = false;
        server.onMessage = (payload) => {
            receivedHook = payload;
        };
        server.onQuery = async () => {
            queryCalled = true;
            return { status: PresenceStatus.IDLE };
        };
        try {
            const response = await sendIpcRequest({ event: "PreInvocation" }, 1000, testPipe);
            assert.deepEqual(response, { ok: true });
            assert.deepEqual(receivedHook, { event: "PreInvocation" });
            assert.equal(queryCalled, false);
        } finally {
            server.onMessage = undefined;
            server.onQuery = undefined;
        }
    });

    it("returns null from sendIpcRequest when unreachable, timed out, EOF, or invalid JSON", async () => {
        const fakeAddress = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-nonexistent-req-${process.pid}-${Date.now()}`
            : `/tmp/agy-nonexistent-req-${process.pid}-${Date.now()}.sock`;
        assert.equal(await sendIpcRequest({ __query: "status" }, 150, fakeAddress), null);

        const rawCases: Array<{
            name: string;
            handler: (socket: net.Socket) => void;
            timeoutMs: number;
        }> = [
            {
                name: "timeout",
                timeoutMs: 80,
                handler: () => {
                    // Intentionally leave socket open without replying
                }
            },
            {
                name: "invalid_json",
                timeoutMs: 500,
                handler: (socket) => {
                    socket.once("data", () => {
                        socket.write("not-json\n");
                    });
                }
            },
            {
                name: "eof_without_newline",
                timeoutMs: 500,
                handler: (socket) => {
                    socket.once("data", () => {
                        socket.end(JSON.stringify({ ok: true }));
                    });
                }
            }
        ];

        for (const testCase of rawCases) {
            const pipePath = process.platform === "win32"
                ? `\\\\.\\pipe\\agy-raw-req-${testCase.name}-${process.pid}-${Date.now()}`
                : `/tmp/agy-raw-req-${testCase.name}-${process.pid}-${Date.now()}.sock`;
            const sockets = new Set<net.Socket>();
            const rawServer = net.createServer((socket) => {
                sockets.add(socket);
                socket.on("close", () => sockets.delete(socket));
                socket.on("error", () => sockets.delete(socket));
                testCase.handler(socket);
            });
            await new Promise<void>((resolve, reject) => {
                rawServer.once("error", reject);
                rawServer.listen(pipePath, () => resolve());
            });
            try {
                const res = await sendIpcRequest({ __query: "status" }, testCase.timeoutMs, pipePath);
                assert.equal(res, null, `Expected null for case: ${testCase.name}`);
            } finally {
                for (const sock of sockets) {
                    sock.destroy();
                }
                await new Promise<void>((resolve) => rawServer.close(() => resolve()));
                if (process.platform !== "win32" && fs.existsSync(pipePath)) {
                    fs.unlinkSync(pipePath);
                }
            }
        }
    });

    it("dispatches __command yield_to_sidecar to onCommand and returns boolean ok envelope", async () => {
        const receivedCommands: unknown[] = [];
        let shouldAccept = true;
        server.onCommand = async (cmd) => {
            receivedCommands.push(cmd);
            return shouldAccept;
        };
        try {
            const accepted = await sendIpcRequest(
                { __command: "yield_to_sidecar" },
                1000,
                testPipe
            );
            assert.deepEqual(accepted, { ok: true });

            shouldAccept = false;
            const rejected = await sendIpcRequest(
                { __command: "yield_to_sidecar" },
                1000,
                testPipe
            );
            assert.deepEqual(rejected, { ok: false });
            assert.deepEqual(receivedCommands, [
                { __command: "yield_to_sidecar" },
                { __command: "yield_to_sidecar" }
            ]);
        } finally {
            server.onCommand = undefined;
        }
    });

    it("returns unsupported_command for unknown __command or missing onCommand without routing to onMessage", async () => {
        let messageCalled = false;
        let commandCalled = false;
        server.onMessage = () => {
            messageCalled = true;
        };
        server.onCommand = undefined;

        try {
            const missingHandler = await sendIpcRequest(
                { __command: "yield_to_sidecar" },
                1000,
                testPipe
            );
            assert.deepEqual(missingHandler, { ok: false, error: "unsupported_command" });
            assert.equal(messageCalled, false);

            server.onCommand = () => {
                commandCalled = true;
                return true;
            };
            const unknownCommand = await sendIpcRequest(
                { __command: "bogus" },
                1000,
                testPipe
            );
            assert.deepEqual(unknownCommand, { ok: false, error: "unsupported_command" });
            assert.equal(commandCalled, false);
            assert.equal(messageCalled, false);
        } finally {
            server.onMessage = undefined;
            server.onCommand = undefined;
        }
    });

    it("keeps routing __query status and hook payloads when onCommand is registered", async () => {
        let receivedHook: HookPayload | null = null;
        let commandCalled = false;
        server.onMessage = (payload) => {
            receivedHook = payload;
        };
        server.onQuery = async () => ({ status: PresenceStatus.IDLE, pid: 7 });
        server.onCommand = () => {
            commandCalled = true;
            return true;
        };
        try {
            const queryRes = await sendIpcRequest({ __query: "status" }, 1000, testPipe);
            assert.deepEqual(queryRes, { ok: true, data: { status: PresenceStatus.IDLE, pid: 7 } });

            const hookRes = await sendIpcRequest({ event: "PreInvocation" }, 1000, testPipe);
            assert.deepEqual(hookRes, { ok: true });
            assert.deepEqual(receivedHook, { event: "PreInvocation" });
            assert.equal(commandCalled, false);
        } finally {
            server.onMessage = undefined;
            server.onQuery = undefined;
            server.onCommand = undefined;
        }
    });
});

describe("RPC Daemon Core", () => {
    it("coordinates IPC messages into state machine transitions", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-test-pipe-1-${process.pid}`
            : `/tmp/agy-daemon-test-1-${process.pid}.sock`;

        // Mock RPC client
        const setActivityCalls: any[] = [];
        const mockRpcClient = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => {
                    setActivityCalls.push(act);
                    return act;
                },
                clearActivity: async () => {}
            }
        };

        const daemon = new RpcDaemon(undefined, {
            ipcPath: testPipe,
            throttleMs: 0,
            rpcClient: mockRpcClient as any
        });

        await daemon.start();

        const success = await sendIpcMessage(
            { event: "PreInvocation", conversationId: "daemon-test-c1" },
            1000,
            testPipe
        );

        assert.equal(success, true);
        assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.THINKING);
        assert.ok(setActivityCalls.length >= 1);
        assert.match(setActivityCalls[setActivityCalls.length - 1].details, /Agent is thinking/);

        await daemon.stop();
    });

    it("processes AGY_INITIAL_PAYLOAD on start and ignores malformed payloads", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-coldstart-${process.pid}`
            : `/tmp/agy-daemon-coldstart-${process.pid}.sock`;
        const calls: any[] = [];
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: { setActivity: async (a: any) => calls.push(a), clearActivity: async () => {} }
        };
        process.env.AGY_INITIAL_PAYLOAD = encodeInitialPayload({ event: "SessionStart", conversationId: "cold-start" });
        const daemon = new RpcDaemon(undefined, { ipcPath: testPipe, throttleMs: 0, rpcClient: mockRpc as any });
        await daemon.start();
        assert.equal(process.env.AGY_INITIAL_PAYLOAD, undefined);
        assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.THINKING);
        assert.ok(calls.length >= 1);
        await daemon.stop();

        process.env.AGY_INITIAL_PAYLOAD = "corrupt!!!";
        const daemon2 = new RpcDaemon(undefined, { ipcPath: testPipe, throttleMs: 0, rpcClient: mockRpc as any });
        await assert.doesNotReject(() => daemon2.start());
        assert.equal(process.env.AGY_INITIAL_PAYLOAD, undefined);
        await daemon2.stop();
    });

    it("throttles rapid presence updates using configured throttleMs", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-test-pipe-2-${process.pid}`
            : `/tmp/agy-daemon-test-2-${process.pid}.sock`;

        let updateCount = 0;
        const mockRpcClient = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async () => {
                    updateCount++;
                },
                clearActivity: async () => {
                    updateCount++;
                }
            }
        };

        const daemon = new RpcDaemon(undefined, {
            ipcPath: testPipe,
            throttleMs: 100, // 100ms throttle for fast testing
            rpcClient: mockRpcClient as any
        });

        await daemon.start();

        // Fire 3 quick events
        await daemon.handlePayload({ event: "PreInvocation", conversationId: "c1" });
        await daemon.handlePayload({ event: "PreToolUse", conversationId: "c1", toolName: "read_file" });
        await daemon.handlePayload({ event: "Stop", conversationId: "c1", terminationReason: "NO_TOOL_CALL" });

        // First one went through immediately, rest are throttled
        assert.equal(updateCount, 1);

        // Wait for throttler to flush
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(updateCount, 2);

        await daemon.stop();
    });

    it("handles Discord connection failures gracefully without throwing", async () => {
        const failingRpcClient = {
            login: async () => {
                throw new Error("Could not connect to Discord client");
            },
            destroy: async () => {},
            user: undefined
        };

        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-test-pipe-3-${process.pid}`
            : `/tmp/agy-daemon-test-3-${process.pid}.sock`;

        const daemon = new RpcDaemon(undefined, {
            ipcPath: testPipe,
            throttleMs: 0,
            rpcClient: failingRpcClient as any
        });

        // start() should not throw even if login fails
        await daemon.start();
        assert.equal(daemon.isConnected, false);

        // handlePayload should not throw when client is disconnected
        await daemon.handlePayload({ event: "PreInvocation", conversationId: "c1" });

        await daemon.stop();
    });

    it("triggers idle timeout transition when inactive in WAITING_REVIEW", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-test-pipe-4-${process.pid}`
            : `/tmp/agy-daemon-test-4-${process.pid}.sock`;

        let lastActivity: any = null;
        const mockRpcClient = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => {
                    lastActivity = act;
                },
                clearActivity: async () => {}
            }
        };

        const daemon = new RpcDaemon(
            {
                clientId: DEFAULT_CONFIG.clientId,
                privacyMode: false,
                privacyProfile: "balanced",
                idleTimeoutSeconds: 0.05, // 50ms idle timeout for testing
                showRepoButton: true
            },
            {
                ipcPath: testPipe,
                throttleMs: 0,
                rpcClient: mockRpcClient as any
            }
        );

        await daemon.start();

        // Agent completes turn and enters WAITING_REVIEW
        await daemon.handlePayload({ event: "PreInvocation", conversationId: "c1" });
        await daemon.handlePayload({
            event: "Stop",
            conversationId: "c1",
            terminationReason: "NO_TOOL_CALL"
        });

        assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.WAITING_REVIEW);

        // Wait for idle timer to fire
        await new Promise((resolve) => setTimeout(resolve, 100));

        assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.IDLE);
        assert.match(lastActivity?.details, /Idling in workspace/);

        await daemon.stop();
    });

    it("deduplicates identical consecutive presence payloads while connected", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-dedup-${process.pid}`
            : `/tmp/agy-daemon-dedup-${process.pid}.sock`;
        const setCalls: any[] = [];
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: { setActivity: async (a: any) => setCalls.push(a), clearActivity: async () => {} }
        };
        const daemon = new RpcDaemon(undefined, { ipcPath: testPipe, throttleMs: 50, rpcClient: mockRpc as any });
        await daemon.start();
        await daemon.handlePayload({ event: "PreInvocation", conversationId: "c1" });
        await daemon.handlePayload({ event: "PreToolUse", conversationId: "c1", toolName: "read_file" });
        await daemon.handlePayload({ event: "PostToolUse", conversationId: "c1" });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(setCalls.length, 1);

        await daemon.handlePayload({ event: "Stop", conversationId: "c1", terminationReason: "NO_TOOL_CALL" });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(setCalls.length, 2);
        await daemon.stop();
    });

    it("reconnects with backoff when Discord is unavailable or disconnects and re-syncs identical presence", async () => {
        const { EventEmitter } = await import("node:events");
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-reconnect-${process.pid}`
            : `/tmp/agy-daemon-reconnect-${process.pid}.sock`;
        let attempts = 0;
        const setCalls: any[] = [];
        const mockRpc: any = new EventEmitter();
        mockRpc.login = async () => {
            attempts++;
            if (attempts <= 2) throw new Error("Discord closed");
        };
        mockRpc.destroy = async () => {};
        mockRpc.user = { setActivity: async (a: any) => setCalls.push(a), clearActivity: async () => {} };

        const daemon = new RpcDaemon(undefined, {
            ipcPath: testPipe,
            throttleMs: 0,
            reconnectBaseMs: 25,
            reconnectMaxMs: 50,
            rpcClient: mockRpc
        });
        await daemon.start(); // attempt 1 fails
        await daemon.handlePayload({ event: "PreInvocation", conversationId: "c1" }); // attempt 2 fails
        assert.equal(daemon.isConnected, false);
        assert.equal(setCalls.length, 0);

        // Background reconnect timer (attempt 3) succeeds with no new hook and re-syncs
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(daemon.isConnected, true);
        assert.equal(setCalls.length, 1);
        assert.match(setCalls[0].details ?? "", /Agent is thinking/);

        // Simulate disconnect while holding identical state, verify re-sync bypasses dedup cache
        mockRpc.emit("disconnected");
        assert.equal(daemon.isConnected, false);
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(daemon.isConnected, true);
        assert.equal(setCalls.length, 2);
        await daemon.stop();
    });

    it("applies 2-tier inactivity watchdog without interrupting WAITING_REVIEW before idle timeout", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-watchdog-${process.pid}`
            : `/tmp/agy-daemon-watchdog-${process.pid}.sock`;
        let exitCount = 0;
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        };
        const daemon = new RpcDaemon(
            { ...DEFAULT_CONFIG, idleTimeoutSeconds: 0.08 },
            {
                ipcPath: testPipe,
                throttleMs: 0,
                watchdogMs: 40,
                activeWatchdogMs: 500,
                onWatchdogExit: () => { exitCount++; },
                rpcClient: mockRpc as any
            }
        );
        await daemon.start();
        await daemon.handlePayload({ event: "PreInvocation", conversationId: "c1" });
        await daemon.handlePayload({ event: "Stop", conversationId: "c1", terminationReason: "NO_TOOL_CALL" });

        await new Promise((r) => setTimeout(r, 50));
        assert.equal(exitCount, 0);
        assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.WAITING_REVIEW);

        await waitForCondition(() => exitCount === 1, 1000);
        assert.equal(exitCount, 1);
        assert.equal(daemon.ipcServer.isListening, false);
    });

    it("decouples zombie client listeners during reconnection so old client events do not affect daemon", async () => {
        const { EventEmitter } = await import("node:events");
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-zombie-${process.pid}`
            : `/tmp/agy-daemon-zombie-${process.pid}.sock`;

        const clients: any[] = [];
        const clientFactory = () => {
            const client: any = new EventEmitter();
            client.transport = new EventEmitter();
            const clientIndex = clients.length;
            client.login = async () => {
                if (clientIndex === 0) {
                    throw new Error("First client failed");
                }
            };
            client.destroy = async () => {};
            client.user = {
                setActivity: async () => {},
                clearActivity: async () => {}
            };
            clients.push(client);
            return client;
        };

        const daemon = new RpcDaemon(undefined, {
            ipcPath: testPipe,
            throttleMs: 0,
            reconnectBaseMs: 25,
            reconnectMaxMs: 50,
            clientFactory: clientFactory as any
        });

        try {
            await daemon.start(); // client 0 fails to login, schedules reconnect
            assert.equal(daemon.isConnected, false);
            assert.equal(clients.length, 1);

            // Wait for reconnect to trigger and succeed with client 1
            await new Promise((r) => setTimeout(r, 80));
            assert.equal(daemon.isConnected, true);
            assert.equal(clients.length, 2);

            // Now emit disconnected or error on discarded client 0
            clients[0].emit("disconnected");
            clients[0].emit("error", new Error("zombie error"));
            clients[0].transport.emit("error", new Error("transport error"));

            // daemon.isConnected should still be true!
            assert.equal(daemon.isConnected, true);
        } finally {
            await daemon.stop();
        }
    });

    it("preserves newer IPC state arriving mid-login over cold-start AGY_INITIAL_PAYLOAD", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-coldstart-inversion-${process.pid}`
            : `/tmp/agy-daemon-coldstart-inversion-${process.pid}.sock`;

        const setCalls: any[] = [];
        const mockRpc = {
            login: async () => {
                // Simulate login taking ~30ms while an IPC message arrives
                await new Promise((r) => setTimeout(r, 30));
            },
            destroy: async () => {},
            user: {
                setActivity: async (a: any) => {
                    setCalls.push(a);
                    return a;
                },
                clearActivity: async () => {}
            }
        };

        process.env.AGY_INITIAL_PAYLOAD = encodeInitialPayload({
            event: "SessionStart",
            conversationId: "cold-inversion"
        });

        const daemon = new RpcDaemon(undefined, {
            ipcPath: testPipe,
            throttleMs: 0,
            rpcClient: mockRpc as any
        });

        try {
            // Start daemon in background
            const startPromise = daemon.start();

            // Wait until IPC server is listening and login is in flight
            while (!daemon.ipcServer.isListening) {
                await new Promise((r) => setTimeout(r, 5));
            }

            const sent = await sendIpcMessage(
                {
                    event: "PreToolUse",
                    conversationId: "cold-inversion",
                    toolName: "read_file",
                    toolArgs: { Path: "src/daemon.ts" }
                },
                500,
                testPipe
            );
            assert.equal(sent, true);

            await startPromise;

            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.EXECUTING_TOOL);
            assert.ok(setCalls.length >= 1);
            const lastCall = setCalls[setCalls.length - 1];
            assert.match(lastCall.details ?? "", /Reading daemon\.ts/);
        } finally {
            await daemon.stop();
        }
    });

    it("forwards partyId/partySize/partyMax to Discord RPC and triggers updates on party size changes", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-party-${process.pid}`
            : `/tmp/agy-daemon-party-${process.pid}.sock`;

        const setCalls: any[] = [];
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => {
                    setCalls.push(act);
                    return act;
                },
                clearActivity: async () => {}
            }
        };

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            throttleMs: 0,
            rpcClient: mockRpc as any
        });

        try {
            await daemon.start();
            await daemon.handlePayload({ event: "PreInvocation", conversationId: "root-p" });
            await daemon.handlePayload({ event: "PreInvocation", conversationId: "sub-p1", isSubagent: true });
            await daemon.handlePayload({ event: "PreInvocation", conversationId: "sub-p2", isSubagent: true });
            await daemon.handlePayload({ event: "Stop", conversationId: "sub-p2", isSubagent: true, terminationReason: "NO_TOOL_CALL" });
            await daemon.handlePayload({ event: "Stop", conversationId: "sub-p1", isSubagent: true, terminationReason: "NO_TOOL_CALL" });

            assert.equal(setCalls.length, 5);
            assert.equal(setCalls[0].partyId, undefined);
            assert.equal(setCalls[1].partyId, "root-p");
            assert.equal(setCalls[1].partySize, 2);
            assert.equal(setCalls[1].partyMax, 2);
            assert.equal(setCalls[2].partySize, 3);
            assert.equal(setCalls[2].partyMax, 3);
            assert.equal(setCalls[3].partySize, 2);
            assert.equal(setCalls[3].partyMax, 3);
            assert.equal(setCalls[4].partyId, undefined);
        } finally {
            await daemon.stop();
        }
    });

    it("automatically prunes orphaned subagents via reaper timer and transitions to WAITING_REVIEW / IDLE", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-reaper-${process.pid}`
            : `/tmp/agy-daemon-reaper-${process.pid}.sock`;

        const setCalls: any[] = [];
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => {
                    setCalls.push(act);
                    return act;
                },
                clearActivity: async () => {}
            }
        };

        const daemon = new RpcDaemon(
            { ...DEFAULT_CONFIG, idleTimeoutSeconds: 0.15 },
            {
                ipcPath: testPipe,
                throttleMs: 0,
                subagentTtlMs: 40,
                rpcClient: mockRpc as any
            }
        );

        try {
            await daemon.start();
            await daemon.handlePayload({ event: "PreInvocation", conversationId: "root-r" });
            await daemon.handlePayload({ event: "PreToolUse", conversationId: "sub-r", isSubagent: true, toolName: "search_web" });
            await daemon.handlePayload({ event: "Stop", conversationId: "root-r", terminationReason: "NO_TOOL_CALL" });

            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.EXECUTING_TOOL);

            // Wait for subagent TTL reaper (40ms) without sending any new IPC events
            await new Promise((r) => setTimeout(r, 70));
            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.WAITING_REVIEW);
            assert.ok(setCalls.some((c) => c.details === "Waiting for user review"));

            // Wait for idleTimer (150ms) armed after reaper recovery
            await new Promise((r) => setTimeout(r, 170));
            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.IDLE);
            assert.ok(setCalls.some((c) => c.details === "Idling in workspace"));
        } finally {
            await daemon.stop();
        }
    });

    it("forwards env/globalConfig to stateMachine and applies workspace idleTimeoutSeconds and stealth overrides", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-wscfg-${process.pid}`
            : `/tmp/agy-daemon-wscfg-${process.pid}.sock`;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-wscfg-"));
        fs.mkdirSync(path.join(tmpDir, ".agents"), { recursive: true });
        fs.writeFileSync(
            path.join(tmpDir, ".agents", "discord-rpc.json"),
            JSON.stringify({ privacyProfile: "stealth", idleTimeoutSeconds: 0.06 }),
            "utf-8"
        );

        const setCalls: any[] = [];
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => {
                    setCalls.push(act);
                    return act;
                },
                clearActivity: async () => {}
            }
        };

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            throttleMs: 0,
            globalConfig: { privacyProfile: "showcase" },
            env: {},
            rpcClient: mockRpc as any
        });

        try {
            await daemon.start();
            await daemon.handlePayload({
                event: "PreToolUse",
                conversationId: "conv-ws",
                cwd: tmpDir,
                toolName: "read_file",
                toolArgs: { Path: "secret.ts" }
            });
            assert.equal(setCalls[setCalls.length - 1]?.details, "Working in Antigravity");
            assert.equal(setCalls[setCalls.length - 1]?.state, undefined);

            await daemon.handlePayload({
                event: "Stop",
                conversationId: "conv-ws",
                cwd: tmpDir,
                terminationReason: "NO_TOOL_CALL"
            });
            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.WAITING_REVIEW);

            // Workspace idleTimeoutSeconds (60ms) fires even though DEFAULT_CONFIG is 300s
            await new Promise((r) => setTimeout(r, 110));
            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.IDLE);
        } finally {
            await daemon.stop();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("sends a Discord webhook payload once when a long turn completes via RpcDaemon", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-webhook-${process.pid}`
            : `/tmp/agy-daemon-webhook-${process.pid}.sock`;

        const setCalls: any[] = [];
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => {
                    setCalls.push(act);
                    return act;
                },
                clearActivity: async () => {}
            }
        };

        const webhookCalls: Array<{ url: string; init?: RequestInit }> = [];
        const webhookFetch: typeof fetch = async (input, init) => {
            webhookCalls.push({ url: String(input), init });
            return new Response(null, { status: 204 });
        };

        const webhookUrl = "https://discord.com/api/webhooks/123456789/test-webhook-token";
        const daemon = new RpcDaemon(
            {
                ...DEFAULT_CONFIG,
                webhookUrl,
                notifyMinSeconds: 1
            },
            {
                ipcPath: testPipe,
                throttleMs: 0,
                env: {},
                rpcClient: mockRpc as any,
                webhookFetch
            }
        );

        try {
            await daemon.start();
            await daemon.handlePayload({
                event: "PreToolUse",
                conversationId: "conv-webhook-1",
                toolName: "read_file",
                toolArgs: { Path: "src/daemon.ts" }
            });

            await new Promise((r) => setTimeout(r, 1050));

            await daemon.handlePayload({
                event: "Stop",
                conversationId: "conv-webhook-1",
                terminationReason: "NO_TOOL_CALL"
            });

            await new Promise((r) => setTimeout(r, 20));

            assert.equal(webhookCalls.length, 1);
            assert.equal(webhookCalls[0].url, webhookUrl);
            assert.equal(webhookCalls[0].init?.method, "POST");
            const body = JSON.parse(String(webhookCalls[0].init?.body));
            assert.equal(Array.isArray(body.embeds), true);
            assert.equal(body.embeds.length, 1);
            assert.equal(body.embeds[0].title, "Task Ready for Review");
            assert.equal(body.embeds[0].footer?.text, "Antigravity Discord RPC");
            assert.ok(body.embeds[0].fields.some((f: any) => f.name === "Duration" && f.value === "1s"));
            assert.ok(body.embeds[0].fields.some((f: any) => f.name === "Steps" && f.value === "1 tool call"));
            assert.equal(setCalls[setCalls.length - 1]?.details, "Waiting for user review");
        } finally {
            await daemon.stop();
        }
    });

    it("does not block handlePayload or Discord RPC when webhookFetch hangs until timeout abort", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-webhook-hang-${process.pid}`
            : `/tmp/agy-daemon-webhook-hang-${process.pid}.sock`;

        const setCalls: any[] = [];
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => {
                    setCalls.push(act);
                    return act;
                },
                clearActivity: async () => {}
            }
        };

        let fetchStarted = false;
        let fetchMethod: string | undefined;
        let aborted = false;
        let resolveAbort!: () => void;
        const abortPromise = new Promise<void>((resolve) => {
            resolveAbort = resolve;
        });

        const hangingWebhookFetch: typeof fetch = (_input, init) => {
            fetchStarted = true;
            fetchMethod = init?.method;
            return new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal;
                if (signal?.aborted) {
                    aborted = true;
                    resolveAbort();
                    reject(new Error("Aborted"));
                    return;
                }
                signal?.addEventListener(
                    "abort",
                    () => {
                        aborted = true;
                        resolveAbort();
                        reject(new Error("Aborted"));
                    },
                    { once: true }
                );
            });
        };

        const daemon = new RpcDaemon(
            {
                ...DEFAULT_CONFIG,
                webhookUrl: "https://discord.com/api/webhooks/123456789/hanging-token",
                notifyMinSeconds: 1
            },
            {
                ipcPath: testPipe,
                throttleMs: 0,
                env: {},
                rpcClient: mockRpc as any,
                webhookFetch: hangingWebhookFetch,
                webhookTimeoutMs: 200
            }
        );

        try {
            await daemon.start();
            await daemon.handlePayload({
                event: "PreToolUse",
                conversationId: "conv-webhook-hang",
                toolName: "read_file",
                toolArgs: { Path: "src/daemon.ts" }
            });

            await new Promise((r) => setTimeout(r, 1050));

            const stopStart = Date.now();
            await daemon.handlePayload({
                event: "Stop",
                conversationId: "conv-webhook-hang",
                terminationReason: "NO_TOOL_CALL"
            });
            const stopElapsedMs = Date.now() - stopStart;

            assert.ok(stopElapsedMs < 80, `Expected handlePayload to resolve in < 80ms, took ${stopElapsedMs}ms`);
            assert.equal(setCalls[setCalls.length - 1]?.details, "Waiting for user review");
            assert.equal(fetchStarted, true);
            assert.equal(fetchMethod, "POST");
            assert.equal(aborted, false);

            await Promise.race([
                abortPromise,
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Webhook did not abort within 500ms")), 500))
            ]);
            assert.equal(aborted, true);
        } finally {
            await daemon.stop();
        }
    });

    it("yields on concurrent cold-start race with DaemonAlreadyRunningError, preserves running daemon, and forwards AGY_INITIAL_PAYLOAD", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-race-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-race-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFile = path.join(tmpRoot, "daemon.pid");
        const logFile1 = path.join(tmpRoot, "daemon1.log");
        const logFile2 = path.join(tmpRoot, "daemon2.log");
        const statusFile = path.join(tmpRoot, "daemon1-status.json");
        const runnerScript = path.join(tmpRoot, "daemon1-runner.ts");

        fs.writeFileSync(
            runnerScript,
            `
import fs from "node:fs";
import { RpcDaemon } from ${JSON.stringify(path.resolve("src/daemon.ts"))};
import { DEFAULT_CONFIG } from ${JSON.stringify(path.resolve("src/types.ts"))};

async function main() {
    const setCalls: any[] = [];
    let clearCount = 0;
    let daemon: RpcDaemon;
    const syncStatus = () => {
        fs.writeFileSync(process.env.TEST_STATUS_FILE!, JSON.stringify({
            details: daemon.stateMachine.getCurrentActivity()?.details ?? null,
            status: daemon.stateMachine.getCurrentStatus(),
            setCalls,
            clearCount
        }), "utf8");
    };
    const mockRpc = {
        login: async () => {},
        destroy: async () => {},
        user: {
            setActivity: async (act: any) => {
                setCalls.push(act);
                syncStatus();
                return act;
            },
            clearActivity: async () => {
                clearCount += 1;
                syncStatus();
            }
        }
    };
    daemon = new RpcDaemon(DEFAULT_CONFIG, {
        ipcPath: process.env.TEST_IPC_PATH!,
        pidFile: process.env.TEST_PID_FILE!,
        logFile: process.env.TEST_LOG_FILE!,
        throttleMs: 0,
        env: {},
        rpcClient: mockRpc as any
    });
    await daemon.start();
    syncStatus();
    process.stdout.write("READY\\n");
    process.on("SIGTERM", async () => {
        await daemon.stop();
        process.exit(0);
    });
    setInterval(() => {}, 1000);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
`,
            "utf8"
        );

        const child = spawn(process.execPath, ["--import", "tsx", runnerScript], {
            stdio: ["ignore", "pipe", "pipe"],
            env: {
                ...process.env,
                TEST_IPC_PATH: testPipe,
                TEST_PID_FILE: pidFile,
                TEST_LOG_FILE: logFile1,
                TEST_STATUS_FILE: statusFile
            }
        });

        let ready = false;
        let childStderr = "";
        child.stdout?.on("data", (chunk: Buffer | string) => {
            if (chunk.toString().includes("READY")) {
                ready = true;
            }
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
            childStderr += chunk.toString();
        });

        const prevInitialPayload = process.env.AGY_INITIAL_PAYLOAD;
        try {
            await waitForCondition(() => ready || child.exitCode !== null, 15_000);
            assert.equal(ready, true, `daemon1 runner failed to become ready. stderr: ${childStderr}`);
            assert.ok(child.pid && child.pid > 0);

            const pidData = JSON.parse(fs.readFileSync(pidFile, "utf8")) as { pid: number; token: string };
            assert.equal(pidData.pid, child.pid);

            let daemon2ClearCount = 0;
            let daemon2LoginCount = 0;
            const mockRpc2 = {
                login: async () => { daemon2LoginCount += 1; },
                destroy: async () => {},
                user: {
                    setActivity: async () => {},
                    clearActivity: async () => { daemon2ClearCount += 1; }
                }
            };

            process.env.AGY_INITIAL_PAYLOAD = encodeInitialPayload({
                event: "PreToolUse",
                conversationId: "race-conv",
                toolName: "read_file",
                toolArgs: { Path: "src/daemon.ts" }
            });

            const daemon2 = new RpcDaemon(DEFAULT_CONFIG, {
                ipcPath: testPipe,
                pidFile,
                logFile: logFile2,
                throttleMs: 0,
                env: {},
                rpcClient: mockRpc2 as any
            });

            await assert.rejects(
                () => daemon2.start(),
                (err: unknown) => err instanceof DaemonAlreadyRunningError && err.existingPid === child.pid
            );
            assert.equal(process.env.AGY_INITIAL_PAYLOAD, undefined);
            assert.equal(daemon2ClearCount, 0);
            assert.equal(daemon2LoginCount, 0);

            await waitForCondition(() => {
                if (!fs.existsSync(statusFile)) return false;
                const s = JSON.parse(fs.readFileSync(statusFile, "utf8"));
                return s.details === "Reading daemon.ts";
            }, 5000);

            const finalStatus = JSON.parse(fs.readFileSync(statusFile, "utf8")) as {
                details: string | null;
                status: string;
                clearCount: number;
                setCalls: Array<{ details?: string }>;
            };
            assert.equal(finalStatus.details, "Reading daemon.ts");
            assert.equal(finalStatus.status, PresenceStatus.EXECUTING_TOOL);
            assert.equal(finalStatus.clearCount, 0);
            assert.equal((JSON.parse(fs.readFileSync(pidFile, "utf8")) as { pid: number }).pid, child.pid);
        } finally {
            if (prevInitialPayload === undefined) {
                delete process.env.AGY_INITIAL_PAYLOAD;
            } else {
                process.env.AGY_INITIAL_PAYLOAD = prevInitialPayload;
            }
            await terminateChildAndWait(child);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("recovers from unresponsive_pid by binding IPC and atomically reclaiming pidFile without killing the unrelated PID", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-unresp-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-unresp-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFile = path.join(tmpRoot, "daemon.pid");
        const logFile = path.join(tmpRoot, "daemon.log");

        const unrelatedChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], {
            stdio: "ignore"
        });

        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        };

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile,
            logFile,
            throttleMs: 0,
            env: {},
            rpcClient: mockRpc as any
        });

        try {
            assert.ok(unrelatedChild.pid && unrelatedChild.pid > 0);
            fs.writeFileSync(
                pidFile,
                JSON.stringify({ pid: unrelatedChild.pid, token: "stale-reboot-token", startedAt: 1000 }),
                "utf8"
            );

            await daemon.start();
            assert.equal(daemon.ipcServer.isListening, true);
            assert.equal(isPidAlive(unrelatedChild.pid), true);

            const reclaimed = JSON.parse(fs.readFileSync(pidFile, "utf8")) as { pid: number; token: string };
            assert.equal(reclaimed.pid, process.pid);
            assert.notEqual(reclaimed.token, "stale-reboot-token");

            const logContent = fs.readFileSync(logFile, "utf8");
            assert.match(logContent, /\[WARN\]/);
            assert.match(logContent, /unresponsive|stale/i);
        } finally {
            await daemon.stop();
            await terminateChildAndWait(unrelatedChild);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("fails closed when pidFile or its parent directory is a symlink", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-sym-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-sym-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const logFile = path.join(tmpRoot, "daemon.log");

        let loginCalls = 0;
        const mockRpc = {
            login: async () => { loginCalls += 1; },
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        };

        try {
            const victim = path.join(tmpRoot, "victim.txt");
            fs.writeFileSync(victim, "DO_NOT_TOUCH", "utf8");
            const symPidFile = path.join(tmpRoot, "daemon.pid");

            let fileSymlinkCreated = false;
            try {
                fs.symlinkSync(victim, symPidFile, process.platform === "win32" ? "file" : undefined);
                fileSymlinkCreated = true;
            } catch (err) {
                if (!(process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM")) {
                    throw err;
                }
            }

            if (fileSymlinkCreated) {
                const daemon = new RpcDaemon(DEFAULT_CONFIG, {
                    ipcPath: testPipe,
                    pidFile: symPidFile,
                    logFile,
                    env: {},
                    rpcClient: mockRpc as any
                });
                await assert.rejects(() => daemon.start(), /unsafe|symlink|security/i);
                assert.equal(daemon.ipcServer.isListening, false);
                assert.equal(loginCalls, 0);
                assert.equal(fs.readFileSync(victim, "utf8"), "DO_NOT_TOUCH");
            }

            const realDir = path.join(tmpRoot, "real-dir");
            fs.mkdirSync(realDir);
            const symDir = path.join(tmpRoot, "sym-dir");
            let dirSymlinkCreated = false;
            try {
                fs.symlinkSync(realDir, symDir, process.platform === "win32" ? "junction" : "dir");
                dirSymlinkCreated = true;
            } catch (err) {
                if (!(process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM")) {
                    throw err;
                }
            }

            if (dirSymlinkCreated) {
                const daemon = new RpcDaemon(DEFAULT_CONFIG, {
                    ipcPath: testPipe,
                    pidFile: path.join(symDir, "daemon.pid"),
                    logFile,
                    env: {},
                    rpcClient: mockRpc as any
                });
                await assert.rejects(() => daemon.start(), /unsafe|symlink|security/i);
                assert.equal(daemon.ipcServer.isListening, false);
                assert.equal(loginCalls, 0);
                assert.equal(fs.existsSync(path.join(realDir, "daemon.pid")), false);
            }

            assert.ok(fileSymlinkCreated || dirSymlinkCreated, "Expected at least one symlink or junction check to run");
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("circuit-breaks failing webhooks after 3 HTTP 500 responses and logs sanitized warnings without leaking token", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-cb-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-cb-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFile = path.join(tmpRoot, "daemon.pid");
        const logFile = path.join(tmpRoot, "daemon.log");

        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        };

        let fetchCount = 0;
        const failingWebhookFetch: typeof fetch = async () => {
            fetchCount += 1;
            return new Response("Internal Server Error", { status: 500 });
        };

        const webhookSecretToken = "super-secret-webhook-token-xyz";
        const webhookUrl = `https://discord.com/api/webhooks/123456789/${webhookSecretToken}`;
        const daemon = new RpcDaemon(
            {
                ...DEFAULT_CONFIG,
                webhookUrl,
                notifyMinSeconds: 1
            },
            {
                ipcPath: testPipe,
                pidFile,
                logFile,
                throttleMs: 0,
                env: {},
                rpcClient: mockRpc as any,
                webhookFetch: failingWebhookFetch
            }
        );

        try {
            await daemon.start();

            for (let turn = 1; turn <= 4; turn++) {
                await daemon.handlePayload({
                    event: "PreToolUse",
                    conversationId: `conv-cb-${turn}`,
                    toolName: "read_file",
                    toolArgs: { Path: "src/daemon.ts" }
                });
                await new Promise((r) => setTimeout(r, 1050));
                await daemon.handlePayload({
                    event: "Stop",
                    conversationId: `conv-cb-${turn}`,
                    terminationReason: "NO_TOOL_CALL"
                });

                if (turn <= 3) {
                    await waitForCondition(() => fetchCount === turn, 1000);
                } else {
                    await new Promise((r) => setTimeout(r, 80));
                }
            }

            assert.equal(fetchCount, 3);
        } finally {
            await daemon.stop();
        }

        try {
            const logContent = fs.readFileSync(logFile, "utf8");
            assert.match(logContent, /\[WARN\]/);
            assert.match(logContent, /http_5xx/);
            assert.match(logContent, /circuit/i);
            assert.equal(logContent.includes(webhookSecretToken), false);
            assert.equal(logContent.includes("123456789"), false);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("hot-reloads globalConfigPath changes via GlobalConfigWatcher without restarting daemon", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-hotreload-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-hotreload-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFile = path.join(tmpRoot, "daemon.pid");
        const logFile = path.join(tmpRoot, "daemon.log");
        const globalConfigPath = path.join(tmpRoot, "antigravity-discord-rpc.json");

        fs.writeFileSync(globalConfigPath, JSON.stringify({ privacyProfile: "balanced" }), "utf8");

        const setCalls: any[] = [];
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => {
                    setCalls.push(act);
                    return act;
                },
                clearActivity: async () => {}
            }
        };

        const daemon = new RpcDaemon(
            { ...DEFAULT_CONFIG, privacyProfile: "balanced" },
            {
                ipcPath: testPipe,
                pidFile,
                logFile,
                globalConfigPath,
                enableGlobalConfigWatch: true,
                throttleMs: 0,
                env: {},
                rpcClient: mockRpc as any
            }
        );

        try {
            await daemon.start();
            await daemon.handlePayload({
                event: "PreToolUse",
                conversationId: "conv-hotreload",
                toolName: "read_file",
                toolArgs: { Path: "src/daemon.ts" }
            });

            assert.equal(daemon.stateMachine.getCurrentActivity()?.details, "Reading daemon.ts");

            fs.writeFileSync(globalConfigPath, JSON.stringify({ privacyProfile: "stealth" }), "utf8");

            await waitForCondition(
                () => daemon.stateMachine.getCurrentActivity()?.details === "Working in Antigravity",
                5000
            );
            await waitForCondition(
                () => setCalls.some((c) => c.details === "Working in Antigravity"),
                2000
            );

            // Also verify hot-reloading idleTimeoutSeconds during WAITING_REVIEW and logEnabled=false
            await daemon.handlePayload({
                event: "Stop",
                conversationId: "conv-hotreload",
                terminationReason: "NO_TOOL_CALL"
            });
            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.WAITING_REVIEW);

            fs.writeFileSync(
                globalConfigPath,
                JSON.stringify({
                    privacyProfile: "balanced",
                    idleTimeoutSeconds: 0.06,
                    logEnabled: false
                }),
                "utf8"
            );

            await waitForCondition(
                () => daemon.stateMachine.getCurrentStatus() === PresenceStatus.IDLE,
                5000
            );
            assert.equal(daemon.stateMachine.getCurrentActivity()?.details, "Idling in workspace");
        } finally {
            await daemon.stop();
            const logAfterDisable = fs.readFileSync(logFile, "utf8");
            assert.match(logAfterDisable, /Reloaded global configuration/);
            assert.equal(logAfterDisable.includes("Stopping RPC daemon"), false);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("logs a warning via DaemonLogger without UnhandledPromiseRejection when a boot IPC payload rejects", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-boot-reject-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-boot-reject-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const logFile = path.join(tmpRoot, "daemon.log");
        const logger = new DaemonLogger({ logFile });

        let markLoginStarted!: () => void;
        const loginStarted = new Promise<void>((resolve) => {
            markLoginStarted = resolve;
        });
        let releaseLogin!: () => void;
        const loginGate = new Promise<void>((resolve) => {
            releaseLogin = resolve;
        });

        const mockRpc = {
            login: async () => {
                markLoginStarted();
                await loginGate;
            },
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        };

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            logger,
            throttleMs: 0,
            env: {},
            rpcClient: mockRpc as any
        });

        const origHandleHook = daemon.stateMachine.handleHook.bind(daemon.stateMachine);
        daemon.stateMachine.handleHook = async (payload: HookPayload) => {
            if (payload.conversationId === "boot-reject") {
                throw new Error("boom during boot hook");
            }
            return origHandleHook(payload);
        };

        const unhandledRejections: unknown[] = [];
        const onUnhandled = (reason: unknown) => {
            unhandledRejections.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);

        try {
            const startPromise = daemon.start();
            await loginStarted;
            assert.equal((daemon as any).isBooting, true);

            const sent = await sendIpcMessage(
                { event: "PreInvocation", conversationId: "boot-reject" },
                1000,
                testPipe
            );
            assert.equal(sent, true);

            await waitForCondition(
                () =>
                    fs.existsSync(logFile) &&
                    fs.readFileSync(logFile, "utf8").includes("Failed to handle boot IPC payload"),
                2000
            );
            assert.equal((daemon as any).isBooting, true);

            releaseLogin();
            await startPromise;
            await new Promise((resolve) => setImmediate(resolve));

            assert.equal(unhandledRejections.length, 0);
            const logContent = fs.readFileSync(logFile, "utf8");
            assert.match(logContent, /\[WARN\] Failed to handle boot IPC payload: boom during boot hook/);
        } finally {
            process.removeListener("unhandledRejection", onUnhandled);
            releaseLogin?.();
            await daemon.stop();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("records hooks arriving during claimLockAndBindIpc() forceOverwriteStale window so initialPayload does not clobber them", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-claim-window-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-claim-window-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFile = path.join(tmpRoot, "daemon.pid");
        const logFile = path.join(tmpRoot, "daemon.log");

        const unrelatedChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], {
            stdio: "ignore"
        });

        const setCalls: any[] = [];
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => {
                    setCalls.push(act);
                    return act;
                },
                clearActivity: async () => {}
            }
        };

        const prevInitialPayload = process.env.AGY_INITIAL_PAYLOAD;
        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile,
            logFile,
            throttleMs: 0,
            env: {},
            rpcClient: mockRpc as any
        });

        let hookSentDuringClaimWindow = false;
        let recordedDuringWindow = false;
        const pidLock = (daemon as any).pidLock;
        const origClaimOwnership = pidLock.claimOwnership.bind(pidLock);
        pidLock.claimOwnership = async (opts?: any) => {
            if (opts?.forceOverwriteStale) {
                assert.equal(daemon.ipcServer.isListening, true);
                const sent = await sendIpcMessage(
                    {
                        event: "PreToolUse",
                        conversationId: "race-unresp",
                        toolName: "read_file",
                        toolArgs: { Path: "src/daemon.ts" }
                    },
                    1000,
                    testPipe
                );
                assert.equal(sent, true);
                hookSentDuringClaimWindow = true;
                recordedDuringWindow = Boolean(
                    (daemon as any).liveIpcConversationsDuringBoot?.has("race-unresp")
                );
            }
            return origClaimOwnership(opts);
        };

        try {
            assert.ok(unrelatedChild.pid && unrelatedChild.pid > 0);
            fs.writeFileSync(
                pidFile,
                JSON.stringify({ pid: unrelatedChild.pid, token: "stale-reboot-token", startedAt: 1000 }),
                "utf8"
            );

            process.env.AGY_INITIAL_PAYLOAD = encodeInitialPayload({
                event: "SessionStart",
                conversationId: "race-unresp"
            });

            await daemon.start();

            assert.equal(hookSentDuringClaimWindow, true);
            assert.equal(recordedDuringWindow, true);
            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.EXECUTING_TOOL);
            assert.ok(setCalls.length >= 1);
            assert.match(setCalls[setCalls.length - 1]?.details ?? "", /Reading daemon\.ts/);
            assert.equal((daemon as any).liveIpcConversationsDuringBoot, null);
        } finally {
            if (prevInitialPayload === undefined) {
                delete process.env.AGY_INITIAL_PAYLOAD;
            } else {
                process.env.AGY_INITIAL_PAYLOAD = prevInitialPayload;
            }
            await daemon.stop();
            await terminateChildAndWait(unrelatedChild);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("treats whitespace-only logFile as unconfigured silent logging and normalizes padded webhookUrl hash keys", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-ws-log-${process.pid}-${Date.now()}`
            : `/tmp/agy-daemon-ws-log-${process.pid}-${Date.now()}.sock`;
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        };
        const webhookFetch: typeof fetch = async () => new Response(null, { status: 204 });

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            logFile: "   ",
            env: {},
            rpcClient: mockRpc as any,
            webhookFetch
        });

        assert.equal((daemon as any).hasConfiguredLogger, false);
        assert.equal((daemon as any).logger.isSilent(), true);

        const baseSummary = {
            workspaceKey: "ws",
            privacyProfile: "balanced" as const,
            durationSeconds: 10,
            toolCalls: 1,
            peakAgents: 1,
            completedAt: Date.now()
        };

        await (daemon as any).dispatchWebhook({ ...baseSummary, webhookUrl: "   " });
        assert.equal((daemon as any).webhookBreakers.size, 0);

        await (daemon as any).dispatchWebhook({
            ...baseSummary,
            webhookUrl: "  https://discord.com/api/webhooks/123456789/trimmed-tok  "
        });
        await (daemon as any).dispatchWebhook({
            ...baseSummary,
            webhookUrl: "https://discord.com/api/webhooks/123456789/trimmed-tok"
        });
        assert.equal((daemon as any).webhookBreakers.size, 1);
    });

    it("throws PluginDisabledError before binding IPC when host config disables the plugin at startup", async () => {
        clearHostConfigCache();
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-disabled-start-"));
        const hostConfigPath = path.join(tmpRoot, "config.json");
        const logFile = path.join(tmpRoot, "daemon.log");
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-disabled-start-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");

        fs.writeFileSync(
            hostConfigPath,
            JSON.stringify({ plugins: { "antigravity-discord-presence": { enabled: false } } }),
            "utf8"
        );

        let loginCalled = false;
        const mockRpc = {
            login: async () => { loginCalled = true; },
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        };

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            logFile,
            enableHostConfigCheck: true,
            hostConfigPath,
            pluginDirName: "antigravity-discord-presence",
            rpcClient: mockRpc as any
        });

        try {
            await assert.rejects(() => daemon.start(), (err: unknown) => {
                return err instanceof PluginDisabledError && err.name === "PluginDisabledError";
            });
            assert.equal(daemon.ipcServer.isListening, false);
            assert.equal(await probeSocketActive(testPipe, 100), false);
            assert.equal(loginCalled, false);
            assert.match(
                fs.readFileSync(logFile, "utf8"),
                /\[boot\] Plugin disabled in host config; exiting cleanly/
            );
        } finally {
            clearHostConfigCache();
            await daemon.stop();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("clears activity, stops IPC, and invokes onHostDisabledExit when host config flips to disabled at runtime", async () => {
        clearHostConfigCache();
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-disabled-poll-"));
        const hostConfigPath = path.join(tmpRoot, "config.json");
        const pidFile = path.join(tmpRoot, "daemon.pid");
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-disabled-poll-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");

        fs.writeFileSync(
            hostConfigPath,
            JSON.stringify({ plugins: { "antigravity-discord-presence": { enabled: true } } }),
            "utf8"
        );

        let clearActivityCalls = 0;
        let hostDisabledExitCount = 0;
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async () => {},
                clearActivity: async () => { clearActivityCalls++; }
            }
        };

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile,
            throttleMs: 0,
            enableHostConfigCheck: true,
            hostConfigPath,
            hostConfigPollMs: 30,
            pluginDirName: "antigravity-discord-presence",
            onHostDisabledExit: () => { hostDisabledExitCount++; },
            rpcClient: mockRpc as any
        });

        try {
            await daemon.start();
            assert.equal(daemon.ipcServer.isListening, true);
            assert.equal(hostDisabledExitCount, 0);

            fs.writeFileSync(
                hostConfigPath,
                JSON.stringify({ plugins: { "antigravity-discord-presence": { enabled: false } } }),
                "utf8"
            );

            await waitForCondition(() => hostDisabledExitCount === 1, 1000);
            assert.equal(clearActivityCalls, 1);
            assert.equal(daemon.ipcServer.isListening, false);
            assert.equal(fs.existsSync(pidFile), false);
            assert.equal(hostDisabledExitCount, 1);
        } finally {
            clearHostConfigCache();
            await daemon.stop();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("clears presence on idle watchdog in sidecarMode without exiting or closing IPC", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-sidecar-wd-${process.pid}-${Date.now()}`
            : `/tmp/agy-daemon-sidecar-wd-${process.pid}-${Date.now()}.sock`;

        const setCalls: any[] = [];
        let clearActivityCalls = 0;
        let exitCount = 0;
        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async (act: any) => { setCalls.push(act); },
                clearActivity: async () => { clearActivityCalls++; }
            }
        };

        const daemon = new RpcDaemon(
            { ...DEFAULT_CONFIG, idleTimeoutSeconds: 0.02 },
            {
                ipcPath: testPipe,
                throttleMs: 0,
                sidecarMode: true,
                watchdogMs: 50,
                activeWatchdogMs: 500,
                onWatchdogExit: () => { exitCount++; },
                rpcClient: mockRpc as any
            }
        );

        try {
            await daemon.start();
            await daemon.handlePayload({ event: "PreInvocation", conversationId: "sidecar-c1" });
            await daemon.handlePayload({
                event: "Stop",
                conversationId: "sidecar-c1",
                terminationReason: "NO_TOOL_CALL"
            });

            await waitForCondition(() => clearActivityCalls >= 1, 1000);
            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.IDLE);
            assert.equal(exitCount, 0);
            assert.equal(daemon.ipcServer.isListening, true);

            const beforeResumeCalls = setCalls.length;
            const sent = await sendIpcMessage(
                { event: "PreInvocation", conversationId: "sidecar-c2" },
                500,
                testPipe
            );
            assert.equal(sent, true);
            assert.equal(daemon.stateMachine.getCurrentStatus(), PresenceStatus.THINKING);
            assert.ok(setCalls.length > beforeResumeCalls);
        } finally {
            await daemon.stop();
        }
    });

    it("serves sanitized DaemonStatusSnapshot over IPC __query status without exposing webhookUrl", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-status-query-${process.pid}-${Date.now()}`
            : `/tmp/agy-daemon-status-query-${process.pid}-${Date.now()}.sock`;
        const secretWebhook = "https://discord.com/api/webhooks/998877665544/super-secret-status-token";
        const pkgJson = JSON.parse(
            fs.readFileSync(
                path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json"),
                "utf8"
            )
        ) as { version: string };

        const mockRpc = {
            login: async () => {},
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        };

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            throttleMs: 0,
            sidecarMode: true,
            env: {},
            globalConfig: { webhookUrl: secretWebhook },
            rpcClient: mockRpc as any
        });

        try {
            await daemon.start();
            await daemon.handlePayload({ event: "PreInvocation", conversationId: "status-c1" });

            const response = await sendIpcRequest<DaemonStatusSnapshot>(
                { __query: "status" },
                500,
                testPipe
            );

            assert.ok(response);
            assert.equal(response.ok, true);
            assert.ok(response.data);
            assert.equal(response.data.version, resolvePackageVersion());
            assert.equal(response.data.version, pkgJson.version);
            assert.equal(response.data.pid, process.pid);
            assert.equal(response.data.sidecarMode, true);
            assert.equal(response.data.discordConnected, true);
            assert.equal(response.data.webhookConfigured, true);
            assert.equal(response.data.status, PresenceStatus.THINKING);
            assert.equal(response.data.ipcPath, testPipe);
            assert.equal(response.data.logEnabled, false);
            assert.ok(response.data.uptimeSeconds >= 0);

            const serialized = JSON.stringify(response);
            assert.equal(serialized.includes(secretWebhook), false);
            assert.equal(serialized.includes("super-secret-status-token"), false);
            assert.equal(serialized.includes("998877665544"), false);
        } finally {
            await daemon.stop();
        }
    });

    it("defines valid sidecars/daemon/sidecar.json manifest", () => {
        const sidecarPath = path.resolve(
            path.dirname(fileURLToPath(import.meta.url)),
            "../sidecars/daemon/sidecar.json"
        );
        const manifest = JSON.parse(fs.readFileSync(sidecarPath, "utf8")) as {
            command: string;
            args: string[];
            restart_policy: string;
            has_web_ui: boolean;
            ui_config?: {
                display_name?: string;
                views?: Array<{
                    title?: string;
                    path?: string;
                    entrypoint?: string;
                }>;
            };
        };
        assert.equal(manifest.restart_policy, "on_failure");
        assert.equal(manifest.has_web_ui, true);
        assert.equal(
            manifest.ui_config?.views?.[0]?.entrypoint,
            "SIDECAR_UI_ENTRYPOINT_AUX_PANE"
        );
        assert.equal(manifest.command, "node");
        assert.equal(manifest.args[0], "main.mjs");
    });

    it("resolves ANTIGRAVITY_SIDECAR_WEB_PORT strictly for integers 1..65535", () => {
        assert.equal(resolveSidecarWebPort({}), undefined);
        assert.equal(resolveSidecarWebPort({ ANTIGRAVITY_SIDECAR_WEB_PORT: "" }), undefined);
        assert.equal(resolveSidecarWebPort({ ANTIGRAVITY_SIDECAR_WEB_PORT: "0" }), undefined);
        assert.equal(resolveSidecarWebPort({ ANTIGRAVITY_SIDECAR_WEB_PORT: "65536" }), undefined);
        assert.equal(resolveSidecarWebPort({ ANTIGRAVITY_SIDECAR_WEB_PORT: "-1" }), undefined);
        assert.equal(resolveSidecarWebPort({ ANTIGRAVITY_SIDECAR_WEB_PORT: "43127.5" }), undefined);
        assert.equal(resolveSidecarWebPort({ ANTIGRAVITY_SIDECAR_WEB_PORT: "43127abc" }), undefined);
        assert.equal(resolveSidecarWebPort({ ANTIGRAVITY_SIDECAR_WEB_PORT: "1" }), 1);
        assert.equal(resolveSidecarWebPort({ ANTIGRAVITY_SIDECAR_WEB_PORT: " 43127 " }), 43127);
        assert.equal(resolveSidecarWebPort({ ANTIGRAVITY_SIDECAR_WEB_PORT: "65535" }), 65535);
    });

    it("uses NativeDiscordIpcClient by default and exposes connectedPipe and webUiEnabled in status snapshot", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-native-default-${process.pid}-${Date.now()}`
            : `/tmp/agy-daemon-native-default-${process.pid}-${Date.now()}.sock`;

        const defaultDaemon = new RpcDaemon(DEFAULT_CONFIG, { ipcPath: testPipe, env: {} });
        assert.ok((defaultDaemon as any).rpcClient instanceof NativeDiscordIpcClient);
        await defaultDaemon.stop();

        const mockRpc = {
            connectedPipe: "discord-ipc-3",
            login: async () => {},
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        };
        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            throttleMs: 0,
            sidecarMode: true,
            env: {},
            rpcClient: mockRpc as any
        });

        try {
            await daemon.start();
            const snapshot = daemon.getStatusSnapshot();
            assert.equal(snapshot.connectedPipe, "discord-ipc-3");
            assert.equal(snapshot.webUiEnabled, false);
        } finally {
            await daemon.stop();
        }
    });

    it("handles disconnected emitted before ready during handshake failure idempotently", async () => {
        const { EventEmitter } = await import("node:events");
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-early-disc-${process.pid}-${Date.now()}`
            : `/tmp/agy-daemon-early-disc-${process.pid}-${Date.now()}.sock`;

        let loginCalls = 0;
        const mockRpc: any = new EventEmitter();
        mockRpc.login = async () => {
            loginCalls += 1;
            if (loginCalls === 1) {
                mockRpc.emit("disconnected");
                throw new Error("Discord IPC closed during handshake");
            }
        };
        mockRpc.destroy = async () => {};
        mockRpc.user = { setActivity: async () => {}, clearActivity: async () => {} };

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            throttleMs: 0,
            reconnectBaseMs: 30,
            reconnectMaxMs: 50,
            env: {},
            rpcClient: mockRpc
        });

        try {
            await daemon.start();
            assert.equal(daemon.isConnected, false);
            assert.equal((daemon as any).reconnectAttempt, 1);

            await waitForCondition(() => daemon.isConnected === true, 1000);
            assert.equal(loginCalls, 2);
        } finally {
            await daemon.stop();
        }
    });

    it("accepts yield_to_sidecar in headless mode (once) and rejects it in sidecar mode", async () => {
        const headlessPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-yield-hl-${process.pid}-${Date.now()}`
            : `/tmp/agy-daemon-yield-hl-${process.pid}-${Date.now()}.sock`;
        const sidecarPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-yield-sc-${process.pid}-${Date.now()}`
            : `/tmp/agy-daemon-yield-sc-${process.pid}-${Date.now()}.sock`;

        let headlessClearCount = 0;
        let headlessExitCount = 0;
        const headlessDaemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: headlessPipe,
            throttleMs: 0,
            sidecarMode: false,
            env: {},
            onYieldExit: () => { headlessExitCount += 1; },
            rpcClient: {
                login: async () => {},
                destroy: async () => {},
                user: {
                    setActivity: async () => {},
                    clearActivity: async () => { headlessClearCount += 1; }
                }
            } as any
        });

        let sidecarExitCount = 0;
        const sidecarDaemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: sidecarPipe,
            throttleMs: 0,
            sidecarMode: true,
            env: {},
            onYieldExit: () => { sidecarExitCount += 1; },
            rpcClient: {
                login: async () => {},
                destroy: async () => {},
                user: {
                    setActivity: async () => {},
                    clearActivity: async () => {}
                }
            } as any
        });

        try {
            await headlessDaemon.start();
            await sidecarDaemon.start();

            // Active sidecar rejects yield_to_sidecar and stays up
            const scRes = await sendIpcRequest({ __command: "yield_to_sidecar" }, 500, sidecarPipe);
            assert.deepEqual(scRes, { ok: false });
            assert.equal(sidecarDaemon.ipcServer.isListening, true);
            assert.equal(sidecarExitCount, 0);

            // Duplicate yield triggers shutdown & exit callback only once on headless daemon
            const [hlRes1, hlRes2] = await Promise.all([
                sendIpcRequest({ __command: "yield_to_sidecar" }, 500, headlessPipe),
                sendIpcRequest({ __command: "yield_to_sidecar" }, 500, headlessPipe)
            ]);
            assert.deepEqual(hlRes1, { ok: true });
            assert.ok(hlRes2 === null || hlRes2.ok === true);

            await waitForCondition(() => headlessExitCount === 1, 1500);
            assert.equal(headlessClearCount, 1);
            assert.equal(headlessDaemon.ipcServer.isListening, false);
            assert.equal(headlessExitCount, 1);
        } finally {
            await headlessDaemon.stop();
            await sidecarDaemon.stop();
        }
    });

    it("takes over PID lock and IPC when sidecarMode with webUiPort encounters a headless daemon", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-takeover-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-takeover-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFile = path.join(tmpRoot, "daemon.pid");
        const logFile1 = path.join(tmpRoot, "headless.log");
        const logFile2 = path.join(tmpRoot, "sidecar.log");
        const runnerScript = path.join(tmpRoot, "headless-runner.ts");

        fs.writeFileSync(
            runnerScript,
            `
import { RpcDaemon } from ${JSON.stringify(path.resolve("src/daemon.ts"))};
import { DEFAULT_CONFIG } from ${JSON.stringify(path.resolve("src/types.ts"))};

async function main() {
    const daemon = new RpcDaemon(DEFAULT_CONFIG, {
        ipcPath: process.env.TEST_IPC_PATH!,
        pidFile: process.env.TEST_PID_FILE!,
        logFile: process.env.TEST_LOG_FILE!,
        throttleMs: 0,
        sidecarMode: false,
        env: {},
        onYieldExit: () => {
            process.stdout.write("YIELDED\\n");
            process.exit(0);
        },
        rpcClient: {
            login: async () => {},
            destroy: async () => {},
            user: { setActivity: async () => {}, clearActivity: async () => {} }
        } as any
    });
    await daemon.start();
    process.stdout.write("READY\\n");
    process.on("SIGTERM", async () => {
        await daemon.stop();
        process.exit(0);
    });
    setInterval(() => {}, 1000);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
`,
            "utf8"
        );

        const child = spawn(process.execPath, ["--import", "tsx", runnerScript], {
            stdio: ["ignore", "pipe", "pipe"],
            env: {
                ...process.env,
                TEST_IPC_PATH: testPipe,
                TEST_PID_FILE: pidFile,
                TEST_LOG_FILE: logFile1
            }
        });

        let ready = false;
        let yielded = false;
        let childStderr = "";
        child.stdout?.on("data", (chunk: Buffer | string) => {
            const text = chunk.toString();
            if (text.includes("READY")) ready = true;
            if (text.includes("YIELDED")) yielded = true;
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
            childStderr += chunk.toString();
        });

        const sidecar = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile,
            logFile: logFile2,
            throttleMs: 0,
            sidecarMode: true,
            webUiPort: 43127,
            env: {},
            rpcClient: {
                login: async () => {},
                destroy: async () => {},
                user: { setActivity: async () => {}, clearActivity: async () => {} }
            } as any
        });

        try {
            await waitForCondition(() => ready || child.exitCode !== null, 15_000);
            assert.equal(ready, true, `headless runner failed to start. stderr: ${childStderr}`);

            await sidecar.start();
            assert.equal(sidecar.ipcServer.isListening, true);

            const ownerPid = (JSON.parse(fs.readFileSync(pidFile, "utf8")) as { pid: number }).pid;
            assert.equal(ownerPid, process.pid);

            const statusRes = await sendIpcRequest<DaemonStatusSnapshot>(
                { __query: "status" },
                500,
                testPipe
            );
            assert.equal(statusRes?.ok, true);
            assert.equal(statusRes?.data?.sidecarMode, true);
            assert.equal(statusRes?.data?.pid, process.pid);

            await waitForCondition(() => yielded || child.exitCode === 0, 5000);
            assert.equal(yielded, true);
        } finally {
            await sidecar.stop();
            await terminateChildAndWait(child);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("logs a clear restart hint and yields cleanly when encountering a v1.6.0 pre-Web-UI sidecar", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-legacy-sc-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-legacy-sc-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFile = path.join(tmpRoot, "daemon.pid");
        const logFile = path.join(tmpRoot, "new-sidecar.log");

        // Keep an alive child PID matching the mock legacy sidecar
        const legacyHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], {
            stdio: "ignore"
        });

        const receivedCommands: unknown[] = [];
        const legacyServer = new IpcServer(testPipe);
        legacyServer.onQuery = () => ({
            version: "1.6.0",
            pid: legacyHolder.pid,
            uptimeSeconds: 10,
            sidecarMode: true,
            discordConnected: true,
            reconnectAttempt: 0,
            status: PresenceStatus.IDLE,
            activeWorkspaces: 0,
            activeSubagents: 0,
            effectivePrivacyProfile: "balanced",
            ipcPath: testPipe,
            logEnabled: true,
            webhookConfigured: false
            // Note: intentionally omits webUiEnabled like v1.6.0
        });
        // Leave legacyServer.onCommand undefined so yield_to_sidecar replies unsupported_command
        const origOnMessage = legacyServer.onMessage;
        legacyServer.onMessage = (payload) => {
            receivedCommands.push(payload);
            return origOnMessage?.(payload);
        };

        const newSidecar = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile,
            logFile,
            throttleMs: 0,
            sidecarMode: true,
            webUiPort: 43127,
            env: {},
            rpcClient: {
                login: async () => {},
                destroy: async () => {},
                user: { setActivity: async () => {}, clearActivity: async () => {} }
            } as any
        });

        try {
            assert.ok(legacyHolder.pid && legacyHolder.pid > 0);
            fs.writeFileSync(
                pidFile,
                JSON.stringify({ pid: legacyHolder.pid, token: "legacy-tok", startedAt: Date.now() }),
                "utf8"
            );
            await legacyServer.start();

            await assert.rejects(
                () => newSidecar.start(),
                (err: unknown) => err instanceof DaemonAlreadyRunningError && err.existingPid === legacyHolder.pid
            );
            assert.equal(newSidecar.ipcServer.isListening, false);
            assert.equal(isPidAlive(legacyHolder.pid), true);
            assert.equal(receivedCommands.length, 0);

            const logContent = fs.readFileSync(logFile, "utf8");
            assert.match(logContent, /\[WARN\]/);
            assert.match(logContent, /restart/i);
            assert.match(logContent, /v2\.0\.0|unsupported_command/i);
        } finally {
            await legacyServer.stop();
            await newSidecar.stop();
            await terminateChildAndWait(legacyHolder);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("logs a v2.0.0 restart hint when a real v1.6.0 sidecar replies { ok: true } to yield_to_sidecar and stays alive", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-v160-sc-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-v160-sc-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFile = path.join(tmpRoot, "daemon.pid");
        const logFile = path.join(tmpRoot, "new-sidecar.log");

        const legacyHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], {
            stdio: "ignore"
        });

        const sockets = new Set<net.Socket>();
        let yieldRequestCount = 0;
        // Real v1.6.0 IPC server had no __command branch, so unknown commands fell through to onMessage and returned { ok: true }.
        const legacyRawServer = net.createServer((socket) => {
            sockets.add(socket);
            let buf = "";
            socket.on("data", (chunk) => {
                buf += chunk.toString("utf8");
                const lines = buf.split("\n");
                buf = lines.pop() ?? "";
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
                    if (parsed.__query === "status") {
                        socket.write(
                            JSON.stringify({
                                ok: true,
                                data: { sidecarMode: true, pid: legacyHolder.pid }
                            }) + "\n"
                        );
                    } else {
                        if (parsed.__command === "yield_to_sidecar") {
                            yieldRequestCount += 1;
                        }
                        socket.write(JSON.stringify({ ok: true }) + "\n");
                    }
                }
            });
            socket.on("error", () => sockets.delete(socket));
            socket.on("close", () => sockets.delete(socket));
        });

        const newSidecar = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile,
            logFile,
            throttleMs: 0,
            sidecarMode: true,
            webUiPort: 43127,
            env: {},
            rpcClient: {
                login: async () => {},
                destroy: async () => {},
                user: { setActivity: async () => {}, clearActivity: async () => {} }
            } as any
        });

        try {
            assert.ok(legacyHolder.pid && legacyHolder.pid > 0);
            fs.writeFileSync(
                pidFile,
                JSON.stringify({ pid: legacyHolder.pid, token: "v160-tok", startedAt: Date.now() }),
                "utf8"
            );
            await new Promise<void>((resolve, reject) => {
                legacyRawServer.once("error", reject);
                legacyRawServer.listen(testPipe, () => resolve());
            });

            await assert.rejects(
                () => newSidecar.start(),
                (err: unknown) => err instanceof DaemonAlreadyRunningError && err.existingPid === legacyHolder.pid
            );
            assert.equal(yieldRequestCount, 1);
            assert.equal(newSidecar.ipcServer.isListening, false);
            assert.equal(isPidAlive(legacyHolder.pid), true);

            const logContent = fs.readFileSync(logFile, "utf8");
            assert.match(logContent, /\[WARN\]/);
            assert.match(logContent, /restart/i);
            assert.match(logContent, /v2\.0\.0/i);
        } finally {
            for (const sock of sockets) {
                sock.destroy();
            }
            await new Promise<void>((resolve) => legacyRawServer.close(() => resolve()));
            await newSidecar.stop();
            await terminateChildAndWait(legacyHolder);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("does not send yield_to_sidecar when existing owner already has sidecarMode and webUiEnabled true", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-v2-sc-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-v2-sc-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFile = path.join(tmpRoot, "daemon.pid");

        const ownerHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], {
            stdio: "ignore"
        });

        let yieldSent = false;
        const existingServer = new IpcServer(testPipe);
        existingServer.onQuery = () => ({
            version: "2.0.0",
            pid: ownerHolder.pid,
            uptimeSeconds: 5,
            sidecarMode: true,
            webUiEnabled: true,
            discordConnected: true,
            reconnectAttempt: 0,
            status: PresenceStatus.IDLE,
            activeWorkspaces: 0,
            activeSubagents: 0,
            effectivePrivacyProfile: "balanced",
            ipcPath: testPipe,
            logEnabled: true,
            webhookConfigured: false
        });
        existingServer.onCommand = () => {
            yieldSent = true;
            return true;
        };

        const challenger = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile,
            sidecarMode: true,
            webUiPort: 43127,
            env: {},
            rpcClient: {
                login: async () => {},
                destroy: async () => {},
                user: { setActivity: async () => {}, clearActivity: async () => {} }
            } as any
        });

        try {
            assert.ok(ownerHolder.pid && ownerHolder.pid > 0);
            fs.writeFileSync(
                pidFile,
                JSON.stringify({ pid: ownerHolder.pid, token: "v2-tok", startedAt: Date.now() }),
                "utf8"
            );
            await existingServer.start();

            await assert.rejects(
                () => challenger.start(),
                (err: unknown) => err instanceof DaemonAlreadyRunningError
            );
            assert.equal(yieldSent, false);
        } finally {
            await existingServer.stop();
            await challenger.stop();
            await terminateChildAndWait(ownerHolder);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("takes over ownership on EADDRINUSE when a headless daemon uses a different PLUGIN_DATA PID file", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-cross-pd-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-cross-pd-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFileA = path.join(tmpRoot, "pd-a", "daemon.pid");
        const pidFileB = path.join(tmpRoot, "pd-b", "daemon.pid");
        fs.mkdirSync(path.dirname(pidFileA), { recursive: true });
        fs.mkdirSync(path.dirname(pidFileB), { recursive: true });

        let headlessYielded = false;
        const headless = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile: pidFileA,
            throttleMs: 0,
            sidecarMode: false,
            env: {},
            onYieldExit: () => {
                headlessYielded = true;
            },
            rpcClient: {
                login: async () => {},
                destroy: async () => {},
                user: { setActivity: async () => {}, clearActivity: async () => {} }
            } as any
        });

        const sidecar = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile: pidFileB,
            throttleMs: 0,
            sidecarMode: true,
            webUiPort: 0,
            env: {},
            rpcClient: {
                login: async () => {},
                destroy: async () => {},
                user: { setActivity: async () => {}, clearActivity: async () => {} }
            } as any
        });

        try {
            await headless.start();
            assert.equal(headless.ipcServer.isListening, true);

            await sidecar.start();
            assert.equal(headlessYielded, true);
            assert.equal(headless.ipcServer.isListening, false);
            assert.equal(sidecar.ipcServer.isListening, true);
            assert.equal(sidecar.getStatusSnapshot().webUiEnabled, true);
            assert.equal(fs.existsSync(pidFileB), true);
        } finally {
            await sidecar.stop();
            await headless.stop();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("warns and yields cleanly when a legacy pre-v1.6.0 daemon holds the IPC pipe without a PID lock", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-legacy-pre160-"));
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-legacy-pre160-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const pidFileB = path.join(tmpRoot, "daemon.pid");
        const logFile = path.join(tmpRoot, "daemon.log");

        const sockets = new Set<net.Socket>();
        const legacyServer = net.createServer((socket) => {
            sockets.add(socket);
            let buffer = "";
            socket.on("data", (chunk) => {
                buffer += chunk.toString("utf8");
                const lines = buffer.split("\n");
                buffer = lines.pop() ?? "";
                for (const line of lines) {
                    if (!line.trim()) continue;
                    socket.write(JSON.stringify({ ok: true }) + "\n");
                }
            });
            socket.on("error", () => sockets.delete(socket));
            socket.on("close", () => sockets.delete(socket));
        });

        const sidecar = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: testPipe,
            pidFile: pidFileB,
            logFile,
            throttleMs: 0,
            sidecarMode: true,
            webUiPort: 0,
            env: {},
            rpcClient: {
                login: async () => {},
                destroy: async () => {},
                user: { setActivity: async () => {}, clearActivity: async () => {} }
            } as any
        });

        try {
            await new Promise<void>((resolve, reject) => {
                legacyServer.once("error", reject);
                legacyServer.listen(testPipe, () => resolve());
            });

            await assert.rejects(
                () => sidecar.start(),
                (err: unknown) => err instanceof DaemonAlreadyRunningError
            );
            assert.equal(sidecar.ipcServer.isListening, false);
            assert.equal(fs.existsSync(pidFileB), false);

            const logContent = fs.readFileSync(logFile, "utf8");
            assert.match(logContent, /\[WARN\]/);
            assert.match(logContent, /legacy pre-v1\.6\.0/i);
            assert.match(logContent, /node bin\/daemon\.js/i);
        } finally {
            for (const sock of sockets) {
                sock.destroy();
            }
            await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
            await sidecar.stop();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("provides sanitized control center state, recent logs, forceReconnect, clearPresenceNow, and testWebhookNow", async () => {
        const { EventEmitter } = await import("node:events");
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-control-"));
        const wsDir = path.join(tmpRoot, "repo-alpha");
        fs.mkdirSync(wsDir, { recursive: true });
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-control-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const logFile = path.join(tmpRoot, "daemon.log");
        const secretToken = "SECRET_CTRL_WEBHOOK_TOKEN_555";
        const webhookUrl = `https://discord.com/api/webhooks/11223344/${secretToken}`;

        const clients: any[] = [];
        let setCalls = 0;
        let clearCalls = 0;
        let webhookTestUrl = "";

        const clientFactory = () => {
            const client: any = new EventEmitter();
            client.transport = new EventEmitter();
            const idx = clients.length;
            client.connectedPipe = `discord-ipc-${idx}`;
            client.login = async () => {};
            client.destroy = async () => {
                client.destroyed = true;
            };
            client.user = {
                setActivity: async () => { setCalls += 1; },
                clearActivity: async () => { clearCalls += 1; }
            };
            clients.push(client);
            return client;
        };

        const logger = new DaemonLogger({ logFile, silent: false, homeDir: tmpRoot });
        const daemon = new RpcDaemon(
            { ...DEFAULT_CONFIG, webhookUrl },
            {
                ipcPath: testPipe,
                throttleMs: 500,
                logger,
                globalConfig: { privacyProfile: "balanced", webhookUrl },
                env: { AGY_DISCORD_PRIVACY_PROFILE: "showcase" },
                clientFactory,
                webhookFetch: async (input) => {
                    webhookTestUrl = String(input);
                    return new Response(null, { status: 204 });
                }
            }
        );

        try {
            await daemon.start();
            await daemon.handlePayload({
                event: "PreToolUse",
                conversationId: "ctrl-c1",
                cwd: wsDir,
                toolName: "read_file",
                toolArgs: { Path: path.join(wsDir, "index.ts") }
            });

            // Trigger one webhook breaker entry via private dispatchWebhook to verify breaker summary
            await (daemon as any).dispatchWebhook({
                workspaceKey: "ws",
                privacyProfile: "balanced",
                durationSeconds: 10,
                toolCalls: 1,
                peakAgents: 1,
                completedAt: Date.now(),
                webhookUrl
            });

            const state = daemon.getControlCenterState();
            assert.equal(state.daemon.connectedPipe, "discord-ipc-0");
            assert.equal(state.daemon.webUiEnabled, false);
            assert.deepEqual(state.webhook, { configured: true, host: "discord.com" });
            assert.equal("webhookUrl" in state.globalConfig, false);
            assert.equal("webhookUrl" in state.effectiveConfig, false);
            assert.deepEqual(state.envOverriddenKeys, ["privacyMode", "privacyProfile"]);
            assert.equal(state.webhookBreakers.length, 1);
            assert.equal(state.webhookBreakers[0].id.length, 12);
            assert.equal(state.workspaces.length, 1);
            assert.ok(state.preview);

            const serialized = JSON.stringify(state);
            assert.equal(serialized.includes(secretToken), false);
            assert.equal(serialized.includes("11223344"), false);

            // Recent logs
            logger.info(`secret check ${webhookUrl} in ${tmpRoot}`);
            const logs = daemon.getRecentLogs(5);
            assert.equal(logs.logEnabled, true);
            assert.ok(logs.lines.length >= 1 && logs.lines.length <= 5);
            const joinedLogs = logs.lines.join("\n");
            assert.equal(joinedLogs.includes(secretToken), false);
            assert.equal(joinedLogs.includes(tmpRoot), false);

            // Force reconnect creates fresh client and re-syncs presence
            const beforeReconnectSetCalls = setCalls;
            const reconnectRes = await daemon.forceReconnect();
            assert.deepEqual(reconnectRes, {
                ok: true,
                discordConnected: true,
                connectedPipe: "discord-ipc-1"
            });
            assert.equal(clients[0].destroyed, true);
            assert.equal(clients.length, 2);
            assert.ok(setCalls > beforeReconnectSetCalls);

            // Clear presence cancels queued throttle updates and clears activity
            const clearRes = await daemon.clearPresenceNow();
            assert.deepEqual(clearRes, { ok: true });
            assert.equal(clearCalls, 1);
            assert.equal((daemon as any).lastSentSignature, undefined);

            // Test webhook invokes webhookFetch and returns structured result
            const testRes = await daemon.testWebhookNow();
            assert.deepEqual(testRes, { ok: true, statusCode: 204 });
            assert.equal(webhookTestUrl, webhookUrl);
        } finally {
            await daemon.stop();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("returns webhook configured false in getControlCenterState when URL is missing or invalid", async () => {
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-bad-wh-${process.pid}-${Date.now()}`
            : `/tmp/agy-daemon-bad-wh-${process.pid}-${Date.now()}.sock`;

        const daemon = new RpcDaemon(
            { ...DEFAULT_CONFIG, webhookUrl: "https://evil.example/steal/token" },
            {
                ipcPath: testPipe,
                env: {},
                rpcClient: {
                    login: async () => {},
                    destroy: async () => {},
                    user: { setActivity: async () => {}, clearActivity: async () => {} }
                } as any
            }
        );

        try {
            await daemon.start();
            const state = daemon.getControlCenterState();
            assert.deepEqual(state.webhook, { configured: false });
            assert.equal(JSON.stringify(state).includes("evil.example"), false);
        } finally {
            await daemon.stop();
        }
    });

    it("saves global and workspace configs atomically via saveConfigFromUi with strict validation and self-write suppression", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-save-cfg-"));
        const wsDir = path.join(tmpRoot, "tracked-repo");
        fs.mkdirSync(wsDir, { recursive: true });
        const testPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-daemon-save-cfg-${process.pid}-${Date.now()}`
            : path.join(tmpRoot, "daemon.sock");
        const globalConfigPath = path.join(tmpRoot, "antigravity-discord-rpc.json");
        const logFile = path.join(tmpRoot, "daemon.log");

        const setCalls: any[] = [];
        const logger = new DaemonLogger({ logFile, silent: false });
        const daemon = new RpcDaemon(
            { ...DEFAULT_CONFIG, privacyProfile: "balanced" },
            {
                ipcPath: testPipe,
                throttleMs: 0,
                globalConfigPath,
                enableGlobalConfigWatch: true,
                logger,
                env: {},
                rpcClient: {
                    login: async () => {},
                    destroy: async () => {},
                    user: {
                        setActivity: async (act: any) => { setCalls.push(act); },
                        clearActivity: async () => {}
                    }
                } as any
            }
        );

        try {
            await daemon.start();
            await daemon.handlePayload({
                event: "PreToolUse",
                conversationId: "save-c1",
                cwd: wsDir,
                toolName: "read_file",
                toolArgs: { Path: path.join(wsDir, "app.ts") }
            });
            const wsKey = daemon.getControlCenterState().workspaces[0].key;

            // Track markSelfWrite invocation
            const marked: unknown[] = [];
            const watcher = (daemon as any).globalConfigWatcher;
            assert.ok(watcher);
            const origMark = watcher.markSelfWrite.bind(watcher);
            watcher.markSelfWrite = (obj: unknown) => {
                marked.push(obj);
                return origMark(obj);
            };

            // Invalid scope / updates / URLs rejected without echoing raw URL
            const badScope = daemon.saveConfigFromUi({ scope: "system" as any, updates: {} });
            assert.equal(badScope.ok, false);
            assert.equal((badScope as any).status, 400);

            const badUpdates = daemon.saveConfigFromUi({ scope: "global", updates: [] as any });
            assert.equal(badUpdates.ok, false);
            assert.equal((badUpdates as any).status, 400);

            const badKey = daemon.saveConfigFromUi({ scope: "global", updates: { bogusKey: true } });
            assert.equal(badKey.ok, false);
            assert.equal((badKey as any).status, 400);

            const badWebhookUrl = "https://evil.example/api/webhooks/1/leak-me";
            const badWh = daemon.saveConfigFromUi({
                scope: "global",
                updates: { webhookUrl: badWebhookUrl }
            });
            assert.equal(badWh.ok, false);
            assert.equal((badWh as any).status, 400);
            assert.equal((badWh as any).error.includes("leak-me"), false);

            const badBtn = daemon.saveConfigFromUi({
                scope: "global",
                updates: { customButtonUrl: "javascript:alert(1)" }
            });
            assert.equal(badBtn.ok, false);
            assert.equal((badBtn as any).status, 400);

            const badTyped = daemon.saveConfigFromUi({
                scope: "global",
                updates: { idleTimeoutSeconds: -10 }
            });
            assert.equal(badTyped.ok, false);
            assert.equal((badTyped as any).status, 400);

            // Workspace restrictions: forbidden keys and unknown workspaceKey
            for (const forbiddenKey of ["webhookUrl", "logEnabled", "clientId", "watchdogTimeoutSeconds", "subagentTtlSeconds"]) {
                const resUpd = daemon.saveConfigFromUi({
                    scope: "workspace",
                    workspaceKey: wsKey,
                    updates: { [forbiddenKey]: forbiddenKey === "logEnabled" ? false : "value" }
                });
                assert.equal(resUpd.ok, false, `Expected ${forbiddenKey} update to be rejected in workspace scope`);
                assert.equal((resUpd as any).status, 400);

                const resRem = daemon.saveConfigFromUi({
                    scope: "workspace",
                    workspaceKey: wsKey,
                    updates: {},
                    removeKeys: [forbiddenKey]
                });
                assert.equal(resRem.ok, false, `Expected ${forbiddenKey} removeKey to be rejected in workspace scope`);
                assert.equal((resRem as any).status, 400);
            }

            const unknownWs = daemon.saveConfigFromUi({
                scope: "workspace",
                workspaceKey: wsDir, // raw path must be rejected when not matching normalized key, or use unknown path
                updates: { privacyProfile: "stealth" }
            });
            if (wsDir !== wsKey) {
                assert.equal(unknownWs.ok, false);
                assert.equal((unknownWs as any).status, 400);
            }
            const missingWs = daemon.saveConfigFromUi({
                scope: "workspace",
                workspaceKey: "C:/does/not/exist",
                updates: { privacyProfile: "stealth" }
            });
            assert.equal(missingWs.ok, false);
            assert.equal((missingWs as any).status, 400);

            // Valid global save updates file, marks self-write, silences logger, updates presence
            const goodWebhook = "https://discord.com/api/webhooks/123456789/ui-saved-token";
            const globalSave = daemon.saveConfigFromUi({
                scope: "global",
                updates: {
                    privacyProfile: "stealth",
                    webhookUrl: goodWebhook,
                    logEnabled: false,
                    idleTimeoutSeconds: 0.05
                }
            });
            assert.equal(globalSave.ok, true);
            assert.equal(marked.length, 1);
            assert.equal(logger.isSilent(), true);
            assert.deepEqual((globalSave as any).state.webhook, { configured: true, host: "discord.com" });
            assert.equal(JSON.stringify(globalSave).includes("ui-saved-token"), false);
            assert.equal(daemon.stateMachine.getCurrentActivity()?.details, "Working in Antigravity");

            // Valid workspace save overrides global stealth immediately (cache invalidated)
            const wsSave = daemon.saveConfigFromUi({
                scope: "workspace",
                workspaceKey: wsKey,
                updates: {
                    privacyProfile: "balanced",
                    customButtonLabel: "Docs",
                    customButtonUrl: "https://example.com/docs"
                }
            });
            assert.equal(wsSave.ok, true);
            assert.equal(daemon.stateMachine.getCurrentActivity()?.details, "Reading app.ts");
            assert.ok(setCalls.some((c) => c.details === "Reading app.ts"));
            const wsConfigRaw = fs.readFileSync(path.join(wsDir, ".agents", "discord-rpc.json"), "utf8");
            assert.equal(wsConfigRaw.includes("webhookUrl"), false);
            assert.equal(wsConfigRaw.includes("logEnabled"), false);

            // Remove global webhookUrl
            const removeWh = daemon.saveConfigFromUi({
                scope: "global",
                updates: {},
                removeKeys: ["webhookUrl"]
            });
            assert.equal(removeWh.ok, true);
            assert.deepEqual((removeWh as any).state.webhook, { configured: false });

            // Malformed existing JSON refuses overwrite with 400
            fs.writeFileSync(globalConfigPath, "{ not-json", "utf8");
            const malformedGlobal = daemon.saveConfigFromUi({
                scope: "global",
                updates: { privacyProfile: "showcase" }
            });
            assert.equal(malformedGlobal.ok, false);
            assert.equal((malformedGlobal as any).status, 400);
            assert.match((malformedGlobal as any).error, /malformed JSON/i);

            fs.writeFileSync(path.join(wsDir, ".agents", "discord-rpc.json"), "[]", "utf8");
            const malformedWs = daemon.saveConfigFromUi({
                scope: "workspace",
                workspaceKey: wsKey,
                updates: { privacyProfile: "showcase" }
            });
            assert.equal(malformedWs.ok, false);
            assert.equal((malformedWs as any).status, 400);
            assert.match((malformedWs as any).error, /malformed JSON/i);
        } finally {
            await daemon.stop();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
