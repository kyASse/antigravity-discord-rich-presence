import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderControlCenterHtml } from "../src/web-ui-html.js";

function extractInlineScript(html: string): string {
    const match = /<script>([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(match, "Expected an inline <script> block in rendered HTML");
    return match[1];
}

function extractInlineStyle(html: string): string {
    const match = /<style>([\s\S]*?)<\/style>/i.exec(html);
    assert.ok(match, "Expected an inline <style> block in rendered HTML");
    return match[1];
}

describe("Control Center HTML Renderer (src/web-ui-html.ts)", () => {
    it("escapes csrfToken and version for safe HTML attribute and text embedding", () => {
        const maliciousToken = '"><script>alert(1)</script><meta name="x" content="';
        const maliciousVersion = '<img src=x onerror=1>&"quoted"\'single\'';

        const html = renderControlCenterHtml({
            csrfToken: maliciousToken,
            version: maliciousVersion
        });

        assert.ok(
            html.includes(
                '<meta name="agy-csrf" content="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;meta name=&quot;x&quot; content=&quot;">'
            ),
            "Expected <meta name=\"agy-csrf\"> with fully escaped csrfToken"
        );
        assert.ok(
            html.includes("&lt;img src=x onerror=1&gt;&amp;&quot;quoted&quot;&#39;single&#39;"),
            "Expected version string to be HTML-escaped"
        );
        assert.equal(html.includes("<script>alert(1)</script>"), false);
        assert.equal(html.includes("<img src=x onerror=1>"), false);
    });

    it("enforces strict CSP compatibility with zero external resources and zero innerHTML", () => {
        const html = renderControlCenterHtml({
            csrfToken: "test-csrf-token",
            version: "2.0.0"
        });

        assert.equal(/https?:\/\//i.test(html), false, "HTML must not contain any http:// or https:// URLs");
        assert.equal(/<script[^>]+src=/i.test(html), false, "HTML must not load external scripts");
        assert.equal(/<link[^>]+rel=["']stylesheet/i.test(html), false, "HTML must not link external stylesheets");
        assert.equal(/@import\b/i.test(html), false, "CSS must not use @import");
        assert.equal(/\binnerHTML\b/.test(html), false, "HTML/JS must never reference or assign innerHTML");
        assert.equal(/\bouterHTML\b/.test(html), false, "HTML/JS must never use outerHTML");
        assert.equal(/\binsertAdjacentHTML\b/.test(html), false, "HTML/JS must never use insertAdjacentHTML");
    });

    it("uses strict relative URLs for all API endpoints and assets", () => {
        const html = renderControlCenterHtml({
            csrfToken: "abc123",
            version: "2.0.0"
        });
        const script = extractInlineScript(html);

        const requiredRelativePaths = [
            "api/state",
            "api/logs",
            "api/config",
            "api/actions/reconnect",
            "api/actions/clear",
            "api/actions/test-webhook",
            "assets/"
        ];

        for (const relPath of requiredRelativePaths) {
            assert.ok(script.includes(relPath), `Expected inline JS to reference relative path ${relPath}`);
        }

        assert.equal(/["']\/api\//.test(script), false, "API URLs must be relative, not root-relative /api/");
        assert.equal(/["']\/assets\//.test(script), false, "Asset URLs must be relative, not root-relative /assets/");
    });

    it("produces syntactically valid inline JavaScript and auto light/dark CSS", () => {
        const html = renderControlCenterHtml({
            csrfToken: "abc123",
            version: "2.0.0"
        });
        const script = extractInlineScript(html);
        const style = extractInlineStyle(html);

        assert.doesNotThrow(() => {
            // Validates JS syntax without executing DOM side effects.
            new Function(script);
        }, "Inline <script> must be syntactically valid JavaScript");

        assert.ok(style.includes("@media (prefers-color-scheme: dark)"), "Expected dark mode media query");
        assert.ok(html.includes('name="viewport"'), "Expected responsive viewport meta tag");
    });

    it("includes visibility-aware polling, CSRF POST headers, and all 5 Control Center sections", () => {
        const html = renderControlCenterHtml({
            csrfToken: "abc123",
            version: "2.0.0"
        });

        // Visibility-aware polling & intervals
        assert.ok(html.includes("document.visibilityState"), "Expected document.visibilityState check");
        assert.ok(html.includes("visibilitychange"), "Expected visibilitychange listener");
        assert.ok(html.includes("2000"), "Expected 2000ms state polling interval");
        assert.ok(html.includes("4000"), "Expected 4000ms logs polling interval");

        // CSRF and JSON headers
        assert.ok(html.includes("X-Agy-Csrf-Token"), "Expected X-Agy-Csrf-Token header");
        assert.ok(html.includes("Content-Type"), "Expected Content-Type header");
        assert.ok(html.includes("application/json"), "Expected application/json media type");

        // Section 1 & 2: Header + Live Discord Card Preview
        assert.ok(html.includes("Force Reconnect"));
        assert.ok(html.includes("Clear Presence"));

        // Section 3: Settings Editor
        assert.ok(html.includes("stealth"));
        assert.ok(html.includes("balanced"));
        assert.ok(html.includes("showcase"));
        assert.ok(html.includes("showRepoButton"));
        assert.ok(html.includes("showBranchUrl"));
        assert.ok(html.includes("techStackIcons"));
        assert.ok(html.includes("techStackIconSlot"));
        assert.ok(html.includes("customButtonLabel"));
        assert.ok(html.includes("customButtonUrl"));
        assert.ok(html.includes("idleTimeoutSeconds"));
        assert.ok(html.includes("notifyMinSeconds"));
        assert.ok(html.includes("logEnabled"));
        assert.ok(html.includes("Overridden by env"));
        assert.ok(html.includes("Save Config"));

        // Section 4: Webhook Studio
        assert.ok(html.includes('type="password"'));
        assert.ok(html.includes("Test Webhook"));
        assert.ok(html.includes("Remove"));

        // Section 5: Diagnostics & Logs
        assert.ok(html.includes("Refresh"));
    });
});
