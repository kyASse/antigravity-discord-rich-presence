import { describe, it } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs";
import {
    DISCORD_IPC_OPCODE,
    MAX_IPC_FRAME_BYTES,
    NativeDiscordIpcClient,
    decodeIpcFrames,
    encodeIpcFrame,
    extractPipeLabel,
    getDiscordIpcCandidatePaths,
    type DecodedIpcFrame,
    type DiscordIpcOpcode
} from "../src/discord-ipc.js";

let pipeCounter = 0;

function makeTestPipePath(label: string): string {
    pipeCounter += 1;
    const suffix = `${label}-${process.pid}-${Date.now()}-${pipeCounter}`;
    return process.platform === "win32"
        ? `\\\\.\\pipe\\agy-discord-ipc-test-${suffix}`
        : `/tmp/agy-discord-ipc-test-${suffix}.sock`;
}

interface MockDiscordServer {
    path: string;
    receivedFrames: DecodedIpcFrame[];
    getSockets: () => net.Socket[];
    broadcast: (buf: Buffer) => void;
    close: () => Promise<void>;
}

async function startMockDiscordServer(
    pipePath: string,
    onFrame?: (frame: DecodedIpcFrame, socket: net.Socket) => void
): Promise<MockDiscordServer> {
    const sockets = new Set<net.Socket>();
    const receivedFrames: DecodedIpcFrame[] = [];

    const server = net.createServer((socket) => {
        sockets.add(socket);
        let readBuf: Buffer = Buffer.alloc(0);

        socket.on("data", (chunk) => {
            readBuf = readBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([readBuf, chunk]);
            const decoded = decodeIpcFrames(readBuf);
            readBuf = decoded.rest;
            for (const frame of decoded.frames) {
                receivedFrames.push(frame);
                onFrame?.(frame, socket);
            }
        });

        socket.on("error", () => {
            sockets.delete(socket);
        });

        socket.on("close", () => {
            sockets.delete(socket);
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(pipePath, () => resolve());
    });

    return {
        path: pipePath,
        receivedFrames,
        getSockets: () => [...sockets],
        broadcast: (buf: Buffer) => {
            for (const socket of sockets) {
                if (!socket.destroyed && socket.writable) {
                    socket.write(buf);
                }
            }
        },
        close: async () => {
            for (const socket of sockets) {
                socket.removeAllListeners();
                socket.on("error", () => {});
                if (!socket.destroyed) {
                    socket.destroy();
                }
            }
            sockets.clear();
            await new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
            if (process.platform !== "win32" && fs.existsSync(pipePath)) {
                try {
                    fs.unlinkSync(pipePath);
                } catch {
                    // ignore
                }
            }
        }
    };
}

function makeReadyFrame(): Buffer {
    return encodeIpcFrame(DISCORD_IPC_OPCODE.FRAME, {
        cmd: "DISPATCH",
        evt: "READY",
        data: { v: 1, user: { id: "123", username: "test" } }
    });
}

function makeHeader(op: DiscordIpcOpcode, length: number): Buffer {
    const header = Buffer.allocUnsafe(8);
    header.writeUInt32LE(op, 0);
    header.writeUInt32LE(length, 4);
    return header;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) {
            throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

describe("Discord IPC wire framing", () => {
    it("round-trips encoded frames using 8-byte little-endian header and UTF-8 JSON", () => {
        const payload = { v: 1, client_id: "123456789", nested: { ok: true } };
        const buf = encodeIpcFrame(DISCORD_IPC_OPCODE.HANDSHAKE, payload);

        assert.equal(buf.readUInt32LE(0), DISCORD_IPC_OPCODE.HANDSHAKE);
        const bodyLen = buf.readUInt32LE(4);
        assert.equal(bodyLen, buf.length - 8);

        const decoded = decodeIpcFrames(buf);
        assert.equal(decoded.oversized, false);
        assert.equal(decoded.rest.length, 0);
        assert.deepEqual(decoded.frames, [{ op: DISCORD_IPC_OPCODE.HANDSHAKE, data: payload }]);
    });

    it("decodes fragmented chunks split across header and body boundaries", () => {
        const payload = { cmd: "SET_ACTIVITY", evt: null, data: { text: "fragmented-chunk-test" } };
        const full = encodeIpcFrame(DISCORD_IPC_OPCODE.FRAME, payload);

        const chunk1 = full.subarray(0, 3);
        const chunk2 = full.subarray(3, 9);
        const chunk3 = full.subarray(9);

        const step1 = decodeIpcFrames(chunk1);
        assert.equal(step1.oversized, false);
        assert.deepEqual(step1.frames, []);
        assert.equal(step1.rest.length, 3);

        const step2 = decodeIpcFrames(Buffer.concat([step1.rest, chunk2]));
        assert.equal(step2.oversized, false);
        assert.deepEqual(step2.frames, []);
        assert.equal(step2.rest.length, 9);

        const step3 = decodeIpcFrames(Buffer.concat([step2.rest, chunk3]));
        assert.equal(step3.oversized, false);
        assert.equal(step3.rest.length, 0);
        assert.deepEqual(step3.frames, [{ op: DISCORD_IPC_OPCODE.FRAME, data: payload }]);
    });

    it("decodes coalesced multi-frame chunks and skips malformed JSON safely", () => {
        const frameA = encodeIpcFrame(DISCORD_IPC_OPCODE.PING, "ping-1");
        const badBody = Buffer.from("{not-valid-json", "utf-8");
        const badFrame = Buffer.concat([makeHeader(DISCORD_IPC_OPCODE.FRAME, badBody.length), badBody]);
        const frameB = encodeIpcFrame(DISCORD_IPC_OPCODE.PONG, "ping-1");
        const partialTail = encodeIpcFrame(DISCORD_IPC_OPCODE.FRAME, { hello: "world" }).subarray(0, 5);

        const combined = Buffer.concat([frameA, badFrame, frameB, partialTail]);
        const decoded = decodeIpcFrames(combined);

        assert.equal(decoded.oversized, false);
        assert.deepEqual(decoded.frames, [
            { op: DISCORD_IPC_OPCODE.PING, data: "ping-1" },
            { op: DISCORD_IPC_OPCODE.PONG, data: "ping-1" }
        ]);
        assert.deepEqual(decoded.rest, partialTail);
    });

    it("flags oversized frames exceeding MAX_IPC_FRAME_BYTES without buffering body", () => {
        assert.equal(MAX_IPC_FRAME_BYTES, 1_048_576);
        const bombHeader = makeHeader(DISCORD_IPC_OPCODE.FRAME, MAX_IPC_FRAME_BYTES + 1);
        const decoded = decodeIpcFrames(bombHeader);

        assert.equal(decoded.oversized, true);
        assert.deepEqual(decoded.frames, []);
        assert.equal(decoded.rest.length, 0);
    });
});

describe("Discord IPC pipe discovery helpers", () => {
    it("extracts trailing pipe label for Windows named pipes and POSIX socket paths", () => {
        assert.equal(extractPipeLabel("\\\\?\\pipe\\discord-ipc-0"), "discord-ipc-0");
        assert.equal(extractPipeLabel("\\\\.\\pipe\\discord-ipc-7"), "discord-ipc-7");
        assert.equal(extractPipeLabel("/run/user/1000/discord-ipc-2"), "discord-ipc-2");
        assert.equal(extractPipeLabel("/run/user/1000/snap.discord/discord-ipc-3"), "discord-ipc-3");
        assert.equal(extractPipeLabel("/var/folders/ab/cd/T/discord-ipc-1/"), "discord-ipc-1");
        assert.equal(extractPipeLabel("discord-ipc-9"), "discord-ipc-9");
    });

    it("builds Windows named pipe candidate paths for default 0..9 and explicit pipeId", () => {
        const allPaths = getDiscordIpcCandidatePaths({ platform: "win32" });
        assert.equal(allPaths.length, 10);
        assert.equal(allPaths[0], "\\\\?\\pipe\\discord-ipc-0");
        assert.equal(allPaths[9], "\\\\?\\pipe\\discord-ipc-9");

        const single = getDiscordIpcCandidatePaths({ platform: "win32", pipeId: 2 });
        assert.deepEqual(single, ["\\\\?\\pipe\\discord-ipc-2"]);
    });

    it("builds deduplicated darwin POSIX paths from TMPDIR and /tmp", () => {
        const paths = getDiscordIpcCandidatePaths({
            platform: "darwin",
            env: {
                TMPDIR: "/tmp/",
                TMP: "/tmp",
                TEMP: "/var/folders/test/T/"
            },
            pipeId: 0
        });

        assert.deepEqual(paths, [
            "/tmp/discord-ipc-0",
            "/var/folders/test/T/discord-ipc-0"
        ]);
    });

    it("builds linux paths including direct, Snap, and Flatpak directories", () => {
        const paths = getDiscordIpcCandidatePaths({
            platform: "linux",
            env: {
                XDG_RUNTIME_DIR: "/run/user/1000"
            },
            pipeId: 1
        });

        assert.ok(paths.includes("/run/user/1000/discord-ipc-1"));
        assert.ok(paths.includes("/run/user/1000/snap.discord/discord-ipc-1"));
        assert.ok(paths.includes("/run/user/1000/app/com.discordapp.Discord/discord-ipc-1"));
        assert.ok(paths.includes("/run/user/1000/app/com.discordapp.DiscordCanary/discord-ipc-1"));
        assert.ok(paths.includes("/run/user/1000/app/com.discordapp.DiscordPTB/discord-ipc-1"));
        assert.ok(paths.includes("/run/user/1000/app/dev.vencord.Vesktop/discord-ipc-1"));
        assert.ok(paths.includes("/tmp/discord-ipc-1"));
        assert.ok(paths.includes("/tmp/snap.discord/discord-ipc-1"));
        assert.equal(new Set(paths).size, paths.length);
    });
});

describe("NativeDiscordIpcClient", () => {
    it("falls back from dead pipe 0 to live pipe 1, completes READY handshake, and emits ready", async () => {
        const deadPipe0 = makeTestPipePath("discord-ipc-0");
        const serverPipe = process.platform === "win32"
            ? `\\\\.\\pipe\\agy-fallback-${process.pid}-${Date.now()}-discord-ipc-1`
            : makeTestPipePath("discord-ipc-1");

        const server = await startMockDiscordServer(serverPipe, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(makeReadyFrame());
            }
        });

        const client = new NativeDiscordIpcClient({
            clientId: "999888777",
            candidatePaths: [deadPipe0, serverPipe],
            connectTimeoutMs: 300,
            handshakeTimeoutMs: 1000
        });

        let readyEmitted = false;
        client.on("ready", () => {
            readyEmitted = true;
        });

        try {
            await client.login();
            assert.equal(readyEmitted, true);
            assert.equal(client.connectedPipe, extractPipeLabel(serverPipe));
            assert.ok(client.connectedPipe?.endsWith("discord-ipc-1"));
            assert.deepEqual(server.receivedFrames[0], {
                op: DISCORD_IPC_OPCODE.HANDSHAKE,
                data: { v: 1, client_id: "999888777" }
            });
        } finally {
            await client.destroy();
            await server.close();
        }
    });

    it("rejects login on OP_CLOSE, evt ERROR, and handshakeTimeoutMs", async () => {
        const closePipe = makeTestPipePath("hs-close");
        const closeServer = await startMockDiscordServer(closePipe, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(encodeIpcFrame(DISCORD_IPC_OPCODE.CLOSE, { message: "Closed" }));
            }
        });
        const closeClient = new NativeDiscordIpcClient({
            clientId: "123",
            candidatePaths: [closePipe],
            handshakeTimeoutMs: 500
        });
        try {
            await assert.rejects(() => closeClient.login());
            assert.equal(closeClient.connectedPipe, undefined);
        } finally {
            await closeClient.destroy();
            await closeServer.close();
        }

        const errPipe = makeTestPipePath("hs-err");
        const errServer = await startMockDiscordServer(errPipe, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(encodeIpcFrame(DISCORD_IPC_OPCODE.FRAME, {
                    evt: "ERROR",
                    data: { message: "Invalid client_id" }
                }));
            }
        });
        const errClient = new NativeDiscordIpcClient({
            clientId: "bad",
            candidatePaths: [errPipe],
            handshakeTimeoutMs: 500
        });
        try {
            await assert.rejects(() => errClient.login(), /Invalid client_id/);
            assert.equal(errClient.connectedPipe, undefined);
        } finally {
            await errClient.destroy();
            await errServer.close();
        }

        const timeoutPipe = makeTestPipePath("hs-timeout");
        const timeoutServer = await startMockDiscordServer(timeoutPipe);
        const timeoutClient = new NativeDiscordIpcClient({
            clientId: "123",
            candidatePaths: [timeoutPipe],
            handshakeTimeoutMs: 60
        });
        try {
            await assert.rejects(() => timeoutClient.login(), /timed out/i);
            assert.equal(timeoutClient.connectedPipe, undefined);
        } finally {
            await timeoutClient.destroy();
            await timeoutServer.close();
        }
    });

    it("replies with OP_PONG echoing payload when receiving OP_PING", async () => {
        const pipePath = makeTestPipePath("ping-pong");
        const server = await startMockDiscordServer(pipePath, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(makeReadyFrame());
            }
        });

        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [pipePath],
            heartbeatIntervalMs: 10_000,
            heartbeatTimeoutMs: 20_000
        });

        try {
            await client.login();
            server.broadcast(encodeIpcFrame(DISCORD_IPC_OPCODE.PING, "abc"));

            await waitForCondition(() =>
                server.receivedFrames.some(
                    (frame) => frame.op === DISCORD_IPC_OPCODE.PONG && frame.data === "abc"
                )
            );
        } finally {
            await client.destroy();
            await server.close();
        }
    });

    it("closes socket and emits error and disconnected on oversized frame bomb", async () => {
        const pipePath = makeTestPipePath("oversized");
        const server = await startMockDiscordServer(pipePath, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(makeReadyFrame());
            }
        });

        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [pipePath],
            heartbeatIntervalMs: 10_000,
            heartbeatTimeoutMs: 20_000
        });

        const errors: unknown[] = [];
        let disconnectedCount = 0;
        client.on("error", (err) => errors.push(err));
        client.on("disconnected", () => {
            disconnectedCount += 1;
        });

        try {
            await client.login();
            server.broadcast(makeHeader(DISCORD_IPC_OPCODE.FRAME, MAX_IPC_FRAME_BYTES + 128));

            await waitForCondition(() => disconnectedCount === 1);
            assert.equal(errors.length, 1);
            assert.equal(client.connectedPipe, undefined);
        } finally {
            await client.destroy();
            await server.close();
        }
    });

    it("closes socket and emits disconnected when OP_PONG misses heartbeatTimeoutMs", async () => {
        const pipePath = makeTestPipePath("hb-timeout");
        const server = await startMockDiscordServer(pipePath, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(makeReadyFrame());
            }
            // Intentionally do not reply to OP_PING
        });

        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [pipePath],
            heartbeatIntervalMs: 40,
            heartbeatTimeoutMs: 90
        });

        let disconnectedCount = 0;
        client.on("disconnected", () => {
            disconnectedCount += 1;
        });

        try {
            await client.login();
            await waitForCondition(
                () => server.receivedFrames.some((frame) => frame.op === DISCORD_IPC_OPCODE.PING),
                1000
            );
            await waitForCondition(() => disconnectedCount === 1, 1000);
            assert.equal(client.connectedPipe, undefined);
        } finally {
            await client.destroy();
            await server.close();
        }
    });

    it("maps user.setActivity payload to SET_ACTIVITY wire format and resolves on matching nonce", async () => {
        const pipePath = makeTestPipePath("set-activity");
        const server = await startMockDiscordServer(pipePath, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(makeReadyFrame());
                return;
            }
            const data = frame.data as Record<string, unknown>;
            if (frame.op === DISCORD_IPC_OPCODE.FRAME && data.cmd === "SET_ACTIVITY") {
                socket.write(
                    encodeIpcFrame(DISCORD_IPC_OPCODE.FRAME, {
                        cmd: "SET_ACTIVITY",
                        evt: null,
                        data: { ok: true },
                        nonce: data.nonce
                    })
                );
            }
        });

        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [pipePath],
            pid: 4242,
            heartbeatIntervalMs: 10_000,
            heartbeatTimeoutMs: 20_000
        });

        try {
            await client.login();
            const start = new Date("2026-01-02T03:04:05.000Z");
            await client.user.setActivity({
                details: "Writing native IPC",
                state: "In workspace",
                startTimestamp: start,
                largeImageKey: "antigravity_logo",
                largeImageText: "Antigravity",
                smallImageKey: "status_thinking",
                smallImageText: "Thinking",
                partyId: "party-1",
                partySize: 2,
                partyMax: 4,
                buttons: [{ label: "Repository", url: "https://example.com/repo" }]
            });

            const sent = server.receivedFrames.find(
                (f) => f.op === DISCORD_IPC_OPCODE.FRAME && (f.data as Record<string, unknown>).cmd === "SET_ACTIVITY"
            );
            assert.ok(sent);
            const payload = sent.data as Record<string, unknown>;
            assert.equal(typeof payload.nonce, "string");
            assert.deepEqual(payload.args, {
                pid: 4242,
                activity: {
                    type: 0,
                    instance: false,
                    details: "Writing native IPC",
                    state: "In workspace",
                    timestamps: { start: start.getTime() },
                    assets: {
                        large_image: "antigravity_logo",
                        large_text: "Antigravity",
                        small_image: "status_thinking",
                        small_text: "Thinking"
                    },
                    party: {
                        id: "party-1",
                        size: [2, 4]
                    },
                    buttons: [{ label: "Repository", url: "https://example.com/repo" }]
                }
            });

            await client.user.setActivity({ details: "Minimal only", startTimestamp: 1700000000000 });
            const minimalSent = server.receivedFrames
                .filter((f) => f.op === DISCORD_IPC_OPCODE.FRAME && (f.data as Record<string, unknown>).cmd === "SET_ACTIVITY")
                .at(-1);
            assert.ok(minimalSent);
            assert.deepEqual((minimalSent.data as Record<string, unknown>).args, {
                pid: 4242,
                activity: {
                    type: 0,
                    instance: false,
                    details: "Minimal only",
                    timestamps: { start: 1700000000000 }
                }
            });
        } finally {
            await client.destroy();
            await server.close();
        }
    });

    it("rejects user.setActivity on evt ERROR and on socket close", async () => {
        const pipePath = makeTestPipePath("set-activity-err");
        let mode: "error" | "close" = "error";
        const server = await startMockDiscordServer(pipePath, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(makeReadyFrame());
                return;
            }
            const data = frame.data as Record<string, unknown>;
            if (frame.op === DISCORD_IPC_OPCODE.FRAME && data.cmd === "SET_ACTIVITY") {
                if (mode === "error") {
                    socket.write(
                        encodeIpcFrame(DISCORD_IPC_OPCODE.FRAME, {
                            cmd: "SET_ACTIVITY",
                            evt: "ERROR",
                            data: { message: "Invalid activity" },
                            nonce: data.nonce
                        })
                    );
                } else {
                    socket.destroy();
                }
            }
        });

        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [pipePath],
            heartbeatIntervalMs: 10_000,
            heartbeatTimeoutMs: 20_000
        });

        try {
            await client.login();
            await assert.rejects(
                () => client.user.setActivity({ details: "Bad payload" }),
                /Invalid activity/
            );

            mode = "close";
            await assert.rejects(
                () => client.user.setActivity({ details: "Closed mid-request" })
            );
        } finally {
            await client.destroy();
            await server.close();
        }
    });

    it("sends activity null for user.clearActivity and resolves on matching nonce", async () => {
        const pipePath = makeTestPipePath("clear-activity");
        const server = await startMockDiscordServer(pipePath, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(makeReadyFrame());
                return;
            }
            const data = frame.data as Record<string, unknown>;
            if (frame.op === DISCORD_IPC_OPCODE.FRAME && data.cmd === "SET_ACTIVITY") {
                socket.write(
                    encodeIpcFrame(DISCORD_IPC_OPCODE.FRAME, {
                        cmd: "SET_ACTIVITY",
                        evt: null,
                        data: null,
                        nonce: data.nonce
                    })
                );
            }
        });

        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [pipePath],
            pid: 5151,
            heartbeatIntervalMs: 10_000,
            heartbeatTimeoutMs: 20_000
        });

        try {
            await client.login();
            await client.user.clearActivity();

            const sent = server.receivedFrames.find(
                (f) => f.op === DISCORD_IPC_OPCODE.FRAME && (f.data as Record<string, unknown>).cmd === "SET_ACTIVITY"
            );
            assert.ok(sent);
            const payload = sent.data as Record<string, unknown>;
            assert.equal(typeof payload.nonce, "string");
            assert.deepEqual(payload.args, { pid: 5151, activity: null });
        } finally {
            await client.destroy();
            await server.close();
        }
    });

    it("makes destroy idempotent, clears timers and connectedPipe, and rejects pending requests", async () => {
        const pipePath = makeTestPipePath("destroy");
        const server = await startMockDiscordServer(pipePath, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(makeReadyFrame());
            }
            // Deliberately do not reply to SET_ACTIVITY so request stays pending
        });

        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [pipePath],
            heartbeatIntervalMs: 50,
            heartbeatTimeoutMs: 200,
            requestTimeoutMs: 5000
        });

        try {
            await client.login();
            assert.equal(client.connectedPipe, extractPipeLabel(pipePath));

            const pending = client.user.setActivity({ details: "Pending request" });
            await client.destroy();
            await client.destroy();

            await assert.rejects(() => pending);
            assert.equal(client.connectedPipe, undefined);
        } finally {
            await server.close();
        }
    });

    it("rejects login promptly when destroy is called mid-probe without hanging", async () => {
        const missingPipe = makeTestPipePath("mid-probe-destroy");
        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [missingPipe],
            connectTimeoutMs: 5000,
            handshakeTimeoutMs: 5000
        });

        const loginPromise = client.login();
        const destroyPromise = client.destroy();

        const sentinel = Symbol("timeout");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const outcome = await Promise.race([
                loginPromise.then(
                    () => "resolved" as const,
                    () => "rejected" as const
                ),
                new Promise<typeof sentinel>((resolve) => {
                    timer = setTimeout(() => resolve(sentinel), 500);
                    timer.unref();
                })
            ]);
            assert.equal(outcome, "rejected");
            await destroyPromise;
            assert.equal(client.connectedPipe, undefined);
        } finally {
            if (timer) clearTimeout(timer);
            await client.destroy();
        }
    });

    it("rejects login without emitting ready when READY and OP_CLOSE arrive coalesced", async () => {
        const pipePath = makeTestPipePath("ready-close-coalesced");
        const server = await startMockDiscordServer(pipePath, (frame, socket) => {
            if (frame.op === DISCORD_IPC_OPCODE.HANDSHAKE) {
                socket.write(
                    Buffer.concat([
                        makeReadyFrame(),
                        encodeIpcFrame(DISCORD_IPC_OPCODE.CLOSE, { message: "closing immediately" })
                    ])
                );
            }
        });

        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [pipePath],
            heartbeatIntervalMs: 50,
            heartbeatTimeoutMs: 200
        });

        let readyEmitted = false;
        client.on("ready", () => {
            readyEmitted = true;
        });

        try {
            await assert.rejects(() => client.login());
            assert.equal(readyEmitted, false);
            assert.equal(client.connectedPipe, undefined);
        } finally {
            await client.destroy();
            await server.close();
        }
    });

    it("does not leak an unhandled socket error when server destroys immediately on connect", async () => {
        const pipePath = makeTestPipePath("immediate-close");
        const server = net.createServer((socket) => {
            socket.on("error", () => {});
            socket.destroy();
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(pipePath, () => resolve());
        });

        const client = new NativeDiscordIpcClient({
            clientId: "111222333",
            candidatePaths: [pipePath],
            connectTimeoutMs: 500,
            handshakeTimeoutMs: 500
        });
        client.on("error", () => {});

        try {
            await assert.rejects(() => client.login());
            assert.equal(client.connectedPipe, undefined);
        } finally {
            await client.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            if (process.platform !== "win32" && fs.existsSync(pipePath)) {
                fs.unlinkSync(pipePath);
            }
        }
    });
});
