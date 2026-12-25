import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { assertNoSymlinkInChainSync } from "./fs-atomic.js";
import { sanitizeHomeDirPaths, sanitizeSecretText } from "./sanitizer.js";
import type { ConfigSaveRequest, ControlCenterStateSnapshot } from "./types.js";
import { renderControlCenterHtml } from "./web-ui-html.js";
import type { WebhookDeliveryResult } from "./webhook.js";

const LOOPBACK_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 16_384;
const DEFAULT_LOG_LIMIT = 100;
const MIN_LOG_LIMIT = 1;
const MAX_LOG_LIMIT = 200;

const ALLOWED_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
const ASSET_NAME_RE = /^[a-z0-9_]+\.png$/;
const CSRF_HEADER = "x-agy-csrf-token";
const HTML_CSP =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";

export interface WebUiServerHandler {
    getControlCenterState: () => ControlCenterStateSnapshot;
    getRecentLogs: (limit?: number) => { lines: string[]; logEnabled: boolean };
    saveConfigFromUi: (
        req: ConfigSaveRequest
    ) => { ok: true; state: ControlCenterStateSnapshot } | { ok: false; status: number; error: string };
    forceReconnect: () => Promise<{ ok: boolean; discordConnected: boolean; connectedPipe?: string }>;
    clearPresenceNow: () => Promise<{ ok: boolean }>;
    testWebhookNow: () => Promise<WebhookDeliveryResult>;
}

export interface WebUiServerOptions {
    port: number;
    version: string;
    assetsDir: string;
    handler: WebUiServerHandler;
    csrfToken?: string;
    onWarning?: (msg: string) => void;
}

type BodyReadResult =
    | { ok: true; body: Buffer }
    | { ok: false; status: 400 | 413; error: string };

const noop = (): void => {};

function redactText(value: string): string {
    return sanitizeHomeDirPaths(sanitizeSecretText(value));
}

function stripWebhookUrl<T extends Record<string, unknown>>(obj: T): T {
    if (!("webhookUrl" in obj)) {
        return obj;
    }
    const copy = { ...obj };
    delete copy.webhookUrl;
    return copy;
}

function sanitizeControlCenterSnapshot(
    snapshot: ControlCenterStateSnapshot
): ControlCenterStateSnapshot {
    const daemon = {
        ...snapshot.daemon,
        ipcPath: redactText(snapshot.daemon.ipcPath),
        ...(snapshot.daemon.connectedPipe !== undefined
            ? { connectedPipe: redactText(snapshot.daemon.connectedPipe) }
            : {}),
        ...(snapshot.daemon.currentDetails !== undefined
            ? { currentDetails: redactText(snapshot.daemon.currentDetails) }
            : {}),
        ...(snapshot.daemon.currentState !== undefined
            ? { currentState: redactText(snapshot.daemon.currentState) }
            : {})
    };
    const preview = snapshot.preview
        ? {
              ...snapshot.preview,
              ...(snapshot.preview.details !== undefined
                  ? { details: redactText(snapshot.preview.details) }
                  : {}),
              ...(snapshot.preview.state !== undefined
                  ? { state: redactText(snapshot.preview.state) }
                  : {})
          }
        : null;
    const workspaces = Array.isArray(snapshot.workspaces)
        ? snapshot.workspaces.map((ws) => ({
              ...ws,
              displayPath: redactText(ws.displayPath),
              workspaceOverrides: stripWebhookUrl(ws.workspaceOverrides ?? {})
          }))
        : snapshot.workspaces;
    return {
        ...snapshot,
        daemon,
        preview,
        workspaces,
        globalConfig: stripWebhookUrl(snapshot.globalConfig),
        effectiveConfig: stripWebhookUrl(snapshot.effectiveConfig)
    };
}

