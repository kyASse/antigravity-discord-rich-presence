import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const DISCORD_IPC_OPCODE = {
    HANDSHAKE: 0,
    FRAME: 1,
    CLOSE: 2,
    PING: 3,
    PONG: 4
} as const;

export type DiscordIpcOpcode = (typeof DISCORD_IPC_OPCODE)[keyof typeof DISCORD_IPC_OPCODE];

export const MAX_IPC_FRAME_BYTES = 1_048_576;

const HEADER_BYTES = 8;
const DEFAULT_PIPE_IDS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
const LINUX_FLATPAK_DIRS = [
    "app/com.discordapp.Discord",
    "app/com.discordapp.DiscordCanary",
    "app/com.discordapp.DiscordPTB",
    "app/dev.vencord.Vesktop"
] as const;

const DEFAULT_CONNECT_TIMEOUT_MS = 1000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000;

export interface DecodedIpcFrame {
    op: number;
    data: unknown;
}

export interface DiscordActivityPayload {
    details?: string;
    state?: string;
    startTimestamp?: number | Date;
    largeImageKey?: string;
    largeImageText?: string;
    smallImageKey?: string;
    smallImageText?: string;
    buttons?: Array<{ label: string; url: string }>;
    partyId?: string;
    partySize?: number;
    partyMax?: number;
}

export interface DiscordRpcClientLike {
    readonly connectedPipe?: string;
    user?: {
        setActivity?: (payload: DiscordActivityPayload) => Promise<unknown>;
        clearActivity?: () => Promise<unknown>;
    };
    transport?: {
        on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
        removeAllListeners?: () => unknown;
    };
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeAllListeners?: () => unknown;
    login: () => Promise<unknown>;
    destroy?: () => Promise<unknown> | void;
}

export interface NativeDiscordIpcClientOptions {
    clientId: string;
    pipeId?: number;
    candidatePaths?: string[];
    connectTimeoutMs?: number;
    handshakeTimeoutMs?: number;
    requestTimeoutMs?: number;
    heartbeatIntervalMs?: number;
    heartbeatTimeoutMs?: number;
    pid?: number;
}

interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

/**
 * Encodes a Discord IPC frame with an 8-byte little-endian header (op, length)
 * followed by the UTF-8 JSON body.
 */
export function encodeIpcFrame(op: DiscordIpcOpcode, payload: unknown): Buffer {
    const serialized = payload === undefined ? "{}" : JSON.stringify(payload);
    const body = Buffer.from(serialized, "utf-8");
    const header = Buffer.allocUnsafe(HEADER_BYTES);
    header.writeUInt32LE(op, 0);
    header.writeUInt32LE(body.length, 4);
    return Buffer.concat([header, body]);
}

/**
 * Decodes as many complete Discord IPC frames as available in `buffer`.
 * Guards against frame bombs declaring a body length greater than `maxFrameBytes`
 * and skips malformed JSON payloads within valid-length frames safely.
 */
export function decodeIpcFrames(
    buffer: Buffer,
    maxFrameBytes: number = MAX_IPC_FRAME_BYTES
): { frames: DecodedIpcFrame[]; rest: Buffer; oversized: boolean } {
    const frames: DecodedIpcFrame[] = [];
    let offset = 0;

    while (offset + HEADER_BYTES <= buffer.length) {
        const op = buffer.readUInt32LE(offset);
        const bodyLen = buffer.readUInt32LE(offset + 4);

        if (bodyLen > maxFrameBytes) {
            return {
                frames,
                rest: Buffer.alloc(0),
                oversized: true
            };
        }

        const frameEnd = offset + HEADER_BYTES + bodyLen;
        if (frameEnd > buffer.length) {
            break;
        }

        const bodyText = buffer.subarray(offset + HEADER_BYTES, frameEnd).toString("utf-8");
        offset = frameEnd;

        try {
            const data: unknown = JSON.parse(bodyText);
            frames.push({ op, data });
        } catch {
            // Skip malformed JSON inside an otherwise valid-length frame.
        }
    }

    const rest =
        offset === 0
            ? buffer
            : offset >= buffer.length
              ? Buffer.alloc(0)
              : Buffer.from(buffer.subarray(offset));

    return {
        frames,
        rest,
        oversized: false
    };
}

