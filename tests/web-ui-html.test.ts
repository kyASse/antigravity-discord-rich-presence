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

    it("submits only dirty config fields on Save and resets cleanly when the active workspace disappears", async () => {
        const html = renderControlCenterHtml({
            csrfToken: "csrf-test-123",
            version: "2.0.0"
        });
        const script = extractInlineScript(html);

        class FakeClassList {
            private readonly set = new Set<string>();
            add(cls: string) { this.set.add(cls); }
            remove(cls: string) { this.set.delete(cls); }
            toggle(cls: string, force?: boolean) {
                if (force === undefined) {
                    if (this.set.has(cls)) { this.set.delete(cls); return false; }
                    this.set.add(cls); return true;
                }
                if (force) this.set.add(cls); else this.set.delete(cls);
                return force;
            }
            contains(cls: string) { return this.set.has(cls); }
        }

        class FakeElement {
            tagName: string;
            value = "";
            checked = false;
            disabled = false;
            textContent = "";
            open = false;
            children: FakeElement[] = [];
            classList = new FakeClassList();
            attrs = new Map<string, string>();
            listeners = new Map<string, Array<() => unknown>>();
            constructor(tagName = "div") { this.tagName = tagName; }
            setAttribute(k: string, v: string) { this.attrs.set(k, v); }
            getAttribute(k: string) { return this.attrs.get(k) ?? null; }
            removeAttribute(k: string) { this.attrs.delete(k); }
            addEventListener(type: string, fn: () => unknown) {
                const list = this.listeners.get(type) ?? [];
                list.push(fn);
                this.listeners.set(type, list);
            }
            async dispatch(type: string) {
                for (const fn of this.listeners.get(type) ?? []) {
                    await fn();
                }
            }
            replaceChildren(...nodes: FakeElement[]) { this.children = nodes; }
            append(...nodes: FakeElement[]) { this.children.push(...nodes); }
        }

        const elements = new Map<string, FakeElement>();
        const getEl = (id: string) => {
            let existing = elements.get(id);
            if (!existing) {
                existing = new FakeElement();
                elements.set(id, existing);
            }
            return existing;
        };

        const profileButtons = ["stealth", "balanced", "showcase"].map((profile) => {
            const btn = new FakeElement("button");
            btn.setAttribute("data-profile", profile);
            return btn;
        });

        const csrfMeta = new FakeElement("meta");
        csrfMeta.setAttribute("content", "csrf-test-123");

        const wsSnapshot = {
            daemon: {
                version: "2.0.0",
                pid: 123,
                uptimeSeconds: 10,
                discordConnected: true,
                reconnectAttempt: 0,
                logEnabled: true,
                status: "IDLE",
                activeWorkspaces: 1,
                activeSubagents: 0,
                effectivePrivacyProfile: "stealth"
            },
            preview: null,
            workspaces: [
                {
                    key: "ws_1234567890abcdef",
                    name: "demo-repo",
                    displayPath: "<USER_HOME>/demo-repo",
                    status: "IDLE",
                    activeSubagents: 0,
                    effectivePrivacyProfile: "balanced",
                    hasWorkspaceConfig: false,
                    workspaceOverrides: {},
                    gitBreaker: { open: false, failCount: 0, remainingMs: 0 }
                }
            ],
            globalConfig: {
                privacyProfile: "balanced",
                showRepoButton: true,
                showBranchUrl: false,
                customButtonLabel: "Docs",
                customButtonUrl: "https://example.com/docs",
                idleTimeoutSeconds: 120,
                notifyMinSeconds: 90,
                logEnabled: true
            },
            effectiveConfig: {
                privacyProfile: "stealth",
                showRepoButton: true,
                showBranchUrl: false,
                techStackIcons: "auto",
                techStackIconSlot: "small",
                customButtonLabel: "Docs",
                customButtonUrl: "https://example.com/docs",
                idleTimeoutSeconds: 45,
                notifyMinSeconds: 90,
                logEnabled: true
            },
            envOverriddenKeys: ["idleTimeoutSeconds", "privacyProfile", "privacyMode"],
            webhook: { configured: false },
            webhookBreakers: []
        };

        let nextStateResponse = wsSnapshot;
        const postedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
        const timers: Array<() => void> = [];

        const fakeDocument = {
            visibilityState: "visible",
            querySelector: (selector: string) =>
                selector === 'meta[name="agy-csrf"]' ? csrfMeta : null,
            querySelectorAll: (selector: string) =>
                selector === ".segmented-btn[data-profile]" ? profileButtons : [],
            getElementById: (id: string) => getEl(id),
            createElement: (tag: string) => new FakeElement(tag),
            addEventListener: () => {}
        };

        const fakeFetch = async (url: string, init?: { method?: string; body?: string }) => {
            if (init?.method === "POST") {
                const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
                postedPayloads.push({ url, body });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, state: nextStateResponse })
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => nextStateResponse
            };
        };

        const run = new Function(
            "document",
            "fetch",
            "setInterval",
            "clearInterval",
            script
        );
        run(
            fakeDocument,
            fakeFetch,
            (fn: () => void) => {
                timers.push(fn);
                return timers.length;
            },
            () => {}
        );
        await new Promise((resolve) => setImmediate(resolve));

        // 1. No-op Save sends nothing
        await getEl("btn-save-config").dispatch("click");
        assert.equal(postedPayloads.length, 0);
        assert.equal(getEl("config-feedback").textContent, "No changes to save.");

        // 2. Switch to workspace scope, toggle only showRepoButton -> sends ONLY showRepoButton
        getEl("scope-select").value = "ws:ws_1234567890abcdef";
        await getEl("scope-select").dispatch("change");
        assert.equal(getEl("cfg-logEnabled").disabled, true);
        getEl("cfg-showRepoButton").checked = false;
        await getEl("cfg-showRepoButton").dispatch("change");
        assert.equal(getEl("config-dirty-indicator").classList.contains("hidden"), false);

        await getEl("btn-save-config").dispatch("click");
        assert.equal(postedPayloads.length, 1);
        assert.deepEqual(postedPayloads[0], {
            url: "api/config",
            body: {
                scope: "workspace",
                workspaceKey: "ws_1234567890abcdef",
                updates: { showRepoButton: false }
            }
        });
        assert.equal(getEl("config-dirty-indicator").classList.contains("hidden"), true);

        // 3. Edit workspace field, then workspace disappears on poll -> resets cleanly to Global
        getEl("cfg-showBranchUrl").checked = true;
        await getEl("cfg-showBranchUrl").dispatch("change");
        assert.equal(getEl("config-dirty-indicator").classList.contains("hidden"), false);

        nextStateResponse = {
            ...wsSnapshot,
            workspaces: [],
            daemon: { ...wsSnapshot.daemon, activeWorkspaces: 0 }
        };
        await getEl("btn-refresh-all").dispatch("click");
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(getEl("scope-select").value, "global");
        assert.equal(getEl("cfg-logEnabled").disabled, false);
        assert.equal(getEl("cfg-showBranchUrl").checked, false);
        assert.equal(getEl("config-dirty-indicator").classList.contains("hidden"), true);
        assert.equal(
            getEl("config-feedback").textContent,
            "Active workspace closed; switched back to Global scope."
        );

        // Clicking Save after fallback must NOT write stale workspace edits into Global
        await getEl("btn-save-config").dispatch("click");
        assert.equal(postedPayloads.length, 1);

        // 4. Clearing optional string in Global sends removeKeys only
        getEl("cfg-customButtonLabel").value = "   ";
        await getEl("cfg-customButtonLabel").dispatch("input");
        await getEl("btn-save-config").dispatch("click");
        assert.equal(postedPayloads.length, 2);
        assert.deepEqual(postedPayloads[1], {
            url: "api/config",
            body: {
                scope: "global",
                updates: {},
                removeKeys: ["customButtonLabel"]
            }
        });

        // 5. Changing privacyProfile sends coupled privacyProfile + privacyMode only
        await profileButtons[2].dispatch("click");
        await getEl("btn-save-config").dispatch("click");
        assert.equal(postedPayloads.length, 3);
        assert.deepEqual(postedPayloads[2], {
            url: "api/config",
            body: {
                scope: "global",
                updates: {
                    privacyProfile: "showcase",
                    privacyMode: false
                }
            }
        });
    });
});