function parseLogLimit(rawSearch: string): number {
    const query = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
    if (!query) {
        return DEFAULT_LOG_LIMIT;
    }
    const params = new URLSearchParams(query);
    const rawLimit = params.get("limit");
    if (rawLimit === null || rawLimit.trim() === "") {
        return DEFAULT_LOG_LIMIT;
    }
    const parsed = Number.parseInt(rawLimit, 10);
    if (!Number.isFinite(parsed)) {
        return DEFAULT_LOG_LIMIT;
    }
    return Math.min(MAX_LOG_LIMIT, Math.max(MIN_LOG_LIMIT, parsed));
}

function getMediaType(contentTypeHeader: string | string[] | undefined): string {
    if (typeof contentTypeHeader !== "string") {
        return "";
    }
    return contentTypeHeader.split(";", 1)[0].trim().toLowerCase();
}

function splitRequestUrl(rawUrl: string): { rawPath: string; rawSearch: string } {
    const queryIdx = rawUrl.indexOf("?");
    const hashIdx = rawUrl.indexOf("#");
    const cutIdx =
        queryIdx === -1 ? hashIdx : hashIdx === -1 ? queryIdx : Math.min(queryIdx, hashIdx);
    const rawPath = cutIdx === -1 ? rawUrl : rawUrl.slice(0, cutIdx);
    const rawSearch =
        queryIdx === -1
            ? ""
            : rawUrl.slice(queryIdx, hashIdx === -1 ? undefined : hashIdx);
    return { rawPath, rawSearch };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Loopback-only HTTP server powering the Antigravity Discord Rich Presence Control Center.
 * Binds strictly to 127.0.0.1 and enforces Host, Origin, Sec-Fetch-Site, CSRF, CSP,
 * body-size, and asset path-traversal defenses on every request.
 */
export class WebUiServer {
    public readonly csrfToken: string;

    private readonly requestedPort: number;
    private readonly version: string;
    private readonly assetsDir: string;
    private readonly handler: WebUiServerHandler;
    private readonly onWarning?: (msg: string) => void;

    private server: http.Server | null = null;
    private boundPort: number | null = null;

    constructor(options: WebUiServerOptions) {
        if (
            !Number.isInteger(options.port) ||
            options.port < 0 ||
            options.port > 65535
        ) {
            throw new RangeError(`Invalid Web UI port: ${String(options.port)}`);
        }
        this.requestedPort = options.port;
        this.version = options.version;
        this.assetsDir = path.resolve(options.assetsDir);
        this.handler = options.handler;
        this.onWarning = options.onWarning;
        this.csrfToken =
            typeof options.csrfToken === "string" && options.csrfToken.length > 0
                ? options.csrfToken
                : crypto.randomBytes(32).toString("hex");
    }

    public get port(): number | null {
        return this.boundPort;
    }

    public async start(): Promise<number> {
        if (this.server && this.boundPort !== null) {
            return this.boundPort;
        }

        const server = http.createServer((req, res) => {
            void this.handleRequest(req, res).catch((err) => {
                const detail = err instanceof Error ? err.message : String(err ?? "unknown error");
                this.onWarning?.(`Web UI request error: ${redactText(detail)}`);
                if (!res.headersSent) {
                    this.applyBaseHeaders(res);
                    this.sendJson(res, 500, { ok: false, error: "internal_error" });
                } else if (!res.writableEnded) {
                    res.end();
                }
            });
        });

        await new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => {
                server.removeListener("listening", onListening);
                reject(err);
            };
            const onListening = () => {
                server.removeListener("error", onError);
                resolve();
            };
            server.once("error", onError);
            server.once("listening", onListening);
            server.listen(this.requestedPort, LOOPBACK_HOST);
        });

        const address = server.address() as net.AddressInfo | null;
        if (!address || typeof address !== "object" || typeof address.port !== "number") {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            throw new Error("Failed to determine bound Web UI loopback port");
        }

        server.on("error", (err) => {
            this.onWarning?.(`Web UI server error: ${redactText(err.message)}`);
        });

        this.server = server;
        this.boundPort = address.port;
        return address.port;
    }

    public async stop(): Promise<void> {
        const server = this.server;
        this.server = null;
        this.boundPort = null;
        if (!server) {
            return;
        }

        await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
        });
    }

    private applyBaseHeaders(res: http.ServerResponse): void {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
    }

    private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
        const body = Buffer.from(JSON.stringify(payload), "utf8");
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Content-Length", String(body.length));
        res.end(body);
    }

    private sendPayloadTooLarge(req: http.IncomingMessage, res: http.ServerResponse): void {
        if (!req.listeners("error").includes(noop)) {
            req.on("error", noop);
        }
        req.pause();
        let destroyed = false;
        const destroyReq = () => {
            if (destroyed) return;
            destroyed = true;
            res.removeListener("finish", destroyReq);
            res.removeListener("close", destroyReq);
            req.destroy();
        };
        res.once("finish", destroyReq);
        res.once("close", destroyReq);
        res.setHeader("Connection", "close");
        this.sendJson(res, 413, { ok: false, error: "payload_too_large" });
    }

    private sendMethodNotAllowed(res: http.ServerResponse, allow: "GET" | "POST"): void {
        res.setHeader("Allow", allow);
        this.sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    }

    private isAllowedHost(hostHeader: string | undefined): boolean {
        return typeof hostHeader === "string" && ALLOWED_HOST_RE.test(hostHeader);
    }

    private isAllowedOrigin(originHeader: string | undefined): boolean {
        if (!originHeader || typeof originHeader !== "string") {
            return true;
        }
        const trimmed = originHeader.trim();
        const lower = trimmed.toLowerCase();
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            return true;
        }
        let parsed: URL;
        try {
            parsed = new URL(trimmed);
        } catch {
            return false;
        }
        return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
    }

    private isCrossSiteFetch(headerValue: string | string[] | undefined): boolean {
        if (typeof headerValue === "string") {
            return headerValue.trim().toLowerCase() === "cross-site";
        }
        if (Array.isArray(headerValue)) {
            return headerValue.some((val) => val.trim().toLowerCase() === "cross-site");
        }
        return false;
    }

    private isValidCsrfToken(headerValue: string | string[] | undefined): boolean {
        if (typeof headerValue !== "string") {
            return false;
        }
        const provided = Buffer.from(headerValue, "utf8");
        const expected = Buffer.from(this.csrfToken, "utf8");
        if (provided.length !== expected.length) {
            return false;
        }
        return crypto.timingSafeEqual(provided, expected);
    }

    private readBody(req: http.IncomingMessage): Promise<BodyReadResult> {
        const rawContentLength = req.headers["content-length"];
        if (typeof rawContentLength === "string") {
            const parsedLength = Number.parseInt(rawContentLength, 10);
            if (Number.isFinite(parsedLength) && parsedLength > MAX_BODY_BYTES) {
                if (!req.listeners("error").includes(noop)) {
                    req.on("error", noop);
                }
                req.pause();
                return Promise.resolve({ ok: false, status: 413, error: "payload_too_large" });
            }
        }

        return new Promise<BodyReadResult>((resolve) => {
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            let settled = false;

            const finish = (result: BodyReadResult) => {
                if (settled) return;
                settled = true;
                req.removeListener("data", onData);
                req.removeListener("end", onEnd);
                // Keep an 'error' listener attached until teardown completes so ECONNRESET never crashes the process.
                if (!req.listeners("error").includes(noop)) {
                    req.on("error", noop);
                }
                req.removeListener("error", onError);
                resolve(result);
            };

            const onData = (chunk: Buffer | string) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
                totalBytes += buf.length;
                if (totalBytes > MAX_BODY_BYTES) {
                    req.pause();
                    finish({ ok: false, status: 413, error: "payload_too_large" });
                    return;
                }
                chunks.push(buf);
            };

            const onEnd = () => {
                finish({ ok: true, body: Buffer.concat(chunks, totalBytes) });
            };

            const onError = () => {
                finish({ ok: false, status: 400, error: "invalid_body" });
            };

            req.on("data", onData);
            req.on("end", onEnd);
            req.on("error", onError);
        });
    }

    private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        this.applyBaseHeaders(res);

        // 1. Host header validation (DNS rebinding protection)
        if (!this.isAllowedHost(req.headers.host)) {
            this.sendJson(res, 403, { ok: false, error: "forbidden_host" });
            return;
        }

        // 2. Origin header validation (reject cross-site http(s):// origins; allow non-HTTP webview origins)
        if (!this.isAllowedOrigin(req.headers.origin)) {
            this.sendJson(res, 403, { ok: false, error: "forbidden_origin" });
            return;
        }

        // 3. Sec-Fetch-Site validation
        if (this.isCrossSiteFetch(req.headers["sec-fetch-site"])) {
            this.sendJson(res, 403, { ok: false, error: "forbidden_fetch_site" });
            return;
        }

        const method = (req.method ?? "GET").toUpperCase();

        // 4. Constant-time CSRF validation on all POST requests
        if (method === "POST" && !this.isValidCsrfToken(req.headers[CSRF_HEADER])) {
            this.sendJson(res, 403, { ok: false, error: "invalid_csrf_token" });
            return;
        }

        const { rawPath, rawSearch } = splitRequestUrl(req.url ?? "/");

        if (rawPath === "/") {
            if (method !== "GET") {
                this.sendMethodNotAllowed(res, "GET");
                return;
            }
            const html = Buffer.from(
                renderControlCenterHtml({ csrfToken: this.csrfToken, version: this.version }),
                "utf8"
            );
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.setHeader("Content-Security-Policy", HTML_CSP);
            res.setHeader("Content-Length", String(html.length));
            res.end(html);
            return;
        }

        if (rawPath.startsWith("/assets/")) {
            if (method !== "GET") {
                this.sendMethodNotAllowed(res, "GET");
                return;
            }
            await this.handleAssetRequest(rawPath, res);
            return;
        }

        if (rawPath === "/api/state") {
            if (method !== "GET") {
                this.sendMethodNotAllowed(res, "GET");
                return;
            }
            const snapshot = sanitizeControlCenterSnapshot(this.handler.getControlCenterState());
            this.sendJson(res, 200, snapshot);
            return;
        }

        if (rawPath === "/api/logs") {
            if (method !== "GET") {
                this.sendMethodNotAllowed(res, "GET");
                return;
            }
            const limit = parseLogLimit(rawSearch);
            const logs = this.handler.getRecentLogs(limit);
            this.sendJson(res, 200, {
                lines: logs.lines.map((line) => redactText(line)),
                logEnabled: logs.logEnabled
            });
            return;
        }

        if (rawPath === "/api/config") {
            if (method !== "POST") {
                this.sendMethodNotAllowed(res, "POST");
                return;
            }
            await this.handleSaveConfig(req, res);
            return;
        }

        if (rawPath === "/api/actions/reconnect") {
            if (method !== "POST") {
                this.sendMethodNotAllowed(res, "POST");
                return;
            }
            const bodyRes = await this.readOptionalActionBody(req, res);
            if (!bodyRes) return;
            const result = await this.handler.forceReconnect();
            this.sendJson(res, 200, {
                ...result,
                ...(result.connectedPipe !== undefined
                    ? { connectedPipe: redactText(result.connectedPipe) }
                    : {})
            });
            return;
        }

        if (rawPath === "/api/actions/clear") {
            if (method !== "POST") {
                this.sendMethodNotAllowed(res, "POST");
                return;
            }
            const bodyRes = await this.readOptionalActionBody(req, res);
            if (!bodyRes) return;
            const result = await this.handler.clearPresenceNow();
            this.sendJson(res, 200, result);
            return;
        }

        if (rawPath === "/api/actions/test-webhook") {
            if (method !== "POST") {
                this.sendMethodNotAllowed(res, "POST");
                return;
            }
            const bodyRes = await this.readOptionalActionBody(req, res);
            if (!bodyRes) return;
            const result = await this.handler.testWebhookNow();
            this.sendJson(res, 200, result);
            return;
        }

        this.sendJson(res, 404, { ok: false, error: "not_found" });
    }

    private async handleAssetRequest(rawPath: string, res: http.ServerResponse): Promise<void> {
        const lowerRawPath = rawPath.toLowerCase();
        if (
            rawPath.includes("..") ||
            rawPath.includes("\\") ||
            lowerRawPath.includes("%2f") ||
            lowerRawPath.includes("%5c") ||
            lowerRawPath.includes("%00")
        ) {
            this.sendJson(res, 400, { ok: false, error: "invalid_asset_name" });
            return;
        }

        const name = rawPath.slice("/assets/".length);
        if (!ASSET_NAME_RE.test(name)) {
            this.sendJson(res, 400, { ok: false, error: "invalid_asset_name" });
            return;
        }

        const assetPath = path.resolve(this.assetsDir, name);
        const rel = path.relative(this.assetsDir, assetPath);
        if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            this.sendJson(res, 400, { ok: false, error: "invalid_asset_name" });
            return;
        }

        let safeAssetPath: string;
        try {
            safeAssetPath = assertNoSymlinkInChainSync(assetPath, {
                expectDir: false,
                stopRoot: this.assetsDir
            });
        } catch {
            this.sendJson(res, 404, { ok: false, error: "not_found" });
            return;
        }

        let data: Buffer;
        try {
            data = await fs.promises.readFile(safeAssetPath);
        } catch {
            this.sendJson(res, 404, { ok: false, error: "not_found" });
            return;
        }

        res.statusCode = 200;
        res.setHeader("Content-Type", "image/png");
        res.setHeader("Content-Length", String(data.length));
        res.end(data);
    }

    private async handleSaveConfig(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (getMediaType(req.headers["content-type"]) !== "application/json") {
            this.sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
            return;
        }

        const bodyResult = await this.readBody(req);
        if (!bodyResult.ok) {
            if (bodyResult.status === 413) {
                this.sendPayloadTooLarge(req, res);
            } else {
                this.sendJson(res, bodyResult.status, { ok: false, error: bodyResult.error });
            }
            return;
        }

        const rawText = bodyResult.body.toString("utf8").trim();
        if (!rawText) {
            this.sendJson(res, 400, { ok: false, error: "invalid_json" });
            return;
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            this.sendJson(res, 400, { ok: false, error: "invalid_json" });
            return;
        }

        if (!isPlainObject(parsed)) {
            this.sendJson(res, 400, { ok: false, error: "invalid_json" });
            return;
        }

        const result = this.handler.saveConfigFromUi(parsed as unknown as ConfigSaveRequest);
        if (!result.ok) {
            this.sendJson(res, result.status, { ok: false, error: redactText(result.error) });
            return;
        }

        this.sendJson(res, 200, {
            ok: true,
            state: sanitizeControlCenterSnapshot(result.state)
        });
    }

    private async readOptionalActionBody(
        req: http.IncomingMessage,
        res: http.ServerResponse
    ): Promise<boolean> {
        const bodyResult = await this.readBody(req);
        if (!bodyResult.ok) {
            if (bodyResult.status === 413) {
                this.sendPayloadTooLarge(req, res);
            } else {
                this.sendJson(res, bodyResult.status, { ok: false, error: bodyResult.error });
            }
            return false;
        }

        const rawText = bodyResult.body.toString("utf8").trim();
        if (rawText.length > 0 && getMediaType(req.headers["content-type"]) === "application/json") {
            try {
                JSON.parse(rawText);
            } catch {
                this.sendJson(res, 400, { ok: false, error: "invalid_json" });
                return false;
            }
        }
        return true;
    }
}
