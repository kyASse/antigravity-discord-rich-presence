import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RpcDaemon } from "../src/daemon";
import { DaemonLogger } from "../src/logger";
import { DEFAULT_CONFIG, PresenceStatus, type ControlCenterStateSnapshot } from "../src/types";
import { WebUiServer, type WebUiServerHandler } from "../src/web-ui-server";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL_ASSETS_DIR = path.join(REPO_ROOT, "assets", "discord-rpc");
const EXPECTED_CSP =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";
const SAMPLE_WEBHOOK_TOKEN = "super_secret_webhook_token_987654321";
const SAMPLE_WEBHOOK_URL = `https://discord.com/api/webhooks/123456789012345678/${SAMPLE_WEBHOOK_TOKEN}`;

interface RawHttpResponse {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
    text: string;
}

function rawRequest(options: {
    port: number;
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    chunked?: boolean;
}): Promise<RawHttpResponse> {
    return new Promise((resolve, reject) => {
        const headers: Record<string, string> = { ...(options.headers ?? {}) };
        let payload: Buffer | undefined;
        if (options.body !== undefined) {
            payload = Buffer.isBuffer(options.body)
                ? options.body
                : Buffer.from(options.body, "utf8");
            if (options.chunked) {
                headers["Transfer-Encoding"] = "chunked";
            } else if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
                headers["Content-Length"] = String(payload.length);
            }
        }

        const req = http.request(
            {
                host: "127.0.0.1",
                port: options.port,
                method: options.method ?? "GET",
                path: options.path,
                headers
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => {
                    const body = Buffer.concat(chunks);
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body,
                        text: body.toString("utf8")
                    });
                });
            }
        );

        req.on("error", reject);

        if (payload !== undefined) {
            if (options.chunked) {
                const half = Math.ceil(payload.length / 2);
                req.write(payload.subarray(0, half));
                req.write(payload.subarray(half));
                req.end();
            } else {
                req.end(payload);
            }
        } else {
            req.end();
        }
    });
}

function assertBaseSecurityHeaders(headers: http.IncomingHttpHeaders): void {
    assert.equal(headers["cache-control"], "no-store");
    assert.equal(headers["x-content-type-options"], "nosniff");
    assert.equal(headers["referrer-policy"], "no-referrer");
}