/**
 * Returns only the trailing socket/pipe basename (e.g. "discord-ipc-0")
 * so logs, status snapshots, and UI never leak full runtime or home paths.
 */
export function extractPipeLabel(socketPath: string): string {
    const trimmed = socketPath.replace(/[\\/]+$/, "");
    const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    return lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
}

function normalizePosixRuntimeDir(dir: string, resolveRealPath: boolean): string {
    let candidate = dir;
    if (resolveRealPath) {
        try {
            candidate = fs.realpathSync(dir);
        } catch {
            candidate = dir;
        }
    }
    const normalized = path.posix.normalize(candidate.replace(/\\/g, "/"));
    return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

/**
 * Builds the ordered list of candidate Discord IPC pipe/socket paths
 * across Windows, macOS, Linux (direct, Snap, Flatpak), and BSD platforms.
 */
export function getDiscordIpcCandidatePaths(options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    pipeId?: number;
}): string[] {
    const platform = options?.platform ?? process.platform;
    const env = options?.env ?? process.env;

    let pipeIds: readonly number[] = DEFAULT_PIPE_IDS;
    if (options?.pipeId !== undefined) {
        if (!Number.isInteger(options.pipeId) || options.pipeId < 0 || options.pipeId > 9) {
            throw new RangeError("Discord IPC pipeId must be an integer between 0 and 9");
        }
        pipeIds = [options.pipeId];
    }

    if (platform === "win32") {
        return pipeIds.map((id) => `\\\\?\\pipe\\discord-ipc-${id}`);
    }

    const rawDirs = [env.XDG_RUNTIME_DIR, env.TMPDIR, env.TMP, env.TEMP, "/tmp"];
    const resolveRealPath = platform === process.platform;
    const runtimeDirs = new Set<string>();

    for (const raw of rawDirs) {
        if (typeof raw !== "string" || raw.trim().length === 0) {
            continue;
        }
        runtimeDirs.add(normalizePosixRuntimeDir(raw.trim(), resolveRealPath));
    }

    const candidates = new Set<string>();
    for (const dir of runtimeDirs) {
        for (const id of pipeIds) {
            candidates.add(path.posix.join(dir, `discord-ipc-${id}`));
            if (platform === "linux") {
                candidates.add(path.posix.join(dir, "snap.discord", `discord-ipc-${id}`));
                for (const flatpakDir of LINUX_FLATPAK_DIRS) {
                    candidates.add(path.posix.join(dir, flatpakDir, `discord-ipc-${id}`));
                }
            }
        }
    }

    return [...candidates];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractProtocolError(data: unknown, fallback: string): string {
    if (isRecord(data)) {
        const inner = data.data;
        if (isRecord(inner) && typeof inner.message === "string" && inner.message.trim().length > 0) {
            return inner.message;
        }
        if (typeof data.message === "string" && data.message.trim().length > 0) {
            return data.message;
        }
    }
    return fallback;
}

function mapActivityPayload(payload: DiscordActivityPayload): Record<string, unknown> {
    const activity: Record<string, unknown> = {
        type: 0,
        instance: false
    };

    if (payload.details !== undefined) {
        activity.details = payload.details;
    }
    if (payload.state !== undefined) {
        activity.state = payload.state;
    }
    if (payload.startTimestamp !== undefined) {
        const start =
            payload.startTimestamp instanceof Date
                ? payload.startTimestamp.getTime()
                : payload.startTimestamp;
        activity.timestamps = { start };
    }

    const assets: Record<string, string> = {};
    if (payload.largeImageKey !== undefined) assets.large_image = payload.largeImageKey;
    if (payload.largeImageText !== undefined) assets.large_text = payload.largeImageText;
    if (payload.smallImageKey !== undefined) assets.small_image = payload.smallImageKey;
    if (payload.smallImageText !== undefined) assets.small_text = payload.smallImageText;
    if (Object.keys(assets).length > 0) {
        activity.assets = assets;
    }

    const party: Record<string, unknown> = {};
    if (payload.partyId !== undefined) {
        party.id = payload.partyId;
    }
    if (payload.partySize !== undefined && payload.partyMax !== undefined) {
        party.size = [payload.partySize, payload.partyMax];
    }
    if (Object.keys(party).length > 0) {
        activity.party = party;
    }

    if (Array.isArray(payload.buttons) && payload.buttons.length > 0) {
        activity.buttons = payload.buttons.map((button) => ({
            label: button.label,
            url: button.url
        }));
    }

    return activity;
}

function detachAndDestroySocket(socket: net.Socket | null): void {
    if (!socket) return;
    try {
        socket.setTimeout(0);
    } catch {
        // ignore
    }
    socket.removeAllListeners();
    socket.on("error", () => {});
    if (!socket.destroyed) {
        try {
            socket.destroy();
        } catch {
            // ignore
        }
    }
}

/**
 * Zero-dependency native Discord Rich Presence IPC client supporting
 * Windows named pipes and cross-platform POSIX domain sockets (discord-ipc-0..9).
 */
export class NativeDiscordIpcClient extends EventEmitter implements DiscordRpcClientLike {
    public readonly user: {
        setActivity: (payload: DiscordActivityPayload) => Promise<unknown>;
        clearActivity: () => Promise<unknown>;
    };
    public readonly transport: {
        on: (event: string, listener: (...args: unknown[]) => void) => unknown;
        removeAllListeners: () => unknown;
    };

    private readonly clientId: string;
    private readonly pipeId?: number;
    private readonly explicitCandidatePaths?: string[];
    private readonly connectTimeoutMs: number;
    private readonly handshakeTimeoutMs: number;
    private readonly requestTimeoutMs: number;
    private readonly heartbeatIntervalMs: number;
    private readonly heartbeatTimeoutMs: number;
    private readonly pid: number;
    private readonly transportEmitter = new EventEmitter();

    private socket: net.Socket | null = null;
    private cancelActiveProbe: (() => void) | null = null;
    private readBuffer: Buffer = Buffer.alloc(0);
    private _connectedPipe?: string;
    private connected = false;
    private destroyed = false;
    private disconnectNotified = false;
    private loginPromise: Promise<void> | null = null;

    private handshakeResolve: (() => void) | null = null;
    private handshakeReject: ((reason: Error) => void) | null = null;
    private handshakeTimer: ReturnType<typeof setTimeout> | null = null;

    private heartbeatIntervalTimer: ReturnType<typeof setInterval> | null = null;
    private heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
    private pendingPongNonce: string | null = null;

    private readonly pendingRequests = new Map<string, PendingRequest>();

    constructor(options: NativeDiscordIpcClientOptions) {
        super();
        this.clientId = options.clientId;
        this.pipeId = options.pipeId;
        this.explicitCandidatePaths = options.candidatePaths;
        this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
        this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
        this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
        this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
        this.pid = options.pid ?? process.pid;

        this.user = {
            setActivity: (payload: DiscordActivityPayload) =>
                this.sendRequest("SET_ACTIVITY", {
                    pid: this.pid,
                    activity: mapActivityPayload(payload)
                }),
            clearActivity: () =>
                this.sendRequest("SET_ACTIVITY", {
                    pid: this.pid,
                    activity: null
                })
        };

        this.transport = {
            on: (event: string, listener: (...args: unknown[]) => void) =>
                this.transportEmitter.on(event, listener),
            removeAllListeners: () => this.transportEmitter.removeAllListeners()
        };
    }

    public get connectedPipe(): string | undefined {
        return this._connectedPipe;
    }

    /**
     * Connects to the first available Discord IPC pipe, completes the v1 handshake,
     * starts the unref'd PING/PONG heartbeat loop, and emits "ready".
     */
    public login(): Promise<void> {
        if (this.destroyed) {
            return Promise.reject(new Error("NativeDiscordIpcClient has been destroyed"));
        }
        if (this.connected) {
            return Promise.resolve();
        }
        if (this.loginPromise) {
            return this.loginPromise;
        }

        this.loginPromise = this.performLogin().finally(() => {
            this.loginPromise = null;
        });
        return this.loginPromise;
    }

    /**
     * Idempotently closes the IPC connection, sends a best-effort OP_CLOSE frame,
     * clears all timers, rejects pending promises, and detaches event listeners.
     */
    public async destroy(): Promise<void> {
        if (this.destroyed) {
            return;
        }
        this.destroyed = true;
        this.connected = false;
        this._connectedPipe = undefined;
        this.readBuffer = Buffer.alloc(0);

        this.clearHeartbeatTimers();
        this.clearHandshakeTimer();

        if (this.cancelActiveProbe) {
            const cancel = this.cancelActiveProbe;
            this.cancelActiveProbe = null;
            cancel();
        }

        const sock = this.socket;
        this.socket = null;
        if (sock) {
            if (!sock.destroyed && sock.writable) {
                try {
                    sock.write(encodeIpcFrame(DISCORD_IPC_OPCODE.CLOSE, {}));
                } catch {
                    // Best-effort close frame only.
                }
            }
            detachAndDestroySocket(sock);
        }

        const destroyError = new Error("Discord IPC client destroyed");
        this.rejectPendingHandshake(destroyError);
        this.rejectPendingRequests(destroyError);

        this.removeAllListeners();
        this.on("error", () => {});
        this.transportEmitter.removeAllListeners();
        this.transportEmitter.on("error", () => {});
    }

    private async performLogin(): Promise<void> {
        const useDefaultDiscovery = this.explicitCandidatePaths === undefined;
        const candidates = useDefaultDiscovery
            ? getDiscordIpcCandidatePaths({ pipeId: this.pipeId })
            : this.explicitCandidatePaths;

        let chosenPath: string | null = null;
        let connectedSocket: net.Socket | null = null;

        for (const candidate of candidates) {
            if (this.destroyed) {
                throw new Error("NativeDiscordIpcClient has been destroyed");
            }
            if (useDefaultDiscovery && process.platform !== "win32" && !fs.existsSync(candidate)) {
                continue;
            }
            const sock = await this.probeCandidate(candidate);
            if (sock) {
                chosenPath = candidate;
                connectedSocket = sock;
                break;
            }
        }

        if (!connectedSocket || !chosenPath) {
            throw new Error("Could not connect to Discord IPC pipe (discord-ipc-0..9)");
        }

        if (this.destroyed) {
            detachAndDestroySocket(connectedSocket);
            throw new Error("NativeDiscordIpcClient has been destroyed");
        }

        this.disconnectNotified = false;
        this.readBuffer = Buffer.alloc(0);
        this.socket = connectedSocket;
        this.attachSocketHandlers(connectedSocket);

        await this.performHandshake(connectedSocket);

        if (this.destroyed || this.socket !== connectedSocket || this.disconnectNotified) {
            throw new Error(
                this.destroyed
                    ? "NativeDiscordIpcClient has been destroyed"
                    : "Discord IPC disconnected during handshake"
            );
        }

        this.connected = true;
        this._connectedPipe = extractPipeLabel(chosenPath);
        this.startHeartbeat();
        this.emit("ready");
    }

    private probeCandidate(pipePath: string): Promise<net.Socket | null> {
        return new Promise((resolve) => {
            let settled = false;
            let sock: net.Socket | null = null;

            const finish = (result: net.Socket | null) => {
                if (settled) return;
                settled = true;
                if (this.cancelActiveProbe === cancel) {
                    this.cancelActiveProbe = null;
                }
                if (sock && result !== sock) {
                    detachAndDestroySocket(sock);
                } else if (sock) {
                    try {
                        sock.setTimeout(0);
                    } catch {
                        // ignore
                    }
                    sock.removeAllListeners();
                    sock.on("error", () => {});
                }
                resolve(result);
            };
            const cancel = () => finish(null);
            this.cancelActiveProbe = cancel;

            try {
                sock = net.createConnection(pipePath);
                sock.setTimeout(this.connectTimeoutMs);
                sock.once("connect", () => finish(this.destroyed ? null : sock));
                sock.once("timeout", () => finish(null));
                sock.once("error", () => finish(null));
                sock.once("close", () => finish(null));
            } catch {
                finish(null);
            }
        });
    }

    private attachSocketHandlers(socket: net.Socket): void {
        socket.removeAllListeners();
        socket.on("data", (chunk: Buffer | string) => {
            if (this.socket !== socket || this.destroyed) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8");
            this.readBuffer = this.readBuffer.length === 0 ? buf : Buffer.concat([this.readBuffer, buf]);

            const decoded = decodeIpcFrames(this.readBuffer, MAX_IPC_FRAME_BYTES);
            if (decoded.oversized) {
                this.readBuffer = Buffer.alloc(0);
                this.handleDisconnect(
                    new Error(`Discord IPC frame exceeded ${MAX_IPC_FRAME_BYTES} bytes`),
                    true
                );
                return;
            }

            this.readBuffer = decoded.rest;
            for (const frame of decoded.frames) {
                if (this.socket !== socket || this.destroyed) return;
                this.handleIncomingFrame(frame);
            }
        });

        socket.on("error", (err: Error) => {
            if (this.socket !== socket || this.destroyed) return;
            this.handleDisconnect(err, true);
        });

        socket.on("close", () => {
            if (this.socket !== socket || this.destroyed) return;
            this.handleDisconnect(undefined, false);
        });
    }

    private performHandshake(socket: net.Socket): Promise<void> {
        return new Promise((resolve, reject) => {
            this.handshakeResolve = resolve;
            this.handshakeReject = reject;
            this.handshakeTimer = setTimeout(() => {
                this.handshakeTimer = null;
                this.handleDisconnect(
                    new Error(`Discord IPC handshake timed out after ${this.handshakeTimeoutMs}ms`),
                    false
                );
            }, this.handshakeTimeoutMs);
            this.handshakeTimer.unref();

            try {
                socket.write(
                    encodeIpcFrame(DISCORD_IPC_OPCODE.HANDSHAKE, {
                        v: 1,
                        client_id: this.clientId
                    })
                );
            } catch (err) {
                const writeErr = err instanceof Error ? err : new Error(String(err));
                this.handleDisconnect(writeErr, false);
            }
        });
    }

    private handleIncomingFrame(frame: DecodedIpcFrame): void {
        if (frame.op === DISCORD_IPC_OPCODE.PING) {
            if (this.socket && !this.socket.destroyed && this.socket.writable) {
                try {
                    this.socket.write(encodeIpcFrame(DISCORD_IPC_OPCODE.PONG, frame.data));
                } catch {
                    // Socket error/close handler will clean up.
                }
            }
            return;
        }

        if (frame.op === DISCORD_IPC_OPCODE.PONG) {
            if (this.pendingPongNonce !== null && frame.data === this.pendingPongNonce) {
                this.pendingPongNonce = null;
                if (this.heartbeatTimeoutTimer) {
                    clearTimeout(this.heartbeatTimeoutTimer);
                    this.heartbeatTimeoutTimer = null;
                }
            }
            return;
        }

        if (frame.op === DISCORD_IPC_OPCODE.CLOSE) {
            const msg = extractProtocolError(frame.data, "Discord IPC closed by server");
            this.handleDisconnect(new Error(msg), false);
            return;
        }

        if (frame.op !== DISCORD_IPC_OPCODE.FRAME || !isRecord(frame.data)) {
            return;
        }

        const evt = frame.data.evt;

        if (this.handshakeResolve && this.handshakeReject) {
            if (evt === "READY") {
                const resolve = this.handshakeResolve;
                this.clearHandshakeState();
                resolve();
                return;
            }
            if (evt === "ERROR") {
                const msg = extractProtocolError(frame.data, "Discord IPC handshake error");
                this.handleDisconnect(new Error(msg), false);
                return;
            }
            return;
        }

        const nonce = frame.data.nonce;
        if (typeof nonce === "string") {
            const pending = this.pendingRequests.get(nonce);
            if (!pending) return;
            this.pendingRequests.delete(nonce);
            clearTimeout(pending.timer);
            if (evt === "ERROR") {
                pending.reject(new Error(extractProtocolError(frame.data, "Discord IPC request error")));
            } else {
                pending.resolve(frame.data);
            }
        }
    }

    private sendRequest(cmd: string, args: Record<string, unknown>): Promise<unknown> {
        if (this.destroyed || !this.connected || !this.socket || this.socket.destroyed) {
            return Promise.reject(new Error("Discord IPC client is not connected"));
        }

        const nonce = crypto.randomUUID();
        const socket = this.socket;

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingRequests.delete(nonce);
                reject(
                    new Error(`Discord IPC request "${cmd}" timed out after ${this.requestTimeoutMs}ms`)
                );
            }, this.requestTimeoutMs);
            timer.unref();

            this.pendingRequests.set(nonce, { resolve, reject, timer });

            try {
                socket.write(encodeIpcFrame(DISCORD_IPC_OPCODE.FRAME, { cmd, args, nonce }));
            } catch (err) {
                this.pendingRequests.delete(nonce);
                clearTimeout(timer);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    private startHeartbeat(): void {
        this.clearHeartbeatTimers();
        if (this.heartbeatIntervalMs <= 0 || this.heartbeatTimeoutMs <= 0) {
            return;
        }

        this.heartbeatIntervalTimer = setInterval(() => {
            if (this.destroyed || !this.connected || !this.socket || this.socket.destroyed) {
                this.clearHeartbeatTimers();
                return;
            }
            if (this.pendingPongNonce !== null) {
                return;
            }

            const nonce = crypto.randomUUID();
            this.pendingPongNonce = nonce;
            this.heartbeatTimeoutTimer = setTimeout(() => {
                this.heartbeatTimeoutTimer = null;
                this.handleDisconnect(
                    new Error(`Discord IPC heartbeat timed out after ${this.heartbeatTimeoutMs}ms`),
                    false
                );
            }, this.heartbeatTimeoutMs);
            this.heartbeatTimeoutTimer.unref();

            try {
                this.socket.write(encodeIpcFrame(DISCORD_IPC_OPCODE.PING, nonce));
            } catch (err) {
                this.handleDisconnect(err instanceof Error ? err : new Error(String(err)), true);
            }
        }, this.heartbeatIntervalMs);
        this.heartbeatIntervalTimer.unref();
    }

    private handleDisconnect(err: Error | undefined, emitError: boolean): void {
        if (this.destroyed) return;
        const hadSession = this.connected || this.socket !== null;
        if (!hadSession && this.disconnectNotified) return;

        this.disconnectNotified = true;
        this.connected = false;
        this._connectedPipe = undefined;
        this.readBuffer = Buffer.alloc(0);

        this.clearHeartbeatTimers();
        this.clearHandshakeTimer();

        const sock = this.socket;
        this.socket = null;
        detachAndDestroySocket(sock);

        const disconnectError = err ?? new Error("Discord IPC socket closed");
        this.rejectPendingHandshake(disconnectError);
        this.rejectPendingRequests(disconnectError);

        if (emitError && err && this.listenerCount("error") > 0) {
            this.emit("error", err);
        }
        if (hadSession) {
            this.emit("disconnected");
        }
    }

    private clearHandshakeTimer(): void {
        if (this.handshakeTimer) {
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = null;
        }
    }

    private clearHandshakeState(): void {
        this.clearHandshakeTimer();
        this.handshakeResolve = null;
        this.handshakeReject = null;
    }

    private rejectPendingHandshake(err: Error): void {
        const reject = this.handshakeReject;
        this.clearHandshakeState();
        if (reject) {
            reject(err);
        }
    }

    private rejectPendingRequests(err: Error): void {
        for (const [nonce, pending] of this.pendingRequests.entries()) {
            this.pendingRequests.delete(nonce);
            clearTimeout(pending.timer);
            pending.reject(err);
        }
    }

    private clearHeartbeatTimers(): void {
        if (this.heartbeatIntervalTimer) {
            clearInterval(this.heartbeatIntervalTimer);
            this.heartbeatIntervalTimer = null;
        }
        if (this.heartbeatTimeoutTimer) {
            clearTimeout(this.heartbeatTimeoutTimer);
            this.heartbeatTimeoutTimer = null;
        }
        this.pendingPongNonce = null;
    }
}
