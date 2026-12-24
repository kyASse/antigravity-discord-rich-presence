import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { CompletedTurnSummary } from "../src/types.js";
import {
    DEFAULT_WEBHOOK_TIMEOUT_MS,
    buildWebhookPayload,
    formatDuration,
    sendTaskCompletedWebhook,
    sendTaskCompletedWebhookDetailed,
    sendTestWebhook,
    validateDiscordWebhookUrl
} from "../src/webhook.js";

function makeSummary(overrides: Partial<CompletedTurnSummary> = {}): CompletedTurnSummary {
    return {
        workspaceKey: "ws-test",
        privacyProfile: "balanced",
        durationSeconds: 192,
        toolCalls: 24,
        peakAgents: 1,
        completedAt: Date.UTC(2026, 0, 15, 12, 30, 0),
        repoName: "antigravity-discord-rich-presence",
        branch: "main",
        repoUrl: "https://github.com/org/repo/tree/main",
        webhookUrl: "https://discord.com/api/webhooks/123456789/tok_en-1.2",
        ...overrides
    };
}

describe("Webhook", () => {
    describe("validateDiscordWebhookUrl", () => {
        it("accepts valid Discord webhook hosts and versioned paths", () => {
            const validUrls = [
                "https://discord.com/api/webhooks/123456/tok_en-1.2",
                "https://ptb.discord.com/api/webhooks/123456/tok_en",
                "https://canary.discord.com/api/webhooks/123456/tok_en",
                "https://discordapp.com/api/webhooks/123456/tok_en",
                "https://ptb.discordapp.com/api/webhooks/123456/tok_en",
                "https://canary.discordapp.com/api/webhooks/123456/tok_en",
                "https://discord.com/api/v10/webhooks/123456/tok_en",
                "https://discord.com/api/webhooks/123456/tok_en/"
            ];

            for (const url of validUrls) {
                assert.equal(validateDiscordWebhookUrl(url), url, `Expected valid URL: ${url}`);
            }
        });

        it("rejects insecure, non-Discord, credentialed, malformed, empty, and oversized URLs", () => {
            const tooLong = `https://discord.com/api/webhooks/123456/${"a".repeat(500)}`;
            const invalidUrls: Array<string | undefined> = [
                undefined,
                "",
                "   ",
                "http://discord.com/api/webhooks/1/a",
                "https://evil.com/api/webhooks/1/a",
                "https://discord.com.evil.com/api/webhooks/1/a",
                "https://user:pass@discord.com/api/webhooks/1/a",
                "https://token@discord.com/api/webhooks/1/a",
                "https://discord.com/channels/1/2",
                "https://discord.com/api/webhooks/notanumber/tok",
                "https://discord.com:8443/api/webhooks/1/a",
                tooLong
            ];

            for (const url of invalidUrls) {
                assert.equal(validateDiscordWebhookUrl(url), undefined, `Expected invalid URL: ${String(url)}`);
            }
        });
    });

    describe("formatDuration", () => {
        it("formats non-positive, seconds, minutes, and hours cleanly", () => {
            assert.equal(formatDuration(0), "0s");
            assert.equal(formatDuration(-5), "0s");
            assert.equal(formatDuration(45), "45s");
            assert.equal(formatDuration(192), "3m 12s");
            assert.equal(formatDuration(3902), "1h 5m 2s");
        });
    });

    describe("buildWebhookPayload", () => {
        it("builds stealth payload with only Duration and Status fields", () => {
            const summary = makeSummary({
                privacyProfile: "stealth",
                durationSeconds: 45,
                peakAgents: 4
            });
            const payload = buildWebhookPayload(summary);

            assert.equal(payload.embeds.length, 1);
            const embed = payload.embeds[0];
            assert.equal(embed.title, "Antigravity Task Ready for Review");
            assert.equal(embed.url, undefined);
            assert.equal(embed.color, 0x22c55e);
            assert.deepEqual(embed.footer, { text: "Antigravity Discord RPC" });
            assert.equal(embed.timestamp, new Date(summary.completedAt).toISOString());
            assert.deepEqual(embed.fields, [
                { name: "Duration", value: "45s", inline: true },
                { name: "Status", value: "Waiting for review", inline: true }
            ]);
        });

        it("builds balanced payload with Project, Branch, Duration, Steps, and no Agents", () => {
            const singleStep = buildWebhookPayload(
                makeSummary({
                    privacyProfile: "balanced",
                    toolCalls: 1,
                    peakAgents: 3
                })
            );
            assert.equal(singleStep.embeds.length, 1);
            const singleEmbed = singleStep.embeds[0];
            assert.equal(singleEmbed.title, "Task Ready for Review");
            assert.equal(singleEmbed.url, undefined);
            assert.deepEqual(
                singleEmbed.fields.map((f) => [f.name, f.value]),
                [
                    ["Project", "antigravity-discord-rich-presence"],
                    ["Branch", "main"],
                    ["Duration", "3m 12s"],
                    ["Steps", "1 tool call"]
                ]
            );

            const manySteps = buildWebhookPayload(
                makeSummary({
                    privacyProfile: "balanced",
                    toolCalls: 24,
                    peakAgents: 3
                })
            );
            assert.equal(
                manySteps.embeds[0].fields.find((f) => f.name === "Steps")?.value,
                "24 tool calls"
            );
            assert.equal(
                manySteps.embeds[0].fields.find((f) => f.name === "Agents"),
                undefined
            );
        });

        it("builds showcase payload with validated repo URL and conditional Agents field", () => {
            const multiAgent = buildWebhookPayload(
                makeSummary({
                    privacyProfile: "showcase",
                    peakAgents: 3,
                    repoUrl: "https://github.com/org/repo/tree/main"
                })
            );
            const multiEmbed = multiAgent.embeds[0];
            assert.equal(multiEmbed.title, "Task Ready for Review");
            assert.equal(multiEmbed.url, "https://github.com/org/repo/tree/main");
            assert.deepEqual(
                multiEmbed.fields.find((f) => f.name === "Agents"),
                { name: "Agents", value: "3 peak agents", inline: true }
            );

            const singleAgent = buildWebhookPayload(
                makeSummary({
                    privacyProfile: "showcase",
                    peakAgents: 1,
                    repoUrl: "javascript:alert(1)"
                })
            );
            const singleEmbed = singleAgent.embeds[0];
            assert.equal(singleEmbed.url, undefined);
            assert.equal(
                singleEmbed.fields.find((f) => f.name === "Agents"),
                undefined
            );
        });
    });

    describe("sendTaskCompletedWebhook", () => {
        it("returns false without invoking fetchImpl when URL is invalid or missing", async () => {
            let called = false;
            const fetchImpl: typeof fetch = async () => {
                called = true;
                return new Response(null, { status: 204 });
            };

            assert.equal(
                await sendTaskCompletedWebhook(makeSummary({ webhookUrl: undefined }), { fetchImpl }),
                false
            );
            assert.equal(
                await sendTaskCompletedWebhook(makeSummary({ webhookUrl: "https://evil.com/api/webhooks/1/a" }), {
                    fetchImpl
                }),
                false
            );
            assert.equal(called, false);
        });

        it("returns true for 2xx responses and false for non-2xx responses without throwing", async () => {
            assert.equal(DEFAULT_WEBHOOK_TIMEOUT_MS, 2500);

            for (const status of [204, 200]) {
                const ok = await sendTaskCompletedWebhook(makeSummary(), {
                    fetchImpl: async () => new Response(null, { status })
                });
                assert.equal(ok, true);
            }

            for (const status of [500, 404]) {
                const ok = await sendTaskCompletedWebhook(makeSummary(), {
                    fetchImpl: async () => new Response(null, { status })
                });
                assert.equal(ok, false);
            }
        });

        it("returns false on network rejection without throwing", async () => {
            const ok = await sendTaskCompletedWebhook(makeSummary(), {
                fetchImpl: async () => Promise.reject(new Error("ECONNREFUSED"))
            });
            assert.equal(ok, false);
        });

        it("aborts hanging requests after timeoutMs and resolves false promptly", async () => {
            let aborted = false;
            const start = Date.now();

            const ok = await sendTaskCompletedWebhook(makeSummary(), {
                timeoutMs: 30,
                fetchImpl: (_input, init) =>
                    new Promise((_resolve, reject) => {
                        const signal = init?.signal;
                        if (signal?.aborted) {
                            aborted = true;
                            reject(new Error("Aborted"));
                            return;
                        }
                        signal?.addEventListener(
                            "abort",
                            () => {
                                aborted = true;
                                reject(new Error("Aborted"));
                            },
                            { once: true }
                        );
                    })
            });

            const elapsed = Date.now() - start;
            assert.equal(ok, false);
            assert.equal(aborted, true);
            assert.ok(elapsed < 250, `Expected timeout < 250ms, got ${elapsed}ms`);
        });

        it("sends POST application/json embed payload to a local loopback HTTP server", async () => {
            let receivedMethod: string | undefined;
            let receivedContentType: string | undefined;
            let receivedBody = "";

            const server = http.createServer((req, res) => {
                receivedMethod = req.method;
                receivedContentType = req.headers["content-type"];
                const chunks: Buffer[] = [];
                req.on("data", (chunk: Buffer) => chunks.push(chunk));
                req.on("end", () => {
                    receivedBody = Buffer.concat(chunks).toString("utf-8");
                    res.statusCode = 204;
                    res.end();
                });
            });

            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));

            try {
                const address = server.address();
                assert.ok(address && typeof address === "object");
                const localBase = `http://127.0.0.1:${address.port}`;

                const summary = makeSummary({
                    privacyProfile: "showcase",
                    peakAgents: 3
                });

                const ok = await sendTaskCompletedWebhook(summary, {
                    fetchImpl: (input, init) => {
                        const url = new URL(typeof input === "string" ? input : input.toString());
                        return globalThis.fetch(`${localBase}${url.pathname}`, init);
                    }
                });

                assert.equal(ok, true);
                assert.equal(receivedMethod, "POST");
                assert.ok(receivedContentType?.includes("application/json"));

                const parsed = JSON.parse(receivedBody) as {
                    embeds: Array<{
                        title: string;
                        url?: string;
                        color: number;
                        fields: Array<{ name: string; value: string; inline?: boolean }>;
                        footer: { text: string };
                        timestamp: string;
                    }>;
                };
                assert.equal(parsed.embeds.length, 1);
                assert.equal(parsed.embeds[0].title, "Task Ready for Review");
                assert.equal(parsed.embeds[0].url, "https://github.com/org/repo/tree/main");
                assert.equal(parsed.embeds[0].color, 0x22c55e);
                assert.deepEqual(parsed.embeds[0].footer, { text: "Antigravity Discord RPC" });
                assert.equal(
                    parsed.embeds[0].fields.find((f) => f.name === "Agents")?.value,
                    "3 peak agents"
                );
            } finally {
                await new Promise<void>((resolve) => server.close(() => resolve()));
            }
        });
    });

    describe("sendTaskCompletedWebhookDetailed", () => {
        it("returns invalid_url without calling fetchImpl and leaks no URL/token", async () => {
            let called = false;
            const fetchImpl: typeof fetch = async () => {
                called = true;
                return new Response(null, { status: 204 });
            };

            const missingResult = await sendTaskCompletedWebhookDetailed(
                makeSummary({ webhookUrl: undefined }),
                { fetchImpl }
            );
            assert.deepEqual(missingResult, { ok: false, reason: "invalid_url" });

            const badUrl = "https://evil.com/api/webhooks/123456/secret-tok_123";
            const badResult = await sendTaskCompletedWebhookDetailed(
                makeSummary({ webhookUrl: badUrl }),
                { fetchImpl }
            );
            assert.deepEqual(badResult, { ok: false, reason: "invalid_url" });
            assert.equal(called, false);
            const serialized = JSON.stringify(badResult);
            assert.ok(!serialized.includes("evil.com"));
            assert.ok(!serialized.includes("secret-tok_123"));
        });

        it("returns fetch_unavailable when neither fetchImpl nor globalThis.fetch is a function", async () => {
            const originalFetch = globalThis.fetch;
            try {
                (globalThis as unknown as { fetch: unknown }).fetch = undefined;
                const result = await sendTaskCompletedWebhookDetailed(makeSummary());
                assert.deepEqual(result, { ok: false, reason: "fetch_unavailable" });
            } finally {
                globalThis.fetch = originalFetch;
            }
        });

        it("classifies 2xx, 4xx, and 5xx HTTP status codes without leaking URL/token", async () => {
            const summary = makeSummary();

            const ok204 = await sendTaskCompletedWebhookDetailed(summary, {
                fetchImpl: async () => new Response(null, { status: 204 })
            });
            assert.deepEqual(ok204, { ok: true, statusCode: 204 });

            const err404 = await sendTaskCompletedWebhookDetailed(summary, {
                fetchImpl: async () => new Response("Not Found", { status: 404 })
            });
            assert.deepEqual(err404, { ok: false, statusCode: 404, reason: "http_4xx" });

            const err503 = await sendTaskCompletedWebhookDetailed(summary, {
                fetchImpl: async () => new Response("Unavailable", { status: 503 })
            });
            assert.deepEqual(err503, { ok: false, statusCode: 503, reason: "http_5xx" });

            for (const res of [ok204, err404, err503]) {
                const serialized = JSON.stringify(res);
                assert.ok(!serialized.includes("discord.com"));
                assert.ok(!serialized.includes("tok_en-1.2"));
            }
        });

        it("returns timeout when aborted after timeoutMs", async () => {
            const result = await sendTaskCompletedWebhookDetailed(makeSummary(), {
                timeoutMs: 25,
                fetchImpl: (_input, init) =>
                    new Promise((_resolve, reject) => {
                        const signal = init?.signal;
                        if (signal?.aborted) {
                            reject(new Error("Aborted"));
                            return;
                        }
                        signal?.addEventListener(
                            "abort",
                            () => reject(new Error("Aborted")),
                            { once: true }
                        );
                    })
            });

            assert.deepEqual(result, { ok: false, reason: "timeout" });
        });

        it("returns network_error on fetch rejection and strips raw error URL/token content", async () => {
            const summary = makeSummary({
                webhookUrl: "https://discord.com/api/webhooks/999888/super_secret_token_abc"
            });

            const result = await sendTaskCompletedWebhookDetailed(summary, {
                fetchImpl: async () => {
                    throw new Error(
                        "request to https://discord.com/api/webhooks/999888/super_secret_token_abc failed: ECONNREFUSED"
                    );
                }
            });

            assert.deepEqual(result, { ok: false, reason: "network_error" });
            const serialized = JSON.stringify(result);
            assert.ok(!serialized.includes("999888"));
            assert.ok(!serialized.includes("super_secret_token_abc"));
            assert.ok(!serialized.includes("ECONNREFUSED"));
        });
    });

    describe("sendTestWebhook", () => {
        it("returns invalid_url for missing or non-Discord URLs without calling fetch", async () => {
            let called = false;
            const fetchImpl: typeof fetch = async () => {
                called = true;
                return new Response(null, { status: 204 });
            };

            assert.deepEqual(await sendTestWebhook(undefined, { fetchImpl }), {
                ok: false,
                reason: "invalid_url"
            });
            assert.deepEqual(await sendTestWebhook("https://evil.com/api/webhooks/123/secret", { fetchImpl }), {
                ok: false,
                reason: "invalid_url"
            });
            assert.equal(called, false);
        });

        it("posts the diagnostic test embed payload and returns { ok: true, statusCode: 204 }", async () => {
            let receivedBody = "";
            let receivedMethod: string | undefined;
            let receivedHeaders: unknown;
            const url = "https://discord.com/api/webhooks/123456/test-tok";

            const result = await sendTestWebhook(url, {
                fetchImpl: async (input, init) => {
                    assert.equal(String(input), url);
                    receivedMethod = init?.method;
                    receivedHeaders = init?.headers;
                    receivedBody = String(init?.body ?? "");
                    return new Response(null, { status: 204 });
                }
            });

            assert.deepEqual(result, { ok: true, statusCode: 204 });
            assert.equal(receivedMethod, "POST");
            assert.deepEqual(receivedHeaders, { "Content-Type": "application/json" });

            const parsed = JSON.parse(receivedBody) as {
                embeds: Array<{
                    title: string;
                    color: number;
                    fields: Array<{ name: string; value: string; inline?: boolean }>;
                    footer: { text: string };
                    timestamp: string;
                }>;
            };
            assert.equal(parsed.embeds.length, 1);
            const embed = parsed.embeds[0];
            assert.equal(embed.color, 0x5865f2);
            assert.equal(embed.title, "Antigravity Discord RPC — Webhook Test");
            assert.deepEqual(embed.fields, [
                { name: "Status", value: "Connection verified", inline: true },
                { name: "Source", value: "CLI diagnostics", inline: true }
            ]);
            assert.deepEqual(embed.footer, { text: "Antigravity Discord Rich Presence" });
            assert.ok(!Number.isNaN(Date.parse(embed.timestamp)), `Invalid ISO timestamp: ${embed.timestamp}`);
        });

        it("classifies HTTP 404, thrown network error without token leakage, and abort timeout", async () => {
            const secretUrl = "https://discord.com/api/webhooks/999888/super_secret_test_tok";

            const err404 = await sendTestWebhook(secretUrl, {
                fetchImpl: async () => new Response("Not Found", { status: 404 })
            });
            assert.deepEqual(err404, { ok: false, statusCode: 404, reason: "http_4xx" });

            const netErr = await sendTestWebhook(secretUrl, {
                fetchImpl: async () => {
                    throw new Error(`POST ${secretUrl} failed: ECONNRESET`);
                }
            });
            assert.deepEqual(netErr, { ok: false, reason: "network_error" });
            const serialized = JSON.stringify(netErr);
            assert.ok(!serialized.includes("999888"));
            assert.ok(!serialized.includes("super_secret_test_tok"));
            assert.ok(!serialized.includes("ECONNRESET"));

            const timeoutErr = await sendTestWebhook(secretUrl, {
                timeoutMs: 25,
                fetchImpl: (_input, init) =>
                    new Promise((_resolve, reject) => {
                        const signal = init?.signal;
                        if (signal?.aborted) {
                            reject(new Error("Aborted"));
                            return;
                        }
                        signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
                    })
            });
            assert.deepEqual(timeoutErr, { ok: false, reason: "timeout" });
        });
    });
});
