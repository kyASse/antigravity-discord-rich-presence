import net from "node:net";
import fs from "node:fs";
import type { HookPayload, IpcCommandPayload, IpcQueryPayload } from "./types.js";

export interface IpcResponseEnvelope<T = unknown> {
    ok: boolean;
    data?: T;
    error?: string;
}

/**
 * Returns the platform-specific IPC channel address.
 * On Windows: Named pipe (\\.\pipe\agy-discord-rpc)
 * On Unix/macOS: Domain socket (/tmp/agy-discord-rpc.sock)
 * Can be overridden via AGY_IPC_PATH or AGY_DISCORD_RPC_PIPE environment variables.
 */
export function getIpcAddress(): string {
    if (process.env.AGY_IPC_PATH) {
        return process.env.AGY_IPC_PATH;
    }
    if (process.env.AGY_DISCORD_RPC_PIPE) {
        return process.env.AGY_DISCORD_RPC_PIPE;
    }
    return process.platform === "win32"
        ? "\\\\.\\pipe\\agy-discord-rpc"
        : "/tmp/agy-discord-rpc.sock";
}

/**
 * Local IPC server listening for hook events dispatched from Antigravity CLI.
 */
export class IpcServer {
    public readonly path: string;
    public onMessage?: (payload: HookPayload) => void | Promise<void>;
    public onQuery?: (query: IpcQueryPayload) => Record<string, unknown> | Promise<Record<string, unknown>>;
    public onCommand?: (cmd: IpcCommandPayload) => boolean | Promise<boolean>;
    private server: net.Server | null = null;
    private readonly connections = new Set<net.Socket>();
    private _isListening = false;

    constructor(socketPath?: string) {
        this.path = socketPath || getIpcAddress();
    }

    public get isListening(): boolean {
        return this._isListening;
    }

    /**
     * Starts listening on the configured named pipe or Unix socket.
     */
    public async start(): Promise<void> {
        if (this._isListening) return;

        // Clean up stale Unix domain socket if it exists on disk
        if (process.platform !== "win32" && fs.existsSync(this.path)) {
            const active = await probeSocketActive(this.path, 50);
            if (active) {
                const err = new Error(`EADDRINUSE: address already in use ${this.path}`);
                (err as any).code = "EADDRINUSE";
                throw err;
            }
            try {
                fs.unlinkSync(this.path);
            } catch {
                // ignore
            }
        }

        return new Promise<void>((resolve, reject) => {
            const server = net.createServer((socket) => {
                this.connections.add(socket);

                let buffer = "";
                socket.on("data", async (chunk) => {
                    buffer += chunk.toString("utf-8");
                    const lines = buffer.split("\n");
                    buffer = lines.pop() ?? "";

                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (!trimmed) continue;
                        let parsed: unknown;
                        try {
                            parsed = JSON.parse(trimmed);
                        } catch {
                            if (!socket.destroyed) {
                                socket.write(JSON.stringify({ error: "invalid_json" }) + "\n");
                            }
                            continue;
                        }
                        try {
                            if (
                                parsed &&
                                typeof parsed === "object" &&
                                !Array.isArray(parsed) &&
                                typeof (parsed as Record<string, unknown>).__query === "string"
                            ) {
                                const queryName = (parsed as Record<string, unknown>).__query;
                                if (queryName === "status" && this.onQuery) {
                                    const data = await this.onQuery(parsed as IpcQueryPayload);
                                    if (!socket.destroyed) {
                                        socket.write(JSON.stringify({ ok: true, data }) + "\n");
                                    }
                                } else if (!socket.destroyed) {
                                    socket.write(JSON.stringify({ ok: false, error: "unsupported_query" }) + "\n");
                                }
                                continue;
                            }
                            if (
                                parsed &&
                                typeof parsed === "object" &&
                                !Array.isArray(parsed) &&
                                typeof (parsed as Record<string, unknown>).__command === "string"
                            ) {
                                const commandName = (parsed as Record<string, unknown>).__command;
                                if (commandName === "yield_to_sidecar" && this.onCommand) {
                                    const accepted = await this.onCommand(parsed as IpcCommandPayload);
                                    if (!socket.destroyed) {
                                        socket.write(JSON.stringify({ ok: Boolean(accepted) }) + "\n");
                                    }
                                } else if (!socket.destroyed) {
                                    socket.write(JSON.stringify({ ok: false, error: "unsupported_command" }) + "\n");
                                }
                                continue;
                            }
                            if (this.onMessage) {
                                await this.onMessage(parsed as HookPayload);
                            }
                            if (!socket.destroyed) {
                                socket.write(JSON.stringify({ ok: true }) + "\n");
                            }
                        } catch {
                            if (!socket.destroyed) {
                                socket.write(JSON.stringify({ ok: false, error: "internal_error" }) + "\n");
                            }
                        }
                    }
                });

                socket.on("error", () => {
                    this.connections.delete(socket);
                });

                socket.on("close", () => {
                    this.connections.delete(socket);
                });
            });

            server.once("error", (err) => {
                this._isListening = false;
                reject(err);
            });

            server.listen(this.path, () => {
                this._isListening = true;
                this.server = server;
                resolve();
            });
        });
    }

    /**
     * Closes all active connections and terminates the IPC server.
     */
    public async stop(): Promise<void> {
        if (!this.server && !this._isListening) return;

        for (const sock of this.connections) {
            try {
                sock.destroy();
            } catch {
                // ignore
            }
        }
        this.connections.clear();

        return new Promise<void>((resolve) => {
            if (!this.server) {
                this._isListening = false;
                resolve();
                return;
            }

            this.server.close(() => {
                this._isListening = false;
                this.server = null;
                if (process.platform !== "win32" && fs.existsSync(this.path)) {
                    try {
                        fs.unlinkSync(this.path);
                    } catch {
                        // ignore
                    }
                }
                resolve();
            });
        });
    }
}