function assertNoHomePathLeak(text: string, home: string, label: string): void {
    const lower = text.toLowerCase();
    const variants = new Set([
        home,
        home.replace(/\\/g, "/"),
        home.replace(/\//g, "\\"),
        JSON.stringify(home).slice(1, -1)
    ]);
    for (const variant of variants) {
        if (variant) {
            assert.ok(!lower.includes(variant.toLowerCase()), `${label} must not leak home path variant`);
        }
    }
}

function createMockSnapshot(overrides?: Partial<ControlCenterStateSnapshot>): ControlCenterStateSnapshot {
    return {
        daemon: {
            version: "2.0.0",
            pid: 4242,
            uptimeSeconds: 12,
            sidecarMode: true,
            discordConnected: true,
            reconnectAttempt: 0,
            ipcPath: "\\\\.\\pipe\\agy-test",
            logEnabled: true,
            webhookConfigured: true,
            connectedPipe: "discord-ipc-0",
            webUiEnabled: true,
            status: PresenceStatus.IDLE,
            activeWorkspaces: 1,
            activeSubagents: 0,
            effectivePrivacyProfile: "balanced"
        },
        preview: null,
        workspaces: [],
        globalConfig: { privacyProfile: "balanced" },
        effectiveConfig: { privacyProfile: "balanced", idleTimeoutSeconds: 300 },
        envOverriddenKeys: [],
        webhook: { configured: true, host: "discord.com" },
        webhookBreakers: [],
        ...overrides
    };
}

function createMockHandler(
    overrides?: Partial<WebUiServerHandler>
): { handler: WebUiServerHandler; calls: { lastLogLimit?: number; saved?: unknown } } {
    const calls: { lastLogLimit?: number; saved?: unknown } = {};
    const handler: WebUiServerHandler = {
        getControlCenterState: () => createMockSnapshot(),
        getRecentLogs: (limit) => {
            calls.lastLogLimit = limit;
            return { lines: ["[2026-12-24T00:00:00.000Z] [INFO] Started"], logEnabled: true };
        },
        saveConfigFromUi: (req) => {
            calls.saved = req;
            return { ok: true, state: createMockSnapshot() };
        },
        forceReconnect: async () => ({
            ok: true,
            discordConnected: true,
            connectedPipe: "discord-ipc-1"
        }),
        clearPresenceNow: async () => ({ ok: true }),
        testWebhookNow: async () => ({ ok: true, statusCode: 204 }),
        ...overrides
    };
    return { handler, calls };
}

function makeTempPipe(label: string): string {
    return process.platform === "win32"
        ? `\\\\.\\pipe\\agy-webui-${label}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 10000)}`
        : `/tmp/agy-webui-${label}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 10000)}.sock`;
}

describe("WebUiServer", () => {
    it("binds strictly to 127.0.0.1, validates port range, and supports idempotent start/stop", async () => {
        const { handler } = createMockHandler();
        assert.throws(
            () =>
                new WebUiServer({
                    port: -1,
                    version: "2.0.0",
                    assetsDir: REAL_ASSETS_DIR,
                    handler
                }),
            RangeError
        );
        assert.throws(
            () =>
                new WebUiServer({
                    port: 65536,
                    version: "2.0.0",
                    assetsDir: REAL_ASSETS_DIR,
                    handler
                }),
            RangeError
        );

        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: REAL_ASSETS_DIR,
            handler
        });
        assert.ok(server.csrfToken.length >= 32);
        assert.equal(server.port, null);

        const boundPort = await server.start();
        assert.ok(Number.isInteger(boundPort) && boundPort > 0 && boundPort <= 65535);
        assert.equal(server.port, boundPort);
        assert.equal(await server.start(), boundPort);

        const res = await rawRequest({
            port: boundPort,
            path: "/api/state",
            headers: { Host: `127.0.0.1:${boundPort}` }
        });
        assert.equal(res.status, 200);

        await server.stop();
        assert.equal(server.port, null);
        await server.stop();
    });

    it("serves GET / with CSP, security headers, version, and per-boot CSRF token", async () => {
        const { handler } = createMockHandler();
        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: REAL_ASSETS_DIR,
            handler
        });
        const port = await server.start();
        try {
            const res = await rawRequest({
                port,
                path: "/",
                headers: { Host: `localhost:${port}` }
            });
            assert.equal(res.status, 200);
            assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
            assert.equal(res.headers["content-security-policy"], EXPECTED_CSP);
            assertBaseSecurityHeaders(res.headers);
            assert.ok(res.text.includes(`<meta name="agy-csrf" content="${server.csrfToken}">`));
            assert.ok(res.text.includes("2.0.0"));
            assert.ok(!res.text.includes(SAMPLE_WEBHOOK_TOKEN));
        } finally {
            await server.stop();
        }
    });

    it("enforces Host, Origin, Sec-Fetch-Site, and constant-time CSRF guards", async () => {
        const { handler } = createMockHandler();
        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: REAL_ASSETS_DIR,
            handler
        });
        const port = await server.start();
        try {
            for (const badHost of ["evil.com", `127.0.0.1.evil.com:${port}`, `0.0.0.0:${port}`, `[::1]:${port}`]) {
                const res = await rawRequest({
                    port,
                    path: "/api/state",
                    headers: { Host: badHost }
                });
                assert.equal(res.status, 403, `Expected 403 for Host=${badHost}`);
                assertBaseSecurityHeaders(res.headers);
            }

            for (const badOrigin of [
                "http://evil.com",
                "https://attacker.example:8443",
                "http://127.0.0.1.evil.com",
                "http://[invalid"
            ]) {
                const res = await rawRequest({
                    port,
                    path: "/api/state",
                    headers: {
                        Host: `127.0.0.1:${port}`,
                        Origin: badOrigin
                    }
                });
                assert.equal(res.status, 403, `Expected 403 for Origin=${badOrigin}`);
                assertBaseSecurityHeaders(res.headers);
            }

            for (const okOrigin of [
                `http://127.0.0.1:${port}`,
                "https://localhost:3000",
                "plugin://antigravity-discord-presence",
                "vscode-webview://0123456789abcdef"
            ]) {
                const res = await rawRequest({
                    port,
                    path: "/api/state",
                    headers: {
                        Host: `127.0.0.1:${port}`,
                        Origin: okOrigin
                    }
                });
                assert.equal(res.status, 200, `Expected 200 for Origin=${okOrigin}`);
            }

            const crossSiteRes = await rawRequest({
                port,
                path: "/api/state",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "Sec-Fetch-Site": "Cross-Site"
                }
            });
            assert.equal(crossSiteRes.status, 403);
            assertBaseSecurityHeaders(crossSiteRes.headers);

            const sameOriginRes = await rawRequest({
                port,
                path: "/api/state",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "Sec-Fetch-Site": "same-origin"
                }
            });
            assert.equal(sameOriginRes.status, 200);

            for (const badToken of [
                undefined,
                "wrong-length",
                "a".repeat(server.csrfToken.length)
            ]) {
                const headers: Record<string, string> = {
                    Host: `127.0.0.1:${port}`,
                    "Content-Type": "application/json"
                };
                if (badToken !== undefined) {
                    headers["X-Agy-Csrf-Token"] = badToken;
                }
                const res = await rawRequest({
                    port,
                    method: "POST",
                    path: "/api/actions/clear",
                    headers,
                    body: "{}"
                });
                assert.equal(res.status, 403);
                assertBaseSecurityHeaders(res.headers);
            }
        } finally {
            await server.stop();
        }
    });

    it("serves valid PNG assets and rejects path traversal, invalid names, and symlinks/hardlinks", async () => {
        const tmpAssets = fs.mkdtempSync(path.join(os.tmpdir(), "agy-webui-assets-"));
        const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-webui-outside-"));
        const outsideFile = path.join(outsideDir, "secret.png");
        fs.writeFileSync(outsideFile, Buffer.from("SECRET_OUTSIDE_DATA"));
        const validPngPath = path.join(tmpAssets, "ok_icon.png");
        fs.writeFileSync(validPngPath, fs.readFileSync(path.join(REAL_ASSETS_DIR, "antigravity.png")));

        const hardlinkPath = path.join(tmpAssets, "linked_icon.png");
        fs.linkSync(outsideFile, hardlinkPath);

        let symlinkCreated = false;
        const symlinkPath = path.join(tmpAssets, "sym_icon.png");
        try {
            fs.symlinkSync(outsideFile, symlinkPath);
            symlinkCreated = true;
        } catch {
            // Unprivileged Windows environments may reject file symlink creation with EPERM
        }

        const { handler } = createMockHandler();
        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: tmpAssets,
            handler
        });
        const port = await server.start();
        try {
            const okRes = await rawRequest({
                port,
                path: "/assets/ok_icon.png",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(okRes.status, 200);
            assert.equal(okRes.headers["content-type"], "image/png");
            assertBaseSecurityHeaders(okRes.headers);
            assert.deepEqual(okRes.body, fs.readFileSync(validPngPath));

            const missingRes = await rawRequest({
                port,
                path: "/assets/missing_icon.png",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(missingRes.status, 404);

            for (const badPath of [
                "/assets/../package.json",
                "/assets/%2e%2e%2fpackage.json",
                "/assets/..%2fok_icon.png",
                "/assets/..%5cok_icon.png",
                "/assets/sub/ok_icon.png",
                "/assets/ok_icon.svg",
                "/assets/UPPER.png",
                "/assets/ok_icon.png%00.txt",
                "/assets/"
            ]) {
                const res = await rawRequest({
                    port,
                    path: badPath,
                    headers: { Host: `127.0.0.1:${port}` }
                });
                assert.equal(res.status, 400, `Expected 400 for ${badPath}`);
                assertBaseSecurityHeaders(res.headers);
            }

            const hardlinkRes = await rawRequest({
                port,
                path: "/assets/linked_icon.png",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(hardlinkRes.status, 404);
            assert.ok(!hardlinkRes.text.includes("SECRET_OUTSIDE_DATA"));

            if (symlinkCreated) {
                const symRes = await rawRequest({
                    port,
                    path: "/assets/sym_icon.png",
                    headers: { Host: `127.0.0.1:${port}` }
                });
                assert.equal(symRes.status, 404);
                assert.ok(!symRes.text.includes("SECRET_OUTSIDE_DATA"));
            }
        } finally {
            await server.stop();
            fs.rmSync(tmpAssets, { recursive: true, force: true });
            fs.rmSync(outsideDir, { recursive: true, force: true });
        }
    });

    it("sanitizes ipcPath, connectedPipe, webhookUrl, and log lines over HTTP", async () => {
        const home = os.homedir();
        const customIpcPath = path.join(home, ".gemini", "custom-agy.sock");
        const customPipe = `${path.join(home, "discord-pipe")}?token=${SAMPLE_WEBHOOK_TOKEN}`;
        const { handler } = createMockHandler({
            getControlCenterState: () =>
                createMockSnapshot({
                    daemon: {
                        ...createMockSnapshot().daemon,
                        ipcPath: customIpcPath,
                        connectedPipe: customPipe
                    },
                    globalConfig: {
                        privacyProfile: "balanced",
                        webhookUrl: SAMPLE_WEBHOOK_URL
                    },
                    effectiveConfig: {
                        privacyProfile: "balanced",
                        webhookUrl: SAMPLE_WEBHOOK_URL
                    }
                }),
            getRecentLogs: () => ({
                lines: [`[2026-12-24T00:00:00.000Z] [INFO] path=${customIpcPath} url=${SAMPLE_WEBHOOK_URL}`],
                logEnabled: true
            }),
            forceReconnect: async () => ({
                ok: true,
                discordConnected: true,
                connectedPipe: customPipe
            })
        });

        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: REAL_ASSETS_DIR,
            handler
        });
        const port = await server.start();
        try {
            const stateRes = await rawRequest({
                port,
                path: "/api/state",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(stateRes.status, 200);
            assertBaseSecurityHeaders(stateRes.headers);
            assertNoHomePathLeak(stateRes.text, home, "/api/state");
            assert.ok(!stateRes.text.includes(SAMPLE_WEBHOOK_TOKEN), "webhook token must not leak in /api/state");
            const stateJson = JSON.parse(stateRes.text) as ControlCenterStateSnapshot;
            assert.ok(stateJson.daemon.ipcPath.includes("<USER_HOME>"));
            assert.ok(stateJson.daemon.connectedPipe?.includes("<USER_HOME>"));
            assert.equal("webhookUrl" in stateJson.globalConfig, false);
            assert.equal("webhookUrl" in stateJson.effectiveConfig, false);

            const logsRes = await rawRequest({
                port,
                path: "/api/logs",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(logsRes.status, 200);
            assertNoHomePathLeak(logsRes.text, home, "/api/logs");
            assert.ok(!logsRes.text.includes(SAMPLE_WEBHOOK_TOKEN), "webhook token must not leak in /api/logs");

            const reconnectRes = await rawRequest({
                port,
                method: "POST",
                path: "/api/actions/reconnect",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "X-Agy-Csrf-Token": server.csrfToken
                }
            });
            assert.equal(reconnectRes.status, 200);
            assertNoHomePathLeak(reconnectRes.text, home, "/api/actions/reconnect");
            assert.ok(!reconnectRes.text.includes(SAMPLE_WEBHOOK_TOKEN));
        } finally {
            await server.stop();
        }
    });

    it("redacts workspaces[].displayPath, daemon/preview details & state, workspaceOverrides.webhookUrl, and POST /api/config errors defensively", async () => {
        const home = os.homedir();
        const rawWorkspacePath = path.join(home, "secret-projects", "private-repo");
        const { handler } = createMockHandler({
            getControlCenterState: () =>
                createMockSnapshot({
                    daemon: {
                        ...createMockSnapshot().daemon,
                        currentDetails: `Editing ${rawWorkspacePath} with ${SAMPLE_WEBHOOK_URL}`,
                        currentState: `Home ${rawWorkspacePath} token=${SAMPLE_WEBHOOK_TOKEN}`
                    },
                    preview: {
                        details: `Running in ${rawWorkspacePath} (${SAMPLE_WEBHOOK_URL})`,
                        state: `Project ${rawWorkspacePath} Bearer ${SAMPLE_WEBHOOK_TOKEN}`,
                        startTimestamp: 1700000000
                    },
                    workspaces: [
                        {
                            key: "ws_0123456789abcdef",
                            name: "private-repo",
                            displayPath: `${rawWorkspacePath}?secret=${SAMPLE_WEBHOOK_TOKEN}`,
                            status: PresenceStatus.THINKING,
                            activeSubagents: 0,
                            effectivePrivacyProfile: "balanced",
                            hasWorkspaceConfig: true,
                            workspaceOverrides: {
                                privacyProfile: "balanced",
                                webhookUrl: SAMPLE_WEBHOOK_URL
                            },
                            gitBreaker: { open: false, failCount: 0, remainingMs: 0 }
                        }
                    ]
                }),
            saveConfigFromUi: () => ({
                ok: false,
                status: 400,
                error: `Failed at ${rawWorkspacePath} using ${SAMPLE_WEBHOOK_URL}`
            })
        });

        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: REAL_ASSETS_DIR,
            handler
        });
        const port = await server.start();
        try {
            const stateRes = await rawRequest({
                port,
                path: "/api/state",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(stateRes.status, 200);
            assertNoHomePathLeak(stateRes.text, home, "/api/state defense-in-depth");
            assert.equal(stateRes.text.includes(SAMPLE_WEBHOOK_TOKEN), false);
            const stateJson = JSON.parse(stateRes.text) as ControlCenterStateSnapshot;
            assert.ok(stateJson.daemon.currentDetails?.includes("<USER_HOME>"));
            assert.ok(stateJson.daemon.currentState?.includes("<USER_HOME>"));
            assert.ok(stateJson.preview?.details?.includes("<USER_HOME>"));
            assert.ok(stateJson.preview?.state?.includes("<USER_HOME>"));
            assert.ok(stateJson.workspaces[0].displayPath.includes("<USER_HOME>"));
            assert.equal("webhookUrl" in stateJson.workspaces[0].workspaceOverrides, false);
            assert.equal(stateJson.workspaces[0].workspaceOverrides.privacyProfile, "balanced");

            const saveErrRes = await rawRequest({
                port,
                method: "POST",
                path: "/api/config",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "X-Agy-Csrf-Token": server.csrfToken,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({ scope: "global", updates: { privacyProfile: "stealth" } })
            });
            assert.equal(saveErrRes.status, 400);
            assertNoHomePathLeak(saveErrRes.text, home, "POST /api/config error");
            assert.equal(saveErrRes.text.includes(SAMPLE_WEBHOOK_TOKEN), false);
            assert.ok(saveErrRes.text.includes("<USER_HOME>"));
        } finally {
            await server.stop();
        }
    });

    it("clamps /api/logs?limit=N to 1..200 with default 100", async () => {
        const { handler, calls } = createMockHandler();
        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: REAL_ASSETS_DIR,
            handler
        });
        const port = await server.start();
        try {
            const cases: Array<[string, number]> = [
                ["/api/logs", 100],
                ["/api/logs?limit=abc", 100],
                ["/api/logs?limit=25", 25],
                ["/api/logs?limit=0", 1],
                ["/api/logs?limit=-10", 1],
                ["/api/logs?limit=999", 200]
            ];
            for (const [reqPath, expected] of cases) {
                const res = await rawRequest({
                    port,
                    path: reqPath,
                    headers: { Host: `127.0.0.1:${port}` }
                });
                assert.equal(res.status, 200);
                assert.equal(calls.lastLogLimit, expected, `Expected limit=${expected} for ${reqPath}`);
            }
        } finally {
            await server.stop();
        }
    });

    it("enforces Content-Type, 16 KB body cap, JSON object validation, and handler status on POST routes", async () => {
        const { handler } = createMockHandler({
            saveConfigFromUi: (req) => {
                if (req.scope === "workspace" && req.workspaceKey === "unknown") {
                    return { ok: false, status: 400, error: "Unknown or inactive workspace key." };
                }
                return { ok: true, state: createMockSnapshot() };
            }
        });
        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: REAL_ASSETS_DIR,
            handler
        });
        const port = await server.start();
        const postHeaders = {
            Host: `127.0.0.1:${port}`,
            "X-Agy-Csrf-Token": server.csrfToken,
            "Content-Type": "application/json; charset=utf-8"
        };
        try {
            const badCt = await rawRequest({
                port,
                method: "POST",
                path: "/api/config",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "X-Agy-Csrf-Token": server.csrfToken,
                    "Content-Type": "text/plain"
                },
                body: JSON.stringify({ scope: "global", updates: {} })
            });
            assert.equal(badCt.status, 415);

            const oversized = JSON.stringify({
                scope: "global",
                updates: { customButtonLabel: "a".repeat(17_000) }
            });
            const tooLargeRes = await rawRequest({
                port,
                method: "POST",
                path: "/api/config",
                headers: postHeaders,
                body: oversized
            });
            assert.equal(tooLargeRes.status, 413);
            assertBaseSecurityHeaders(tooLargeRes.headers);

            const tooLargeChunked = await rawRequest({
                port,
                method: "POST",
                path: "/api/config",
                headers: postHeaders,
                body: oversized,
                chunked: true
            });
            assert.equal(tooLargeChunked.status, 413);

            const baseJson = JSON.stringify({ scope: "global", updates: {} });
            const exactLimitBody = baseJson + " ".repeat(16_384 - Buffer.byteLength(baseJson, "utf8"));
            assert.equal(Buffer.byteLength(exactLimitBody, "utf8"), 16_384);
            const exactRes = await rawRequest({
                port,
                method: "POST",
                path: "/api/config",
                headers: postHeaders,
                body: exactLimitBody
            });
            assert.equal(exactRes.status, 200);

            for (const badBody of ["", "{invalid", "[]", '"str"', "null", "42"]) {
                const res = await rawRequest({
                    port,
                    method: "POST",
                    path: "/api/config",
                    headers: postHeaders,
                    body: badBody
                });
                assert.equal(res.status, 400, `Expected 400 for body=${badBody}`);
            }

            const errRes = await rawRequest({
                port,
                method: "POST",
                path: "/api/config",
                headers: postHeaders,
                body: JSON.stringify({
                    scope: "workspace",
                    workspaceKey: "unknown",
                    updates: { privacyProfile: "stealth" }
                })
            });
            assert.equal(errRes.status, 400);
            assert.deepEqual(JSON.parse(errRes.text), {
                ok: false,
                error: "Unknown or inactive workspace key."
            });

            const actionOversized = await rawRequest({
                port,
                method: "POST",
                path: "/api/actions/clear",
                headers: postHeaders,
                body: "x".repeat(16_385)
            });
            assert.equal(actionOversized.status, 413);

            const clearEmpty = await rawRequest({
                port,
                method: "POST",
                path: "/api/actions/clear",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "X-Agy-Csrf-Token": server.csrfToken
                }
            });
            assert.equal(clearEmpty.status, 200);
            assert.deepEqual(JSON.parse(clearEmpty.text), { ok: true });

            const webhookRes = await rawRequest({
                port,
                method: "POST",
                path: "/api/actions/test-webhook",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "X-Agy-Csrf-Token": server.csrfToken
                }
            });
            assert.equal(webhookRes.status, 200);
            assert.deepEqual(JSON.parse(webhookRes.text), { ok: true, statusCode: 204 });
        } finally {
            await server.stop();
        }
    });

    it("handles abrupt client resets during oversized 413 Content-Length and chunked POSTs without crashing", async () => {
        const { handler } = createMockHandler();
        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: REAL_ASSETS_DIR,
            handler
        });
        const port = await server.start();
        const uncaught: unknown[] = [];
        const onUncaught = (err: unknown) => uncaught.push(err);
        process.on("uncaughtException", onUncaught);

        try {
            // Fast path: declared Content-Length > 16 KB, client sends partial body and resets socket
            await new Promise<void>((resolve, reject) => {
                const socket = net.connect(port, "127.0.0.1");
                socket.on("error", () => resolve());
                socket.on("connect", () => {
                    socket.write(
                        [
                            "POST /api/config HTTP/1.1",
                            `Host: 127.0.0.1:${port}`,
                            `X-Agy-Csrf-Token: ${server.csrfToken}`,
                            "Content-Type: application/json",
                            "Content-Length: 65536",
                            "",
                            '{"scope":"global","updates":{"x":"' + "a".repeat(1024)
                        ].join("\r\n")
                    );
                    setTimeout(() => {
                        socket.resetAndDestroy();
                        resolve();
                    }, 15);
                });
                socket.on("timeout", () => reject(new Error("socket timeout")));
            });

            // Streaming overflow path: chunked POST exceeds 16 KB mid-stream without terminator, client resets socket
            await new Promise<void>((resolve, reject) => {
                const socket = net.connect(port, "127.0.0.1");
                const chunkData = Buffer.from("b".repeat(20_000), "utf8");
                socket.on("error", () => resolve());
                socket.on("connect", () => {
                    socket.write(
                        [
                            "POST /api/config HTTP/1.1",
                            `Host: 127.0.0.1:${port}`,
                            `X-Agy-Csrf-Token: ${server.csrfToken}`,
                            "Content-Type: application/json",
                            "Transfer-Encoding: chunked",
                            "",
                            `${chunkData.length.toString(16)}\r\n`
                        ].join("\r\n")
                    );
                    socket.write(chunkData);
                    socket.write("\r\n");
                    setTimeout(() => {
                        socket.resetAndDestroy();
                        resolve();
                    }, 15);
                });
                socket.on("timeout", () => reject(new Error("socket timeout")));
            });

            await new Promise((resolve) => setTimeout(resolve, 40));
            assert.deepEqual(uncaught, []);

            // Server must remain alive and healthy after both aborted 413 uploads
            const healthRes = await rawRequest({
                port,
                path: "/api/state",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(healthRes.status, 200);
        } finally {
            process.removeListener("uncaughtException", onUncaught);
            await server.stop();
        }
    });

    it("returns 404 for unknown routes and 405 for unsupported methods on known routes", async () => {
        const { handler } = createMockHandler();
        const server = new WebUiServer({
            port: 0,
            version: "2.0.0",
            assetsDir: REAL_ASSETS_DIR,
            handler
        });
        const port = await server.start();
        try {
            const notFound = await rawRequest({
                port,
                path: "/api/does-not-exist",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(notFound.status, 404);
            assert.deepEqual(JSON.parse(notFound.text), { ok: false, error: "not_found" });

            const methodCases: Array<[string, string]> = [
                ["DELETE", "/"],
                ["POST", "/api/state"],
                ["GET", "/api/config"],
                ["POST", "/assets/antigravity.png"],
                ["GET", "/api/actions/reconnect"],
                ["GET", "/api/actions/clear"],
                ["GET", "/api/actions/test-webhook"]
            ];
            for (const [method, reqPath] of methodCases) {
                const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
                if (method === "POST") {
                    headers["X-Agy-Csrf-Token"] = server.csrfToken;
                }
                const res = await rawRequest({ port, method, path: reqPath, headers });
                assert.equal(res.status, 405, `Expected 405 for ${method} ${reqPath}`);
                assert.deepEqual(JSON.parse(res.text), { ok: false, error: "method_not_allowed" });
            }
        } finally {
            await server.stop();
        }
    });
});

