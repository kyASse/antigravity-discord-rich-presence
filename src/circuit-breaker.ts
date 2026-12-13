export interface CircuitBreakerOptions {
    failThreshold?: number;
    baseCooldownMs?: number;
    maxCooldownMs?: number;
    now?: () => number;
}

export interface CircuitBreakerSnapshot {
    open: boolean;
    failCount: number;
    cooldownUntil: number;
    remainingMs: number;
    lastError?: string;
}

const DEFAULT_FAIL_THRESHOLD = 3;
const DEFAULT_BASE_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_COOLDOWN_MS = 300_000;
const MAX_EXPONENT_SHIFT = 4;
const MAX_ERROR_LENGTH = 256;

function sanitizeFailureReason(reason: string): string | undefined {
    const collapsed = reason.replace(/[\r\n]+/g, " ").trim();
    if (!collapsed) {
        return undefined;
    }

    let sanitized = collapsed.replace(
        /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[^\s"']+/gi,
        "https://discord.com/api/webhooks/***/***"
    );
    sanitized = sanitized.replace(/(https?:\/\/)[^/\s@]+@/gi, "$1***@");

    if (sanitized.length > MAX_ERROR_LENGTH) {
        return sanitized.slice(0, MAX_ERROR_LENGTH);
    }
    return sanitized;
}

/**
 * Deterministic circuit breaker with exponential cooldown backoff and zero internal timers.
 */
export class CircuitBreaker {
    private readonly failThreshold: number;
    private readonly baseCooldownMs: number;
    private readonly maxCooldownMs: number;
    private readonly now: () => number;

    private failCount = 0;
    private cooldownUntil = 0;
    private lastError?: string;
    private lastFailureAt = 0;

    constructor(options?: CircuitBreakerOptions) {
        const threshold = options?.failThreshold;
        this.failThreshold =
            typeof threshold === "number" && Number.isFinite(threshold) && threshold >= 1
                ? Math.floor(threshold)
                : DEFAULT_FAIL_THRESHOLD;

        const baseCooldown = options?.baseCooldownMs;
        this.baseCooldownMs =
            typeof baseCooldown === "number" && Number.isFinite(baseCooldown) && baseCooldown >= 0
                ? baseCooldown
                : DEFAULT_BASE_COOLDOWN_MS;

        const maxCooldown = options?.maxCooldownMs;
        const resolvedMax =
            typeof maxCooldown === "number" && Number.isFinite(maxCooldown) && maxCooldown >= 0
                ? maxCooldown
                : DEFAULT_MAX_COOLDOWN_MS;
        this.maxCooldownMs = Math.max(this.baseCooldownMs, resolvedMax);

        this.now = options?.now ?? (() => Date.now());
    }

    /**
     * Returns true when closed or when the cooldown has elapsed (half-open probe allowed).
     */
    canAttempt(): boolean {
        if (this.cooldownUntil === 0) {
            return true;
        }
        return this.now() >= this.cooldownUntil;
    }

    /**
     * Resets failure state after a successful operation or half-open probe.
     */
    recordSuccess(): void {
        this.failCount = 0;
        this.cooldownUntil = 0;
        this.lastError = undefined;
    }

    /**
     * Records a failure and opens (or extends) the cooldown window once `failThreshold` is reached.
     */
    recordFailure(reason?: string): void {
        const ts = this.now();
        this.failCount += 1;
        this.lastFailureAt = ts;

        if (typeof reason === "string") {
            this.lastError = sanitizeFailureReason(reason);
        }

        if (this.failCount >= this.failThreshold) {
            const exponent = Math.min(MAX_EXPONENT_SHIFT, this.failCount - this.failThreshold);
            const cooldownMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * Math.pow(2, exponent));
            this.cooldownUntil = ts + cooldownMs;
        }
    }

    /**
     * Clears all failure counters, timestamps, and active cooldowns.
     */
    reset(): void {
        this.failCount = 0;
        this.cooldownUntil = 0;
        this.lastError = undefined;
        this.lastFailureAt = 0;
    }

    /**
     * Returns a point-in-time snapshot of the breaker state.
     */
    getSnapshot(): CircuitBreakerSnapshot {
        const ts = this.now();
        const remainingMs = this.cooldownUntil > ts ? this.cooldownUntil - ts : 0;
        return {
            open: remainingMs > 0,
            failCount: this.failCount,
            cooldownUntil: this.cooldownUntil,
            remainingMs,
            lastError: this.lastError
        };
    }
}
