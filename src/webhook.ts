import { validateRpcButtonUrl } from "./sanitizer.js";
import type { CompletedTurnSummary } from "./types.js";

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 2500;

const EMBED_COLOR_GREEN = 0x22c55e;
const EMBED_COLOR_BLURPLE = 0x5865f2;
const MAX_WEBHOOK_URL_LENGTH = 512;

const ALLOWED_DISCORD_WEBHOOK_HOSTS = new Set([
    "discord.com",
    "ptb.discord.com",
    "canary.discord.com",
    "discordapp.com",
    "ptb.discordapp.com",
    "canary.discordapp.com"
]);

const DISCORD_WEBHOOK_PATH_REGEX = /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+\/?$/;

export interface DiscordWebhookEmbedField {
    name: string;
    value: string;
    inline?: boolean;
}

export interface DiscordWebhookEmbed {
    title: string;
    url?: string;
    color: number;
    fields: DiscordWebhookEmbedField[];
    footer: { text: string };
    timestamp: string;
}

export interface DiscordWebhookPayload {
    embeds: DiscordWebhookEmbed[];
}

export interface SendWebhookOptions {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
}

export type WebhookDeliveryReason =
    | "invalid_url"
    | "fetch_unavailable"
    | "http_4xx"
    | "http_5xx"
    | "http_error"
    | "timeout"
    | "network_error";

export interface WebhookDeliveryResult {
    ok: boolean;
    statusCode?: number;
    reason?: WebhookDeliveryReason;
}

/**
 * Validates that a Discord webhook URL uses HTTPS, points to an official Discord
 * webhook host with no credentials or custom port, matches the webhook path format,
 * and stays within 512 characters.
 */
export function validateDiscordWebhookUrl(raw: string | undefined): string | undefined {
    if (!raw || typeof raw !== "string") {
        return undefined;
    }

    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
        return undefined;
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return undefined;
    }

    if (parsed.protocol !== "https:") {
        return undefined;
    }

    if (parsed.username || parsed.password || parsed.port !== "") {
        return undefined;
    }

    if (!ALLOWED_DISCORD_WEBHOOK_HOSTS.has(parsed.hostname.toLowerCase())) {
        return undefined;
    }

    if (!DISCORD_WEBHOOK_PATH_REGEX.test(parsed.pathname)) {
        return undefined;
    }

    return trimmed;
}

/**
 * Formats an elapsed duration in seconds into a compact human-readable string.
 */
export function formatDuration(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) {
        return "0s";
    }

    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;

    if (hours > 0) {
        return `${hours}h ${minutes}m ${secs}s`;
    }
    if (minutes > 0) {
        return `${minutes}m ${secs}s`;
    }
    return `${secs}s`;
}

/**
 * Builds a privacy-profile-aware Discord webhook embed payload for a completed turn.
 */
export function buildWebhookPayload(summary: CompletedTurnSummary): DiscordWebhookPayload {
    const timestamp = Number.isFinite(summary.completedAt)
        ? new Date(summary.completedAt).toISOString()
        : new Date().toISOString();

    const footer = { text: "Antigravity Discord RPC" };

    if (summary.privacyProfile === "stealth") {
        return {
            embeds: [
                {
                    title: "Antigravity Task Ready for Review",
                    color: EMBED_COLOR_GREEN,
                    fields: [
                        { name: "Duration", value: formatDuration(summary.durationSeconds), inline: true },
                        { name: "Status", value: "Waiting for review", inline: true }
                    ],
                    footer,
                    timestamp
                }
            ]
        };
    }

    const fields: DiscordWebhookEmbedField[] = [];
    const repoName = summary.repoName?.trim();
    if (repoName) {
        fields.push({ name: "Project", value: repoName, inline: true });
    }

    const branch = summary.branch?.trim();
    if (branch) {
        fields.push({ name: "Branch", value: branch, inline: true });
    }

    fields.push({ name: "Duration", value: formatDuration(summary.durationSeconds), inline: true });

    const toolCalls = Number.isFinite(summary.toolCalls) && summary.toolCalls >= 0
        ? Math.floor(summary.toolCalls)
        : 0;
    fields.push({
        name: "Steps",
        value: toolCalls === 1 ? "1 tool call" : `${toolCalls} tool calls`,
        inline: true
    });

    if (summary.privacyProfile === "showcase" && Number.isFinite(summary.peakAgents) && summary.peakAgents > 1) {
        fields.push({
            name: "Agents",
            value: `${Math.floor(summary.peakAgents)} peak agents`,
            inline: true
        });
    }

    const embed: DiscordWebhookEmbed = {
        title: "Task Ready for Review",
        color: EMBED_COLOR_GREEN,
        fields,
        footer,
        timestamp
    };

    if (summary.privacyProfile === "showcase" && summary.repoUrl) {
        const validatedRepoUrl = validateRpcButtonUrl(summary.repoUrl);
        if (validatedRepoUrl) {
            embed.url = validatedRepoUrl;
        }
    }

    return { embeds: [embed] };
}

function isAbortOrTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== "object") {
        return false;
    }
    const name = (error as { name?: unknown }).name;
    return name === "AbortError" || name === "TimeoutError";
}

function classifyHttpFailureReason(statusCode: number): WebhookDeliveryReason {
    if (statusCode >= 500) {
        return "http_5xx";
    }
    if (statusCode >= 400) {
        return "http_4xx";
    }
    return "http_error";
}

async function postDiscordWebhookPayload(
    rawUrl: string | undefined,
    payload: DiscordWebhookPayload,
    options?: SendWebhookOptions
): Promise<WebhookDeliveryResult> {
    const validatedUrl = validateDiscordWebhookUrl(rawUrl);
    if (!validatedUrl) {
        return { ok: false, reason: "invalid_url" };
    }

    const fetchFn = options?.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
        return { ok: false, reason: "fetch_unavailable" };
    }

    const rawTimeout = options?.timeoutMs;
    const timeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout
        : DEFAULT_WEBHOOK_TIMEOUT_MS;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    timer.unref?.();

    try {
        const response = await fetchFn(validatedUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: controller.signal
        });
        if (!response) {
            return { ok: false, reason: timedOut ? "timeout" : "network_error" };
        }
        if (response.ok) {
            return { ok: true, statusCode: response.status };
        }
        return {
            ok: false,
            statusCode: response.status,
            reason: classifyHttpFailureReason(response.status)
        };
    } catch (error) {
        if (timedOut || controller.signal.aborted || isAbortOrTimeoutError(error)) {
            return { ok: false, reason: "timeout" };
        }
        return { ok: false, reason: "network_error" };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Dispatches a non-blocking, timeout-bounded Discord webhook notification and returns a
 * structured delivery result with safe fixed reason codes (never containing URLs or tokens).
 */
export async function sendTaskCompletedWebhookDetailed(
    summary: CompletedTurnSummary,
    options?: SendWebhookOptions
): Promise<WebhookDeliveryResult> {
    return postDiscordWebhookPayload(summary.webhookUrl, buildWebhookPayload(summary), options);
}

/**
 * Sends a diagnostic test embed to verify Discord webhook connectivity without leaking secrets.
 */
export async function sendTestWebhook(
    webhookUrl: string | undefined,
    options?: SendWebhookOptions
): Promise<WebhookDeliveryResult> {
    const payload: DiscordWebhookPayload = {
        embeds: [
            {
                title: "Antigravity Discord RPC — Webhook Test",
                color: EMBED_COLOR_BLURPLE,
                fields: [
                    { name: "Status", value: "Connection verified", inline: true },
                    { name: "Source", value: "CLI diagnostics", inline: true }
                ],
                footer: { text: "Antigravity Discord Rich Presence" },
                timestamp: new Date().toISOString()
            }
        ]
    };
    return postDiscordWebhookPayload(webhookUrl, payload, options);
}

/**
 * Dispatches a non-blocking, timeout-bounded Discord webhook notification for a completed turn.
 * Never throws and never logs webhook URLs, tokens, or error objects containing them.
 */
export async function sendTaskCompletedWebhook(
    summary: CompletedTurnSummary,
    options?: SendWebhookOptions
): Promise<boolean> {
    const result = await sendTaskCompletedWebhookDetailed(summary, options);
    return result.ok;
}
