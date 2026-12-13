// tests/types.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    PresenceStatus,
    DEFAULT_CONFIG,
    DEFAULT_SUBAGENT_TTL_MS,
    DEFAULT_WATCHDOG_TIMEOUT_MS,
    loadConfigFromEnv,
    loadWatchdogTimeoutMsFromEnv,
    loadSubagentTtlMsFromEnv,
    parsePrivacyProfile,
    parseTechStackIcons,
    parseTechStackIconSlot,
    resolveEffectivePrivacyProfile,
    encodeInitialPayload,
    decodeInitialPayload,
    type PresenceActivity
} from "../src/types";

describe("Types & Defaults", () => {
    it("exports valid PresenceStatus enum and DEFAULT_CONFIG", () => {
        assert.equal(PresenceStatus.THINKING, "THINKING");
        assert.equal(PresenceStatus.EXECUTING_TOOL, "EXECUTING_TOOL");
        assert.equal(PresenceStatus.WAITING_REVIEW, "WAITING_REVIEW");
        assert.equal(PresenceStatus.IDLE, "IDLE");
        assert.equal(PresenceStatus.STOPPED, "STOPPED");
        assert.equal(DEFAULT_CONFIG.clientId, "1568484776703299726");
        assert.equal(DEFAULT_CONFIG.idleTimeoutSeconds, 300);
        assert.equal(DEFAULT_CONFIG.privacyMode, false);
        assert.equal(DEFAULT_CONFIG.privacyProfile, "balanced");
        assert.equal(DEFAULT_CONFIG.logEnabled, true);
        assert.equal(DEFAULT_WATCHDOG_TIMEOUT_MS, 1_800_000);
    });

    it("loads PluginConfig and watchdog timeout from env vars with safe fallbacks", () => {
        assert.deepEqual(loadConfigFromEnv({}), DEFAULT_CONFIG);

        const custom = loadConfigFromEnv({
            AGY_DISCORD_CLIENT_ID: " 999888777 ",
            AGY_DISCORD_PRIVACY_MODE: "true",
            AGY_DISCORD_IDLE_TIMEOUT: "120",
            AGY_DISCORD_SHOW_REPO_BUTTON: "false"
        });
        assert.deepEqual(custom, {
            clientId: "999888777",
            privacyMode: true,
            privacyProfile: "stealth",
            idleTimeoutSeconds: 120,
            showRepoButton: false,
            techStackIcons: "auto",
            techStackIconSlot: "small",
            showBranchUrl: true,
            notifyMinSeconds: 180,
            logEnabled: true
        });

        const invalid = loadConfigFromEnv({
            AGY_DISCORD_CLIENT_ID: "   ",
            AGY_DISCORD_PRIVACY_MODE: "maybe",
            AGY_DISCORD_IDLE_TIMEOUT: "-5",
            AGY_DISCORD_SHOW_REPO_BUTTON: "0"
        });
        assert.equal(invalid.clientId, DEFAULT_CONFIG.clientId);
        assert.equal(invalid.privacyMode, false);
        assert.equal(invalid.privacyProfile, "balanced");
        assert.equal(invalid.idleTimeoutSeconds, 300);
        assert.equal(invalid.showRepoButton, false);

        assert.equal(loadWatchdogTimeoutMsFromEnv({}), 1_800_000);
        assert.equal(loadWatchdogTimeoutMsFromEnv({ AGY_DISCORD_WATCHDOG_TIMEOUT: "90" }), 90_000);
        assert.equal(loadWatchdogTimeoutMsFromEnv({ AGY_DISCORD_WATCHDOG_TIMEOUT: "abc" }), 1_800_000);
        assert.equal(loadWatchdogTimeoutMsFromEnv({ AGY_DISCORD_WATCHDOG_TIMEOUT: "10ms" }), 1_800_000);
        assert.equal(loadWatchdogTimeoutMsFromEnv({ AGY_DISCORD_WATCHDOG_TIMEOUT: "10abc" }), 1_800_000);

        // Verify default process.env usage
        const defaultFromProcessEnv = loadConfigFromEnv();
        assert.ok(defaultFromProcessEnv.clientId);
        assert.equal(typeof defaultFromProcessEnv.idleTimeoutSeconds, "number");
        assert.equal(typeof loadWatchdogTimeoutMsFromEnv(), "number");
    });

    it("parses privacyProfile, resolves legacy privacyMode=true to stealth, and prioritizes AGY_DISCORD_PRIVACY_PROFILE", () => {
        assert.equal(parsePrivacyProfile(" STEALTH "), "stealth");
        assert.equal(parsePrivacyProfile("Balanced"), "balanced");
        assert.equal(parsePrivacyProfile("showcase"), "showcase");
        assert.equal(parsePrivacyProfile("unknown"), undefined);
        assert.equal(parsePrivacyProfile(undefined), undefined);

        assert.equal(resolveEffectivePrivacyProfile({ privacyMode: true, privacyProfile: "balanced" }), "stealth");
        assert.equal(resolveEffectivePrivacyProfile({ privacyMode: false, privacyProfile: "showcase" }), "showcase");

        const fromProfile = loadConfigFromEnv({ AGY_DISCORD_PRIVACY_PROFILE: "showcase" });
        assert.equal(fromProfile.privacyProfile, "showcase");
        assert.equal(fromProfile.privacyMode, false);

        const profileOverridesLegacy = loadConfigFromEnv({
            AGY_DISCORD_PRIVACY_PROFILE: "showcase",
            AGY_DISCORD_PRIVACY_MODE: "true"
        });
        assert.equal(profileOverridesLegacy.privacyProfile, "showcase");
        assert.equal(profileOverridesLegacy.privacyMode, false);

        const stealthFromProfile = loadConfigFromEnv({ AGY_DISCORD_PRIVACY_PROFILE: "stealth" });
        assert.equal(stealthFromProfile.privacyProfile, "stealth");
        assert.equal(stealthFromProfile.privacyMode, true);

        const invalidProfileFallsBack = loadConfigFromEnv({
            AGY_DISCORD_PRIVACY_PROFILE: "invalid",
            AGY_DISCORD_PRIVACY_MODE: "true"
        });
        assert.equal(invalidProfileFallsBack.privacyProfile, "stealth");
        assert.equal(invalidProfileFallsBack.privacyMode, true);
    });

    it("encodes and decodes AGY_INITIAL_PAYLOAD defensively", () => {
        const encoded = encodeInitialPayload({ event: "SessionStart", conversationId: "c-init" });
        assert.deepEqual(decodeInitialPayload(encoded), { event: "SessionStart", conversationId: "c-init" });
        assert.equal(decodeInitialPayload(undefined), null);
        assert.equal(decodeInitialPayload("not-valid-base64-json!!!"), null);
        assert.equal(decodeInitialPayload(Buffer.from(JSON.stringify({ missingEvent: true })).toString("base64")), null);
        assert.equal(decodeInitialPayload(Buffer.from(JSON.stringify("not-an-object")).toString("base64")), null);
    });

    it("exports DEFAULT_SUBAGENT_TTL_MS, loads AGY_DISCORD_SUBAGENT_TTL safely, and supports PresenceActivity.party", () => {
        assert.equal(DEFAULT_SUBAGENT_TTL_MS, 600_000);
        assert.equal(loadSubagentTtlMsFromEnv({}), 600_000);
        assert.equal(loadSubagentTtlMsFromEnv({ AGY_DISCORD_SUBAGENT_TTL: " 120 " }), 120_000);
        assert.equal(loadSubagentTtlMsFromEnv({ AGY_DISCORD_SUBAGENT_TTL: "0" }), 600_000);
        assert.equal(loadSubagentTtlMsFromEnv({ AGY_DISCORD_SUBAGENT_TTL: "-10" }), 600_000);
        assert.equal(loadSubagentTtlMsFromEnv({ AGY_DISCORD_SUBAGENT_TTL: "invalid" }), 600_000);
        assert.equal(loadSubagentTtlMsFromEnv({ AGY_DISCORD_SUBAGENT_TTL: "10ms" }), 600_000);
        assert.equal(loadSubagentTtlMsFromEnv({ AGY_DISCORD_SUBAGENT_TTL: "10abc" }), 600_000);

        const activity: PresenceActivity = {
            details: "Agent is thinking...",
            party: { id: "conv-1", size: [2, 3] }
        };
        assert.deepEqual(activity.party, { id: "conv-1", size: [2, 3] });
    });

    it("parses Stage 4 tech stack, branch URL, and custom button env settings with safe fallbacks", () => {
        assert.equal(DEFAULT_CONFIG.techStackIcons, "auto");
        assert.equal(DEFAULT_CONFIG.techStackIconSlot, "small");
        assert.equal(DEFAULT_CONFIG.showBranchUrl, true);

        assert.equal(parseTechStackIcons(" AUTO "), "auto");
        assert.equal(parseTechStackIcons("true"), true);
        assert.equal(parseTechStackIcons("1"), true);
        assert.equal(parseTechStackIcons("false"), false);
        assert.equal(parseTechStackIcons("0"), false);
        assert.equal(parseTechStackIcons(true), true);
        assert.equal(parseTechStackIcons("invalid"), undefined);
        assert.equal(parseTechStackIcons(123), undefined);

        assert.equal(parseTechStackIconSlot(" LARGE "), "large");
        assert.equal(parseTechStackIconSlot("Small"), "small");
        assert.equal(parseTechStackIconSlot("medium"), undefined);
        assert.equal(parseTechStackIconSlot(null), undefined);

        const loaded = loadConfigFromEnv({
            AGY_DISCORD_TECH_STACK_ICONS: "true",
            AGY_DISCORD_TECH_STACK_ICON_SLOT: "large",
            AGY_DISCORD_SHOW_BRANCH_URL: "false",
            AGY_DISCORD_CUSTOM_BUTTON_LABEL: "  Docs  ",
            AGY_DISCORD_CUSTOM_BUTTON_URL: " https://example.com/docs "
        });
        assert.equal(loaded.techStackIcons, true);
        assert.equal(loaded.techStackIconSlot, "large");
        assert.equal(loaded.showBranchUrl, false);
        assert.equal(loaded.customButtonLabel, "Docs");
        assert.equal(loaded.customButtonUrl, "https://example.com/docs");

        const blankCustom = loadConfigFromEnv({
            AGY_DISCORD_TECH_STACK_ICONS: "bad",
            AGY_DISCORD_TECH_STACK_ICON_SLOT: "bad",
            AGY_DISCORD_SHOW_BRANCH_URL: "bad",
            AGY_DISCORD_CUSTOM_BUTTON_LABEL: "   ",
            AGY_DISCORD_CUSTOM_BUTTON_URL: ""
        });
        assert.equal(blankCustom.techStackIcons, "auto");
        assert.equal(blankCustom.techStackIconSlot, "small");
        assert.equal(blankCustom.showBranchUrl, true);
        assert.equal("customButtonLabel" in blankCustom, false);
        assert.equal("customButtonUrl" in blankCustom, false);
    });

    it("loads Stage 5 webhookUrl and notifyMinSeconds from env vars with safe fallbacks", () => {
        assert.equal(DEFAULT_CONFIG.notifyMinSeconds, 180);
        assert.equal("webhookUrl" in DEFAULT_CONFIG, false);

        const loaded = loadConfigFromEnv({
            AGY_DISCORD_WEBHOOK_URL: "  https://discord.com/api/webhooks/123456789/token-abc  ",
            AGY_DISCORD_NOTIFY_MIN_SECONDS: "45"
        });
        assert.equal(loaded.webhookUrl, "https://discord.com/api/webhooks/123456789/token-abc");
        assert.equal(loaded.notifyMinSeconds, 45);

        const invalid = loadConfigFromEnv({
            AGY_DISCORD_WEBHOOK_URL: "   ",
            AGY_DISCORD_NOTIFY_MIN_SECONDS: "0"
        });
        assert.equal("webhookUrl" in invalid, false);
        assert.equal(invalid.notifyMinSeconds, 180);

        const nonNumeric = loadConfigFromEnv({
            AGY_DISCORD_NOTIFY_MIN_SECONDS: "12s"
        });
        assert.equal(nonNumeric.notifyMinSeconds, 180);
    });

    it("loads logEnabled from AGY_DISCORD_LOG_ENABLED with safe true fallback", () => {
        assert.equal(DEFAULT_CONFIG.logEnabled, true);
        assert.equal(loadConfigFromEnv({}).logEnabled, true);
        assert.equal(loadConfigFromEnv({ AGY_DISCORD_LOG_ENABLED: "false" }).logEnabled, false);
        assert.equal(loadConfigFromEnv({ AGY_DISCORD_LOG_ENABLED: " 0 " }).logEnabled, false);
        assert.equal(loadConfigFromEnv({ AGY_DISCORD_LOG_ENABLED: "TRUE" }).logEnabled, true);
        assert.equal(loadConfigFromEnv({ AGY_DISCORD_LOG_ENABLED: "1" }).logEnabled, true);
        assert.equal(loadConfigFromEnv({ AGY_DISCORD_LOG_ENABLED: "invalid" }).logEnabled, true);
        assert.equal(loadConfigFromEnv({ AGY_DISCORD_LOG_ENABLED: "   " }).logEnabled, true);
    });
});