/**
 * Sends a single HookPayload message to the local IPC server.
 * Returns true if successfully delivered and acknowledged, false if unreachable or error.
 */
export function sendIpcMessage(
    payload: HookPayload,
    timeoutMs: number = 1000,
    socketPath?: string
): Promise<boolean> {
    return new Promise((resolve) => {
        const targetPath = socketPath || getIpcAddress();
        let settled = false;

        let client: net.Socket;
        try {
            client = net.createConnection(targetPath);
        } catch {
            resolve(false);
            return;
        }

        const finish = (result: boolean) => {
            if (!settled) {
                settled = true;
                try {
                    client.destroy();
                } catch {
                    // ignore
                }
                resolve(result);
            }
        };

        client.setTimeout(timeoutMs);

        client.on("connect", () => {
            const data = JSON.stringify(payload) + "\n";
            client.write(data, "utf-8");
        });

        client.on("data", () => {
            finish(true);
        });

        client.on("end", () => {
            finish(true);
        });

        client.on("timeout", () => {
            finish(false);
        });

        client.on("error", () => {
            finish(false);
        });
    });
}

/**
 * Sends a JSON request payload over the local IPC channel and reads a single newline-delimited
 * JSON response envelope. Returns null if unreachable, timed out, closed early, or invalid JSON.
 */
export function sendIpcRequest<T = unknown>(
    payload: Record<string, unknown>,
    timeoutMs: number = 1000,
    socketPath?: string
): Promise<IpcResponseEnvelope<T> | null> {
    return new Promise((resolve) => {
        const targetPath = socketPath || getIpcAddress();
        let settled = false;
        let buffer = "";

        let client: net.Socket;
        try {
            client = net.createConnection(targetPath);
        } catch {
            resolve(null);
            return;
        }

        const finish = (result: IpcResponseEnvelope<T> | null) => {
            if (!settled) {
                settled = true;
                try {
                    client.setTimeout(0);
                } catch {
                    // ignore
                }
                client.removeAllListeners();
                client.on("error", () => {});
                try {
                    client.destroy();
                } catch {
                    // ignore
                }
                resolve(result);
            }
        };

        client.setTimeout(timeoutMs);

        client.on("connect", () => {
            try {
                client.write(JSON.stringify(payload) + "\n", "utf-8");
            } catch {
                finish(null);
            }
        });

        client.on("data", (chunk) => {
            buffer += chunk.toString("utf-8");
            const newlineIdx = buffer.indexOf("\n");
            if (newlineIdx === -1) {
                return;
            }
            const line = buffer.slice(0, newlineIdx).trim();
            if (!line) {
                finish(null);
                return;
            }
            try {
                const parsed = JSON.parse(line) as unknown;
                if (
                    parsed &&
                    typeof parsed === "object" &&
                    !Array.isArray(parsed) &&
                    typeof (parsed as Record<string, unknown>).ok === "boolean"
                ) {
                    finish(parsed as IpcResponseEnvelope<T>);
                } else {
                    finish(null);
                }
            } catch {
                finish(null);
            }
        });

        client.on("end", () => {
            finish(null);
        });

        client.on("timeout", () => {
            finish(null);
        });

        client.on("error", () => {
            finish(null);
        });

        client.on("close", () => {
            finish(null);
        });
    });
}

/**
 * Probes whether a named pipe or Unix domain socket is active and accepting connections.
 * Resolves true if connected, false on timeout, error, or if unreachable.
 * Ensures all timers and listeners are cleaned up and the socket destroyed.
 */
export function probeSocketActive(
    socketPath: string,
    timeoutMs: number = 50
): Promise<boolean> {
    return new Promise((resolve) => {
        let settled = false;
        let client: net.Socket | null = null;

        const finish = (result: boolean) => {
            if (!settled) {
                settled = true;
                if (client) {
                    try {
                        client.setTimeout(0);
                    } catch {
                        // ignore
                    }
                    client.removeAllListeners();
                    client.on("error", () => {});
                    try {
                        client.destroy();
                    } catch {
                        // ignore
                    }
                }
                resolve(result);
            }
        };

        try {
            client = net.createConnection(socketPath);
            client.setTimeout(timeoutMs);
            client.once("connect", () => finish(true));
            client.once("timeout", () => finish(false));
            client.once("error", () => finish(false));
            client.once("close", () => finish(false));
        } catch {
            finish(false);
        }
    });
}