describe("RpcDaemon Web UI integration", () => {
    it("starts and stops WebUiServer with explicit webUiPort: 0, blocks disallowed writes, and never leaks secrets or home path", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-webui-"));
        const workspaceDir = path.join(tmpRoot, "my-workspace");
        fs.mkdirSync(workspaceDir, { recursive: true });
        const globalConfigPath = path.join(tmpRoot, "global-config.json");
        fs.writeFileSync(
            globalConfigPath,
            JSON.stringify({ webhookUrl: SAMPLE_WEBHOOK_URL, logEnabled: true }),
            "utf8"
        );
        const logFile = path.join(tmpRoot, "daemon.log");
        const logger = new DaemonLogger({ logFile, silent: false });
        const mockRpcClient = {
            connectedPipe: "discord-ipc-0",
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async () => {},
                clearActivity: async () => {}
            }
        };

        const daemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: makeTempPipe("int"),
            globalConfigPath,
            globalConfig: { webhookUrl: SAMPLE_WEBHOOK_URL, logEnabled: true },
            logger,
            env: {},
            webUiPort: 0,
            enableHostConfigCheck: false,
            rpcClient: mockRpcClient,
            webhookFetch: (async () => ({ ok: true, status: 204 })) as unknown as typeof fetch,
            version: "2.0.0"
        });

        await daemon.start();
        try {
            const status = daemon.getStatusSnapshot();
            assert.equal(status.webUiEnabled, true);
            const port = daemon.boundWebUiPort;
            assert.ok(port !== null && port > 0 && port <= 65535);

            await daemon.handlePayload({
                event: "PreInvocation",
                conversationId: "conv-webui-1",
                cwd: workspaceDir
            });

            const home = os.homedir();
            const htmlRes = await rawRequest({
                port: port!,
                path: "/",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(htmlRes.status, 200);
            assert.ok(!htmlRes.text.includes(SAMPLE_WEBHOOK_TOKEN));
            assert.ok(!htmlRes.text.includes(home));

            const tokenMatch = /<meta name="agy-csrf" content="([^"]+)">/.exec(htmlRes.text);
            assert.ok(tokenMatch && tokenMatch[1].length >= 32, "Expected CSRF token in HTML meta tag");
            const csrfToken = tokenMatch[1];

            const stateRes = await rawRequest({
                port: port!,
                path: "/api/state",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(stateRes.status, 200);
            assert.ok(!stateRes.text.includes(SAMPLE_WEBHOOK_TOKEN));
            assertNoHomePathLeak(stateRes.text, home, "daemon /api/state");
            const stateJson = JSON.parse(stateRes.text) as ControlCenterStateSnapshot;
            assert.deepEqual(stateJson.webhook, { configured: true, host: "discord.com" });
            assert.equal(stateJson.workspaces.length, 1);
            const wsKey = stateJson.workspaces[0].key;
            assert.match(wsKey, /^ws_[0-9a-f]{16}$/);
            assert.equal(wsKey.toLowerCase().includes("my-workspace"), false);
            assert.equal(wsKey.includes("/"), false);
            assert.equal(wsKey.includes("\\"), false);

            const assetRes = await rawRequest({
                port: port!,
                path: "/assets/antigravity.png",
                headers: { Host: `127.0.0.1:${port}` }
            });
            assert.equal(assetRes.status, 200);
            assert.equal(assetRes.headers["content-type"], "image/png");

            const postHeaders = {
                Host: `127.0.0.1:${port}`,
                "X-Agy-Csrf-Token": csrfToken,
                "Content-Type": "application/json"
            };

            const unknownWs = await rawRequest({
                port: port!,
                method: "POST",
                path: "/api/config",
                headers: postHeaders,
                body: JSON.stringify({
                    scope: "workspace",
                    workspaceKey: "nonexistent-workspace-key",
                    updates: { privacyProfile: "stealth" }
                })
            });
            assert.equal(unknownWs.status, 400);

            for (const forbiddenKey of ["webhookUrl", "logEnabled"] as const) {
                const res = await rawRequest({
                    port: port!,
                    method: "POST",
                    path: "/api/config",
                    headers: postHeaders,
                    body: JSON.stringify({
                        scope: "workspace",
                        workspaceKey: wsKey,
                        updates: {
                            [forbiddenKey]: forbiddenKey === "webhookUrl" ? SAMPLE_WEBHOOK_URL : false
                        }
                    })
                });
                assert.equal(res.status, 400, `Expected 400 for workspace ${forbiddenKey}`);
            }

            const saveOk = await rawRequest({
                port: port!,
                method: "POST",
                path: "/api/config",
                headers: postHeaders,
                body: JSON.stringify({
                    scope: "global",
                    updates: { privacyProfile: "stealth" }
                })
            });
            assert.equal(saveOk.status, 200);
            assert.ok(!saveOk.text.includes(SAMPLE_WEBHOOK_TOKEN));
            assertNoHomePathLeak(saveOk.text, home, "daemon POST /api/config");
            const persisted = JSON.parse(fs.readFileSync(globalConfigPath, "utf8")) as {
                privacyProfile?: string;
            };
            assert.equal(persisted.privacyProfile, "stealth");

            const testHook = await rawRequest({
                port: port!,
                method: "POST",
                path: "/api/actions/test-webhook",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "X-Agy-Csrf-Token": csrfToken
                }
            });
            assert.equal(testHook.status, 200);
            assert.deepEqual(JSON.parse(testHook.text), { ok: true, statusCode: 204 });

            const clearRes = await rawRequest({
                port: port!,
                method: "POST",
                path: "/api/actions/clear",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "X-Agy-Csrf-Token": csrfToken
                }
            });
            assert.equal(clearRes.status, 200);

            const reconnectRes = await rawRequest({
                port: port!,
                method: "POST",
                path: "/api/actions/reconnect",
                headers: {
                    Host: `127.0.0.1:${port}`,
                    "X-Agy-Csrf-Token": csrfToken
                }
            });
            assert.equal(reconnectRes.status, 200);

            await daemon.stop();
            assert.equal(daemon.getStatusSnapshot().webUiEnabled, false);
            assert.equal(daemon.boundWebUiPort, null);

            await assert.rejects(() =>
                rawRequest({
                    port: port!,
                    path: "/api/state",
                    headers: { Host: `127.0.0.1:${port}` }
                })
            );
        } finally {
            await daemon.stop();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it("does not start WebUiServer when webUiPort is omitted, and survives port listen conflicts without crashing Discord RPC", async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-webui-err-"));
        const logger = new DaemonLogger({ logFile: path.join(tmpRoot, "daemon.log"), silent: false });
        const blocker = http.createServer((_req, res) => res.end("busy"));
        await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
        const busyPort = (blocker.address() as { port: number }).port;

        const mockRpcClient = {
            connectedPipe: "discord-ipc-0",
            login: async () => {},
            destroy: async () => {},
            user: {
                setActivity: async () => {},
                clearActivity: async () => {}
            }
        };

        const noWebDaemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: makeTempPipe("noweb"),
            env: {},
            enableHostConfigCheck: false,
            rpcClient: mockRpcClient
        });

        const conflictDaemon = new RpcDaemon(DEFAULT_CONFIG, {
            ipcPath: makeTempPipe("conflict"),
            env: {},
            logger,
            sidecarMode: true,
            webUiPort: busyPort,
            enableHostConfigCheck: false,
            rpcClient: mockRpcClient
        });

        try {
            await noWebDaemon.start();
            assert.equal(noWebDaemon.getStatusSnapshot().webUiEnabled, false);
            assert.equal(noWebDaemon.boundWebUiPort, null);
            await noWebDaemon.stop();

            await conflictDaemon.start();
            assert.equal(conflictDaemon.isConnected, true);
            assert.equal(conflictDaemon.getStatusSnapshot().webUiEnabled, false);
            assert.equal(conflictDaemon.boundWebUiPort, null);
            const logs = conflictDaemon.getRecentLogs(50).lines.join("\n");
            assert.match(logs, /Failed to start Control Center Web UI/i);
        } finally {
            await noWebDaemon.stop();
            await conflictDaemon.stop();
            await new Promise<void>((resolve) => blocker.close(() => resolve()));
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
