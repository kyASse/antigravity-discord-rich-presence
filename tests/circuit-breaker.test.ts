import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CircuitBreaker } from "../src/circuit-breaker.js";

describe("CircuitBreaker", () => {
    it("starts closed and stays closed for fewer than failThreshold failures", () => {
        let nowMs = 1_000_000;
        const breaker = new CircuitBreaker({ now: () => nowMs });

        assert.equal(breaker.canAttempt(), true);
        assert.deepEqual(breaker.getSnapshot(), {
            open: false,
            failCount: 0,
            cooldownUntil: 0,
            remainingMs: 0,
            lastError: undefined
        });

        breaker.recordFailure("timeout-1");
        assert.equal(breaker.canAttempt(), true);
        assert.deepEqual(breaker.getSnapshot(), {
            open: false,
            failCount: 1,
            cooldownUntil: 0,
            remainingMs: 0,
            lastError: "timeout-1"
        });

        breaker.recordFailure("timeout-2");
        assert.equal(breaker.canAttempt(), true);
        assert.deepEqual(breaker.getSnapshot(), {
            open: false,
            failCount: 2,
            cooldownUntil: 0,
            remainingMs: 0,
            lastError: "timeout-2"
        });
    });

    it("opens on 3rd failure with 30_000ms cooldown and doubles up to 300_000ms on half-open failures", () => {
        let nowMs = 1_000_000;
        const breaker = new CircuitBreaker({ now: () => nowMs });

        breaker.recordFailure("err-1");
        breaker.recordFailure("err-2");
        breaker.recordFailure("git_timeout");

        assert.equal(breaker.canAttempt(), false);
        assert.deepEqual(breaker.getSnapshot(), {
            open: true,
            failCount: 3,
            cooldownUntil: 1_030_000,
            remainingMs: 30_000,
            lastError: "git_timeout"
        });

        nowMs += 15_000;
        assert.equal(breaker.canAttempt(), false);
        assert.equal(breaker.getSnapshot().remainingMs, 15_000);

        // Cooldown expires -> half-open probe allowed
        nowMs += 15_000;
        assert.equal(breaker.canAttempt(), true);
        assert.equal(breaker.getSnapshot().open, false);
        assert.equal(breaker.getSnapshot().remainingMs, 0);

        // 4th failure -> 60_000ms
        breaker.recordFailure("half-open-fail-4");
        assert.equal(breaker.canAttempt(), false);
        assert.equal(breaker.getSnapshot().remainingMs, 60_000);

        // 5th failure -> 120_000ms
        nowMs += 60_000;
        assert.equal(breaker.canAttempt(), true);
        breaker.recordFailure("half-open-fail-5");
        assert.equal(breaker.getSnapshot().remainingMs, 120_000);

        // 6th failure -> 240_000ms
        nowMs += 120_000;
        breaker.recordFailure("half-open-fail-6");
        assert.equal(breaker.getSnapshot().remainingMs, 240_000);

        // 7th failure -> capped at 300_000ms (480_000ms capped)
        nowMs += 240_000;
        breaker.recordFailure("half-open-fail-7");
        assert.equal(breaker.getSnapshot().remainingMs, 300_000);

        // 8th failure -> still capped at 300_000ms
        nowMs += 300_000;
        breaker.recordFailure("half-open-fail-8");
        assert.equal(breaker.getSnapshot().remainingMs, 300_000);
    });

    it("resets failCount, cooldownUntil, and lastError on recordSuccess() and reset()", () => {
        let nowMs = 500_000;
        const breaker = new CircuitBreaker({ now: () => nowMs });

        breaker.recordFailure("err-1");
        breaker.recordFailure("err-2");
        breaker.recordFailure("err-3");
        assert.equal(breaker.canAttempt(), false);

        // Simulate half-open probe succeeding
        nowMs += 30_000;
        assert.equal(breaker.canAttempt(), true);
        breaker.recordSuccess();

        assert.equal(breaker.canAttempt(), true);
        assert.deepEqual(breaker.getSnapshot(), {
            open: false,
            failCount: 0,
            cooldownUntil: 0,
            remainingMs: 0,
            lastError: undefined
        });

        // Open again and verify reset() clears immediately without waiting
        breaker.recordFailure("a");
        breaker.recordFailure("b");
        breaker.recordFailure("c");
        assert.equal(breaker.canAttempt(), false);

        breaker.reset();
        assert.equal(breaker.canAttempt(), true);
        assert.deepEqual(breaker.getSnapshot(), {
            open: false,
            failCount: 0,
            cooldownUntil: 0,
            remainingMs: 0,
            lastError: undefined
        });
    });

    it("supports custom options and sanitizes multiline/sensitive failure reasons", () => {
        let nowMs = 10_000;
        const breaker = new CircuitBreaker({
            failThreshold: 2,
            baseCooldownMs: 5_000,
            maxCooldownMs: 8_000,
            now: () => nowMs
        });

        breaker.recordFailure("line1\r\nline2 https://discord.com/api/webhooks/123456/secretTokenHere");
        assert.equal(breaker.canAttempt(), true);

        breaker.recordFailure("https://user:pass@example.com/repo.git");
        assert.equal(breaker.canAttempt(), false);
        assert.equal(breaker.getSnapshot().remainingMs, 5_000);
        const err = breaker.getSnapshot().lastError ?? "";
        assert.ok(!err.includes("pass@"));
        assert.ok(!err.includes("\n"));

        nowMs += 5_000;
        breaker.recordFailure("line1\nline2");
        assert.equal(breaker.getSnapshot().remainingMs, 8_000);
        assert.equal(breaker.getSnapshot().lastError, "line1 line2");
    });
});
