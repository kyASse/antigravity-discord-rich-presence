/**
 * Self-contained Control Center HTML/CSS/JS renderer for the Loopback Sidecar Web UI.
 * Pure L1 module with zero external runtime dependencies and strict CSP compatibility.
 */

export interface RenderControlCenterOptions {
    csrfToken: string;
    version: string;
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/**
 * Renders the self-contained Control Center HTML document with embedded CSS and vanilla JS.
 * All dynamic interpolation uses HTML escaping on the server and safe DOM APIs on the client.
 */
export function renderControlCenterHtml(options: RenderControlCenterOptions): string {
    const escapedToken = escapeHtml(options.csrfToken);
    const escapedVersion = escapeHtml(options.version);

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="agy-csrf" content="${escapedToken}">
<title>Antigravity Discord Rich Presence</title>
<style>
:root {
    --bg: #f2f3f5;
    --surface: #ffffff;
    --surface-subtle: #ebedef;
    --card-bg: #ffffff;
    --card-border: #e3e5e8;
    --border: #dcdfe4;
    --text: #1e1f22;
    --text-muted: #4e5058;
    --text-faint: #6d6f78;
    --accent: #5865f2;
    --accent-hover: #4752c4;
    --accent-soft: rgba(88, 101, 242, 0.12);
    --success: #1f8b4c;
    --success-soft: rgba(31, 139, 76, 0.12);
    --warning: #b87300;
    --warning-soft: rgba(184, 115, 0, 0.14);
    --danger: #c62828;
    --danger-soft: rgba(198, 40, 40, 0.12);
    --input-bg: #f7f8fa;
    --mono-bg: #f5f6f8;
    --shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

@media (prefers-color-scheme: dark) {
    :root {
        --bg: #111214;
        --surface: #1e1f22;
        --surface-subtle: #2b2d31;
        --card-bg: #2b2d31;
        --card-border: #3f4147;
        --border: #35373c;
        --text: #f2f3f5;
        --text-muted: #b5bac1;
        --text-faint: #949ba4;
        --accent: #5865f2;
        --accent-hover: #6d78f8;
        --accent-soft: rgba(88, 101, 242, 0.22);
        --success: #23a55a;
        --success-soft: rgba(35, 165, 90, 0.18);
        --warning: #f0b232;
        --warning-soft: rgba(240, 178, 50, 0.18);
        --danger: #f23f42;
        --danger-soft: rgba(242, 63, 66, 0.18);
        --input-bg: #1e1f22;
        --mono-bg: #111214;
        --shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
    }
}

* {
    box-sizing: border-box;
}

html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
}

.app {
    max-width: 560px;
    min-width: 280px;
    margin: 0 auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    box-shadow: var(--shadow);
}

.panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
    flex-wrap: wrap;
}

.panel-title {
    margin: 0;
    font-size: 12px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
}

.header-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.brand-group {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex-wrap: wrap;
}

.brand-title {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: -0.01em;
}

.version-badge {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 6px;
    border-radius: 999px;
    background: var(--surface-subtle);
    color: var(--text-muted);
    border: 1px solid var(--border);
}

.header-controls {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: var(--surface-subtle);
    color: var(--text-muted);
    border: 1px solid var(--border);
    max-width: 100%;
}

.status-pill[data-tone="connected"] {
    background: var(--success-soft);
    color: var(--success);
    border-color: transparent;
}

.status-pill[data-tone="reconnecting"] {
    background: var(--warning-soft);
    color: var(--warning);
    border-color: transparent;
}

.status-pill[data-tone="disconnected"] {
    background: var(--danger-soft);
    color: var(--danger);
    border-color: transparent;
}

.status-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    flex-shrink: 0;
}

.btn {
    appearance: none;
    border: 1px solid var(--border);
    background: var(--surface-subtle);
    color: var(--text);
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
    padding: 6px 10px;
    border-radius: 6px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    transition: background-color 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
    text-decoration: none;
}

.btn:hover:not(:disabled) {
    border-color: var(--text-faint);
}

.btn:disabled {
    opacity: 0.52;
    cursor: not-allowed;
}

.btn-primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #ffffff;
}

.btn-primary:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: var(--accent-hover);
}

.btn-danger {
    color: var(--danger);
    border-color: var(--danger-soft);
    background: var(--danger-soft);
}

.btn-sm {
    padding: 4px 8px;
    font-size: 11px;
}

.discord-card {
    background: var(--card-bg);
    border: 1px solid var(--card-border);
    border-radius: 8px;
    padding: 12px;
}

.discord-card-kicker {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-faint);
    margin-bottom: 8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}

.discord-body {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-width: 0;
}

.icon-stack {
    position: relative;
    width: 60px;
    height: 60px;
    flex-shrink: 0;
}

.icon-large {
    width: 60px;
    height: 60px;
    border-radius: 10px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
}

.icon-large img,
.icon-small img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
}

.icon-small {
    position: absolute;
    right: -4px;
    bottom: -4px;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--card-bg);
    border: 2px solid var(--card-bg);
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
}

.icon-fallback {
    font-weight: 700;
    font-size: 16px;
    color: var(--accent);
    user-select: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
}

.icon-small .icon-fallback {
    font-size: 10px;
    background: var(--surface-subtle);
}

.discord-meta {
    min-width: 0;
    flex: 1;
}

.discord-app-name {
    font-size: 13px;
    font-weight: 700;
    color: var(--text);
}

.discord-line {
    font-size: 12px;
    color: var(--text-muted);
    overflow-wrap: anywhere;
    margin-top: 2px;
}

.discord-timer {
    font-size: 11px;
    font-weight: 600;
    color: var(--success);
    margin-top: 3px;
    font-variant-numeric: tabular-nums;
}

.party-badge {
    display: inline-block;
    margin-top: 6px;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 11px;
    font-weight: 600;
}

.preview-buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 10px;
}

.preview-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 5px 10px;
    border-radius: 5px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    color: var(--text);
    font-size: 11px;
    font-weight: 600;
    text-decoration: none;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.preview-empty {
    color: var(--text-faint);
    font-size: 12px;
    padding: 6px 0;
}

.action-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 10px;
}

.feedback {
    font-size: 11px;
    font-weight: 500;
    color: var(--text-muted);
    min-height: 16px;
    margin-top: 6px;
    overflow-wrap: anywhere;
}

.feedback[data-tone="ok"] {
    color: var(--success);
}

.feedback[data-tone="error"] {
    color: var(--danger);
}

.field-group {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.field-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.field-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
    gap: 8px;
}

.field-label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
}

.field-label {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
}

.env-badge {
    font-size: 10px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--warning-soft);
    color: var(--warning);
}

.input, .select {
    width: 100%;
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--input-bg);
    color: var(--text);
    font-family: inherit;
    font-size: 12px;
}

.input:focus, .select:focus {
    outline: 2px solid var(--accent-soft);
    border-color: var(--accent);
}

.input:disabled, .select:disabled {
    opacity: 0.55;
    cursor: not-allowed;
}

.toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 6px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
}

.toggle-row.is-disabled {
    opacity: 0.6;
}

.toggle-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.toggle-hint {
    font-size: 11px;
    color: var(--text-faint);
}

.segmented {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 3px;
}

.segmented-btn {
    appearance: none;
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font-family: inherit;
    font-size: 11px;
    font-weight: 600;
    padding: 5px 6px;
    border-radius: 5px;
    cursor: pointer;
    text-transform: capitalize;
}

.segmented-btn.is-active {
    background: var(--accent);
    color: #ffffff;
}

.hint-banner {
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--warning-soft);
    color: var(--warning);
    font-size: 11px;
    font-weight: 600;
    margin-bottom: 8px;
}

.scope-hint {
    font-size: 11px;
    color: var(--text-faint);
    overflow-wrap: anywhere;
}

.diag-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
    gap: 8px;
    margin-bottom: 10px;
}

.diag-item {
    padding: 7px 8px;
    border-radius: 6px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    min-width: 0;
}

.diag-label {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-faint);
}

.diag-value {
    font-size: 12px;
    font-weight: 700;
    color: var(--text);
    margin-top: 2px;
    overflow-wrap: anywhere;
}

.breaker-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 10px;
}

.breaker-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11px;
    padding: 5px 8px;
    border-radius: 6px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
}

.logs-details {
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--mono-bg);
}

.logs-summary {
    cursor: pointer;
    padding: 7px 10px;
    font-size: 12px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    user-select: none;
}

.logs-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 10px;
    border-top: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
    background: var(--surface-subtle);
}

.logs-output {
    margin: 0;
    padding: 8px 10px;
    max-height: 220px;
    overflow: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    line-height: 1.4;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--text-muted);
}

.hidden {
    display: none !important;
}
</style>
</head>
<body>
<main class="app">
    <header class="panel">
        <div class="header-bar">
            <div class="brand-group">
                <h1 class="brand-title">Antigravity Presence</h1>
                <span id="header-version" class="version-badge">v${escapedVersion}</span>
            </div>
            <div class="header-controls">
                <span id="connection-pill" class="status-pill" data-tone="disconnected">
                    <span class="status-dot"></span>
                    <span id="connection-text">Disconnected</span>
                </span>
                <button id="btn-refresh-all" type="button" class="btn btn-sm">Refresh</button>
            </div>
        </div>
    </header>

    <section class="panel" aria-label="Live Discord Card Preview">
        <div class="panel-header">
            <h2 class="panel-title">Live Discord Preview</h2>
            <span id="preview-status-badge" class="version-badge">IDLE</span>
        </div>
        <div class="discord-card">
            <div class="discord-card-kicker">
                <span>Rich Presence</span>
                <span id="preview-profile-tag">balanced</span>
            </div>
            <div id="preview-active" class="hidden">
                <div class="discord-body">
                    <div class="icon-stack">
                        <div class="icon-large">
                            <img id="preview-large-img" alt="Large activity icon" class="hidden">
                            <span id="preview-large-fallback" class="icon-fallback">A</span>
                        </div>
                        <div id="preview-small-wrap" class="icon-small hidden">
                            <img id="preview-small-img" alt="Small activity badge" class="hidden">
                            <span id="preview-small-fallback" class="icon-fallback">*</span>
                        </div>
                    </div>
                    <div class="discord-meta">
                        <div class="discord-app-name">Antigravity</div>
                        <div id="preview-details" class="discord-line"></div>
                        <div id="preview-state" class="discord-line"></div>
                        <div id="preview-elapsed" class="discord-timer hidden"></div>
                        <div id="preview-party" class="party-badge hidden"></div>
                    </div>
                </div>
                <div id="preview-buttons" class="preview-buttons hidden"></div>
            </div>
            <div id="preview-empty" class="preview-empty">No active Discord presence.</div>
        </div>
        <div class="action-row">
            <button id="btn-reconnect" type="button" class="btn">Force Reconnect</button>
            <button id="btn-clear" type="button" class="btn btn-danger">Clear Presence</button>
        </div>
        <div id="action-feedback" class="feedback" role="status" aria-live="polite"></div>
    </section>

    <section class="panel" aria-label="Settings Editor">
        <div class="panel-header">
            <h2 class="panel-title">Settings</h2>
            <span id="config-dirty-indicator" class="env-badge hidden">Unsaved changes</span>
        </div>
        <div class="field-group">
            <div class="field-row">
                <label class="field-label" for="scope-select">Scope</label>
                <select id="scope-select" class="select">
                    <option value="global">Global</option>
                </select>
                <div id="scope-hint" class="scope-hint">Applies globally unless overridden by a workspace or env var.</div>
            </div>

            <div class="field-row">
                <div class="field-label-row">
                    <span class="field-label">Privacy Profile</span>
                    <span id="env-badge-privacyProfile" class="env-badge hidden">Overridden by env</span>
                </div>
                <div class="segmented" role="radiogroup" aria-label="Privacy Profile">
                    <button type="button" class="segmented-btn" data-profile="stealth">stealth</button>
                    <button type="button" class="segmented-btn is-active" data-profile="balanced">balanced</button>
                    <button type="button" class="segmented-btn" data-profile="showcase">showcase</button>
                </div>
            </div>

            <div class="toggle-row">
                <div class="toggle-meta">
                    <label class="field-label" for="cfg-showRepoButton">Show Repo Button (showRepoButton)</label>
                    <span id="env-badge-showRepoButton" class="env-badge hidden">Overridden by env</span>
                </div>
                <input id="cfg-showRepoButton" type="checkbox">
            </div>

            <div class="toggle-row">
                <div class="toggle-meta">
                    <label class="field-label" for="cfg-showBranchUrl">Show Branch URL (showBranchUrl)</label>
                    <span id="env-badge-showBranchUrl" class="env-badge hidden">Overridden by env</span>
                </div>
                <input id="cfg-showBranchUrl" type="checkbox">
            </div>

            <div class="field-grid">
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-techStackIcons">Tech Stack Icons (techStackIcons)</label>
                        <span id="env-badge-techStackIcons" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <select id="cfg-techStackIcons" class="select">
                        <option value="auto">auto</option>
                        <option value="true">true</option>
                        <option value="false">false</option>
                    </select>
                </div>
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-techStackIconSlot">Icon Slot (techStackIconSlot)</label>
                        <span id="env-badge-techStackIconSlot" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <select id="cfg-techStackIconSlot" class="select">
                        <option value="small">small</option>
                        <option value="large">large</option>
                    </select>
                </div>
            </div>

            <div class="field-grid">
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-customButtonLabel">Custom Button Label (customButtonLabel)</label>
                        <span id="env-badge-customButtonLabel" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <input id="cfg-customButtonLabel" class="input" type="text" maxlength="32" placeholder="Optional label">
                </div>
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-customButtonUrl">Custom Button URL (customButtonUrl)</label>
                        <span id="env-badge-customButtonUrl" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <input id="cfg-customButtonUrl" class="input" type="text" placeholder="Optional URL">
                </div>
            </div>

            <div class="field-grid">
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-idleTimeoutSeconds">Idle Timeout sec (idleTimeoutSeconds)</label>
                        <span id="env-badge-idleTimeoutSeconds" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <input id="cfg-idleTimeoutSeconds" class="input" type="number" min="1" step="1">
                </div>
                <div class="field-row">
                    <div class="field-label-row">
                        <label class="field-label" for="cfg-notifyMinSeconds">Notify Min sec (notifyMinSeconds)</label>
                        <span id="env-badge-notifyMinSeconds" class="env-badge hidden">Overridden by env</span>
                    </div>
                    <input id="cfg-notifyMinSeconds" class="input" type="number" min="1" step="1">
                </div>
            </div>

            <div id="row-logEnabled" class="toggle-row">
                <div class="toggle-meta">
                    <label class="field-label" for="cfg-logEnabled">File Logging (logEnabled)</label>
                    <span id="log-scope-hint" class="toggle-hint">Global scope only</span>
                    <span id="env-badge-logEnabled" class="env-badge hidden">Overridden by env</span>
                </div>
                <input id="cfg-logEnabled" type="checkbox">
            </div>

            <div class="action-row">
                <button id="btn-save-config" type="button" class="btn btn-primary">Save Config</button>
                <button id="btn-reset-config" type="button" class="btn">Discard Edits</button>
            </div>
            <div id="config-feedback" class="feedback" role="status" aria-live="polite"></div>
        </div>
    </section>

    <section class="panel" aria-label="Webhook Studio">
        <div class="panel-header">
            <h2 class="panel-title">Webhook Studio</h2>
            <span id="webhook-status-pill" class="status-pill">Not configured</span>
        </div>
        <div id="webhook-scope-banner" class="hint-banner hidden">Webhook settings are Global only. Switch Scope to Global to edit or test.</div>
        <div class="field-group">
            <div class="field-row">
                <div class="field-label-row">
                    <label class="field-label" for="webhook-url-input">Discord Webhook URL (write-only)</label>
                    <span id="env-badge-webhookUrl" class="env-badge hidden">Overridden by env</span>
                </div>
                <input id="webhook-url-input" class="input" type="password" autocomplete="new-password" placeholder="discord.com/api/webhooks/...">
            </div>
            <div class="action-row">
                <button id="btn-webhook-save" type="button" class="btn btn-primary">Save</button>
                <button id="btn-webhook-test" type="button" class="btn">Test Webhook</button>
                <button id="btn-webhook-remove" type="button" class="btn btn-danger">Remove</button>
            </div>
            <div id="webhook-feedback" class="feedback" role="status" aria-live="polite"></div>
        </div>
    </section>

    <section class="panel" aria-label="Diagnostics and Logs">
        <div class="panel-header">
            <h2 class="panel-title">Diagnostics &amp; Logs</h2>
        </div>
        <div class="diag-grid">
            <div class="diag-item">
                <div class="diag-label">Version</div>
                <div id="diag-version" class="diag-value">v${escapedVersion}</div>
            </div>
            <div class="diag-item">
                <div class="diag-label">PID</div>
                <div id="diag-pid" class="diag-value">-</div>
            </div>
            <div class="diag-item">
                <div class="diag-label">Uptime</div>
                <div id="diag-uptime" class="diag-value">-</div>
            </div>
            <div class="diag-item">
                <div class="diag-label">Workspaces</div>
                <div id="diag-workspaces" class="diag-value">0</div>
            </div>
            <div class="diag-item">
                <div class="diag-label">Subagents</div>
                <div id="diag-subagents" class="diag-value">0</div>
            </div>
        </div>
        <div class="field-label" style="margin-bottom:6px;">Circuit Breakers</div>
        <div id="breaker-list" class="breaker-list"></div>
        <details id="logs-details" class="logs-details">
            <summary class="logs-summary">
                <span>Recent Logs (Sanitized)</span>
                <span id="logs-status-hint" class="toggle-hint">Collapsed</span>
            </summary>
            <div class="logs-toolbar">
                <span id="logs-meta" class="toggle-hint">Ready</span>
                <button id="btn-refresh-logs" type="button" class="btn btn-sm">Refresh</button>
            </div>
            <pre id="logs-output" class="logs-output">Expand to load logs...</pre>
        </details>
    </section>
</main>
<script>
(() => {
    "use strict";

    const STATE_POLL_MS = 2000;
    const LOGS_POLL_MS = 4000;
    const TIMER_TICK_MS = 1000;
    const ASSET_KEY_RE = /^[a-z0-9_]+$/;

    const csrfMeta = document.querySelector('meta[name="agy-csrf"]');
    const csrfToken = csrfMeta ? (csrfMeta.getAttribute("content") || "") : "";

    const el = {
        headerVersion: document.getElementById("header-version"),
        connectionPill: document.getElementById("connection-pill"),
        connectionText: document.getElementById("connection-text"),
        btnRefreshAll: document.getElementById("btn-refresh-all"),
        previewStatusBadge: document.getElementById("preview-status-badge"),
        previewProfileTag: document.getElementById("preview-profile-tag"),
        previewActive: document.getElementById("preview-active"),
        previewEmpty: document.getElementById("preview-empty"),
        previewLargeImg: document.getElementById("preview-large-img"),
        previewLargeFallback: document.getElementById("preview-large-fallback"),
        previewSmallWrap: document.getElementById("preview-small-wrap"),
        previewSmallImg: document.getElementById("preview-small-img"),
        previewSmallFallback: document.getElementById("preview-small-fallback"),
        previewDetails: document.getElementById("preview-details"),
        previewState: document.getElementById("preview-state"),
        previewElapsed: document.getElementById("preview-elapsed"),
        previewParty: document.getElementById("preview-party"),
        previewButtons: document.getElementById("preview-buttons"),
        btnReconnect: document.getElementById("btn-reconnect"),
        btnClear: document.getElementById("btn-clear"),
        actionFeedback: document.getElementById("action-feedback"),
        scopeSelect: document.getElementById("scope-select"),
        scopeHint: document.getElementById("scope-hint"),
        configDirtyIndicator: document.getElementById("config-dirty-indicator"),
        profileButtons: Array.from(document.querySelectorAll(".segmented-btn[data-profile]")),
        cfgShowRepoButton: document.getElementById("cfg-showRepoButton"),
        cfgShowBranchUrl: document.getElementById("cfg-showBranchUrl"),
        cfgTechStackIcons: document.getElementById("cfg-techStackIcons"),
        cfgTechStackIconSlot: document.getElementById("cfg-techStackIconSlot"),
        cfgCustomButtonLabel: document.getElementById("cfg-customButtonLabel"),
        cfgCustomButtonUrl: document.getElementById("cfg-customButtonUrl"),
        cfgIdleTimeoutSeconds: document.getElementById("cfg-idleTimeoutSeconds"),
        cfgNotifyMinSeconds: document.getElementById("cfg-notifyMinSeconds"),
        cfgLogEnabled: document.getElementById("cfg-logEnabled"),
        rowLogEnabled: document.getElementById("row-logEnabled"),
        btnSaveConfig: document.getElementById("btn-save-config"),
        btnResetConfig: document.getElementById("btn-reset-config"),
        configFeedback: document.getElementById("config-feedback"),
        webhookStatusPill: document.getElementById("webhook-status-pill"),
        webhookScopeBanner: document.getElementById("webhook-scope-banner"),
        webhookUrlInput: document.getElementById("webhook-url-input"),
        btnWebhookSave: document.getElementById("btn-webhook-save"),
        btnWebhookTest: document.getElementById("btn-webhook-test"),
        btnWebhookRemove: document.getElementById("btn-webhook-remove"),
        webhookFeedback: document.getElementById("webhook-feedback"),
        diagVersion: document.getElementById("diag-version"),
        diagPid: document.getElementById("diag-pid"),
        diagUptime: document.getElementById("diag-uptime"),
        diagWorkspaces: document.getElementById("diag-workspaces"),
        diagSubagents: document.getElementById("diag-subagents"),
        breakerList: document.getElementById("breaker-list"),
        logsDetails: document.getElementById("logs-details"),
        logsStatusHint: document.getElementById("logs-status-hint"),
        logsMeta: document.getElementById("logs-meta"),
        logsOutput: document.getElementById("logs-output"),
        btnRefreshLogs: document.getElementById("btn-refresh-logs")
    };

    const envBadges = {
        privacyProfile: document.getElementById("env-badge-privacyProfile"),
        showRepoButton: document.getElementById("env-badge-showRepoButton"),
        showBranchUrl: document.getElementById("env-badge-showBranchUrl"),
        techStackIcons: document.getElementById("env-badge-techStackIcons"),
        techStackIconSlot: document.getElementById("env-badge-techStackIconSlot"),
        customButtonLabel: document.getElementById("env-badge-customButtonLabel"),
        customButtonUrl: document.getElementById("env-badge-customButtonUrl"),
        idleTimeoutSeconds: document.getElementById("env-badge-idleTimeoutSeconds"),
        notifyMinSeconds: document.getElementById("env-badge-notifyMinSeconds"),
        logEnabled: document.getElementById("env-badge-logEnabled"),
        webhookUrl: document.getElementById("env-badge-webhookUrl")
    };

    let latestSnapshot = null;
    let selectedScope = "global";
    let selectedWorkspaceKey = "";
    let selectedProfile = "balanced";
    let isConfigDirty = false;
    let initialFormValues = null;
    const dirtyKeys = new Set();
    let activeStartTimestamp = null;
    let inFlightState = false;
    let inFlightLogs = false;
    let stateTimer = null;
    let logsTimer = null;
    let tickTimer = null;

    function setFeedback(target, message, tone) {
        if (!target) return;
        target.textContent = message || "";
        if (tone) {
            target.setAttribute("data-tone", tone);
        } else {
            target.removeAttribute("data-tone");
        }
    }

    function formatUptime(seconds) {
        if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
            return "-";
        }
        const total = Math.floor(seconds);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        if (h > 0) return h + "h " + m + "m " + s + "s";
        if (m > 0) return m + "m " + s + "s";
        return s + "s";
    }

    function formatElapsed(startTs) {
        if (typeof startTs !== "number" || !Number.isFinite(startTs) || startTs <= 0) {
            return "";
        }
        const startMs = startTs < 1e12 ? startTs * 1000 : startTs;
        const diffSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
        const h = Math.floor(diffSec / 3600);
        const m = Math.floor((diffSec % 3600) / 60);
        const s = diffSec % 60;
        const pad = (n) => (n < 10 ? "0" + n : String(n));
        if (h > 0) {
            return h + ":" + pad(m) + ":" + pad(s) + " elapsed";
        }
        return pad(m) + ":" + pad(s) + " elapsed";
    }

    function isSafeHttpUrl(raw) {
        if (typeof raw !== "string" || !raw) return false;
        try {
            const parsed = new URL(raw);
            return parsed.protocol === "https:" || parsed.protocol === "http:";
        } catch {
            return false;
        }
    }

    function applyAssetImage(imgEl, fallbackEl, key, label, defaultGlyph) {
        const glyph = (typeof label === "string" && label.trim().length > 0)
            ? label.trim().charAt(0).toUpperCase()
            : defaultGlyph;
        fallbackEl.textContent = glyph;

        if (typeof key === "string" && ASSET_KEY_RE.test(key)) {
            const nextSrc = "assets/" + key + ".png";
            imgEl.alt = typeof label === "string" && label ? label : key;
            imgEl.title = typeof label === "string" ? label : "";
            imgEl.onerror = () => {
                imgEl.classList.add("hidden");
                fallbackEl.classList.remove("hidden");
            };
            imgEl.onload = () => {
                imgEl.classList.remove("hidden");
                fallbackEl.classList.add("hidden");
            };
            if (imgEl.getAttribute("data-asset-key") !== key) {
                imgEl.setAttribute("data-asset-key", key);
                imgEl.src = nextSrc;
            }
            if (!imgEl.complete || imgEl.naturalWidth === 0) {
                fallbackEl.classList.remove("hidden");
                imgEl.classList.add("hidden");
            } else {
                imgEl.classList.remove("hidden");
                fallbackEl.classList.add("hidden");
            }
        } else {
            imgEl.removeAttribute("src");
            imgEl.removeAttribute("data-asset-key");
            imgEl.classList.add("hidden");
            fallbackEl.classList.remove("hidden");
        }
    }

    function updateElapsedText() {
        if (activeStartTimestamp !== null) {
            el.previewElapsed.textContent = formatElapsed(activeStartTimestamp);
            el.previewElapsed.classList.remove("hidden");
        } else {
            el.previewElapsed.textContent = "";
            el.previewElapsed.classList.add("hidden");
        }
    }

    function setDirty(dirty) {
        isConfigDirty = Boolean(dirty);
        if (isConfigDirty) {
            el.configDirtyIndicator.classList.remove("hidden");
        } else {
            el.configDirtyIndicator.classList.add("hidden");
        }
    }

    function readCurrentFormValues() {
        const techRaw = el.cfgTechStackIcons.value;
        const techVal = techRaw === "true" ? true : (techRaw === "false" ? false : "auto");
        return {
            privacyProfile: selectedProfile,
            showRepoButton: Boolean(el.cfgShowRepoButton.checked),
            showBranchUrl: Boolean(el.cfgShowBranchUrl.checked),
            techStackIcons: techVal,
            techStackIconSlot: el.cfgTechStackIconSlot.value === "large" ? "large" : "small",
            customButtonLabel: el.cfgCustomButtonLabel.value.trim(),
            customButtonUrl: el.cfgCustomButtonUrl.value.trim(),
            idleTimeoutSeconds: el.cfgIdleTimeoutSeconds.value.trim(),
            notifyMinSeconds: el.cfgNotifyMinSeconds.value.trim(),
            logEnabled: Boolean(el.cfgLogEnabled.checked)
        };
    }

    function clearDirtyState() {
        dirtyKeys.clear();
        setDirty(false);
    }

    function syncDirtyState() {
        dirtyKeys.clear();
        if (initialFormValues) {
            const current = readCurrentFormValues();
            const keys = selectedScope === "global"
                ? Object.keys(current)
                : Object.keys(current).filter((key) => key !== "logEnabled");
            for (const key of keys) {
                if (current[key] !== initialFormValues[key]) {
                    dirtyKeys.add(key);
                }
            }
        }
        setDirty(dirtyKeys.size > 0);
    }

    function setSelectedProfile(profile) {
        const normalized = (profile === "stealth" || profile === "balanced" || profile === "showcase")
            ? profile
            : "balanced";
        selectedProfile = normalized;
        for (const btn of el.profileButtons) {
            const isMatch = btn.getAttribute("data-profile") === normalized;
            btn.classList.toggle("is-active", isMatch);
            btn.setAttribute("aria-pressed", isMatch ? "true" : "false");
        }
    }

    function getActiveWorkspace(snapshot) {
        if (!snapshot || !Array.isArray(snapshot.workspaces) || selectedScope !== "workspace") {
            return null;
        }
        return snapshot.workspaces.find((ws) => ws.key === selectedWorkspaceKey) || null;
    }

    function syncScopeSelect(snapshot) {
        const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : [];
        const wasWorkspaceScope = selectedScope === "workspace" && Boolean(selectedWorkspaceKey);
        const previousVal = wasWorkspaceScope ? "ws:" + selectedWorkspaceKey : "global";

        const options = [];
        const globalOpt = document.createElement("option");
        globalOpt.value = "global";
        globalOpt.textContent = "Global";
        options.push(globalOpt);

        let foundSelectedWs = false;
        for (const ws of workspaces) {
            const opt = document.createElement("option");
            opt.value = "ws:" + ws.key;
            const suffix = ws.hasWorkspaceConfig ? " (override)" : "";
            opt.textContent = "Workspace: " + ws.name + suffix;
            if (opt.value === previousVal) {
                foundSelectedWs = true;
            }
            options.push(opt);
        }

        el.scopeSelect.replaceChildren(...options);

        if (foundSelectedWs) {
            el.scopeSelect.value = previousVal;
            return false;
        }

        selectedScope = "global";
        selectedWorkspaceKey = "";
        el.scopeSelect.value = "global";
        return wasWorkspaceScope;
    }

    function syncEnvBadges(snapshot) {
        const overridden = new Set(Array.isArray(snapshot.envOverriddenKeys) ? snapshot.envOverriddenKeys : []);
        for (const [key, badge] of Object.entries(envBadges)) {
            if (!badge) continue;
            const active = key === "privacyProfile"
                ? (overridden.has("privacyProfile") || overridden.has("privacyMode"))
                : overridden.has(key);
            badge.classList.toggle("hidden", !active);
        }
    }

    function populateSettingsForm(snapshot) {
        if (!snapshot) return;
        const globalCfg = snapshot.globalConfig || {};
        const effectiveCfg = snapshot.effectiveConfig || {};
        const ws = getActiveWorkspace(snapshot);
        const wsOverrides = ws && ws.workspaceOverrides ? ws.workspaceOverrides : {};

        const readField = (key, fallback) => {
            if (ws) {
                if (wsOverrides[key] !== undefined) return wsOverrides[key];
                if (globalCfg[key] !== undefined) return globalCfg[key];
            } else if (globalCfg[key] !== undefined) {
                return globalCfg[key];
            }
            return effectiveCfg[key] !== undefined ? effectiveCfg[key] : fallback;
        };

        setSelectedProfile(readField("privacyProfile", "balanced"));
        el.cfgShowRepoButton.checked = readField("showRepoButton", true) !== false;
        el.cfgShowBranchUrl.checked = readField("showBranchUrl", true) !== false;

        const techIconsVal = readField("techStackIcons", "auto");
        el.cfgTechStackIcons.value = techIconsVal === true ? "true" : (techIconsVal === false ? "false" : "auto");

        const slotVal = readField("techStackIconSlot", "small");
        el.cfgTechStackIconSlot.value = slotVal === "large" ? "large" : "small";

        const labelVal = readField("customButtonLabel", "");
        el.cfgCustomButtonLabel.value = typeof labelVal === "string" ? labelVal : "";

        const urlVal = readField("customButtonUrl", "");
        el.cfgCustomButtonUrl.value = typeof urlVal === "string" ? urlVal : "";

        const idleVal = readField("idleTimeoutSeconds", 300);
        el.cfgIdleTimeoutSeconds.value = typeof idleVal === "number" ? String(idleVal) : "300";

        const notifyVal = readField("notifyMinSeconds", 180);
        el.cfgNotifyMinSeconds.value = typeof notifyVal === "number" ? String(notifyVal) : "180";

        el.cfgLogEnabled.checked = (globalCfg.logEnabled !== undefined ? globalCfg.logEnabled : snapshot.daemon.logEnabled) !== false;

        const isGlobal = selectedScope === "global";
        el.cfgLogEnabled.disabled = !isGlobal;
        el.rowLogEnabled.classList.toggle("is-disabled", !isGlobal);

        if (ws) {
            const branchInfo = ws.branch ? " (" + ws.branch + ")" : "";
            el.scopeHint.textContent = "Editing workspace " + ws.displayPath + branchInfo;
        } else {
            el.scopeHint.textContent = "Applies globally unless overridden by a workspace or env var.";
        }

        // Webhook Studio Global-only state
        el.webhookScopeBanner.classList.toggle("hidden", isGlobal);
        el.webhookUrlInput.disabled = !isGlobal;
        el.btnWebhookSave.disabled = !isGlobal;
        el.btnWebhookTest.disabled = !isGlobal;
        el.btnWebhookRemove.disabled = !isGlobal;

        initialFormValues = readCurrentFormValues();
    }

    function renderPreview(snapshot) {
        const daemon = snapshot.daemon;
        const preview = snapshot.preview;

        el.previewStatusBadge.textContent = daemon.status || "IDLE";
        el.previewProfileTag.textContent = daemon.effectivePrivacyProfile || "balanced";

        if (!preview) {
            activeStartTimestamp = null;
            el.previewActive.classList.add("hidden");
            el.previewEmpty.classList.remove("hidden");
            updateElapsedText();
            return;
        }

        el.previewEmpty.classList.add("hidden");
        el.previewActive.classList.remove("hidden");

        applyAssetImage(el.previewLargeImg, el.previewLargeFallback, preview.largeImageKey, preview.largeImageText || "Antigravity", "A");

        if (preview.smallImageKey) {
            el.previewSmallWrap.classList.remove("hidden");
            applyAssetImage(el.previewSmallImg, el.previewSmallFallback, preview.smallImageKey, preview.smallImageText || "", "*");
        } else {
            el.previewSmallWrap.classList.add("hidden");
        }

        el.previewDetails.textContent = preview.details || "";
        el.previewState.textContent = preview.state || "";

        activeStartTimestamp = typeof preview.startTimestamp === "number" ? preview.startTimestamp : null;
        updateElapsedText();

        if (preview.party && Array.isArray(preview.party.size) && preview.party.size.length === 2) {
            el.previewParty.textContent = "Agents (" + preview.party.size[0] + " of " + preview.party.size[1] + ")";
            el.previewParty.classList.remove("hidden");
        } else {
            el.previewParty.textContent = "";
            el.previewParty.classList.add("hidden");
        }

        const buttons = Array.isArray(preview.buttons) ? preview.buttons : [];
        if (buttons.length > 0) {
            const nodes = [];
            for (const btn of buttons) {
                if (!btn || typeof btn.label !== "string") continue;
                if (isSafeHttpUrl(btn.url)) {
                    const a = document.createElement("a");
                    a.className = "preview-btn";
                    a.href = btn.url;
                    a.target = "_blank";
                    a.rel = "noopener noreferrer";
                    a.textContent = btn.label;
                    nodes.push(a);
                } else {
                    const span = document.createElement("span");
                    span.className = "preview-btn";
                    span.textContent = btn.label;
                    nodes.push(span);
                }
            }
            el.previewButtons.replaceChildren(...nodes);
            el.previewButtons.classList.toggle("hidden", nodes.length === 0);
        } else {
            el.previewButtons.replaceChildren();
            el.previewButtons.classList.add("hidden");
        }
    }

    function renderDiagnostics(snapshot) {
        const daemon = snapshot.daemon;
        if (daemon.version) {
            el.headerVersion.textContent = "v" + daemon.version;
            el.diagVersion.textContent = "v" + daemon.version;
        }
        el.diagPid.textContent = typeof daemon.pid === "number" ? String(daemon.pid) : "-";
        el.diagUptime.textContent = formatUptime(daemon.uptimeSeconds);
        el.diagWorkspaces.textContent = String(daemon.activeWorkspaces ?? 0);
        el.diagSubagents.textContent = String(daemon.activeSubagents ?? 0);

        const items = [];
        const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : [];
        for (const ws of workspaces) {
            if (ws.gitBreaker) {
                items.push({
                    label: "Git: " + ws.name,
                    breaker: ws.gitBreaker
                });
            }
        }
        const webhookBreakers = Array.isArray(snapshot.webhookBreakers) ? snapshot.webhookBreakers : [];
        for (const wb of webhookBreakers) {
            items.push({
                label: "Webhook: " + wb.id,
                breaker: wb
            });
        }

        if (items.length === 0) {
            const healthyRow = document.createElement("div");
            healthyRow.className = "breaker-item";
            const nameSpan = document.createElement("span");
            nameSpan.textContent = "All circuit breakers";
            const stateSpan = document.createElement("span");
            stateSpan.textContent = "Healthy";
            healthyRow.append(nameSpan, stateSpan);
            el.breakerList.replaceChildren(healthyRow);
            return;
        }

        const rows = items.map((entry) => {
            const row = document.createElement("div");
            row.className = "breaker-item";
            const left = document.createElement("span");
            left.textContent = entry.label;
            const right = document.createElement("span");
            if (entry.breaker.open) {
                const remSec = Math.ceil((entry.breaker.remainingMs || 0) / 1000);
                right.textContent = "Open (" + remSec + "s, fails: " + entry.breaker.failCount + ")";
            } else if (entry.breaker.failCount > 0) {
                right.textContent = "Healthy (fails: " + entry.breaker.failCount + ")";
            } else {
                right.textContent = "Healthy";
            }
            row.append(left, right);
            return row;
        });
        el.breakerList.replaceChildren(...rows);
    }

    function renderSnapshot(snapshot) {
        if (!snapshot || !snapshot.daemon) return;
        latestSnapshot = snapshot;

        const daemon = snapshot.daemon;
        if (daemon.discordConnected) {
            el.connectionPill.setAttribute("data-tone", "connected");
            el.connectionText.textContent = daemon.connectedPipe
                ? "Connected \u00b7 " + daemon.connectedPipe
                : "Connected";
        } else if (daemon.reconnectAttempt > 0) {
            el.connectionPill.setAttribute("data-tone", "reconnecting");
            el.connectionText.textContent = "Reconnecting";
        } else {
            el.connectionPill.setAttribute("data-tone", "disconnected");
            el.connectionText.textContent = "Disconnected";
        }

        renderPreview(snapshot);
        const workspaceDisappeared = syncScopeSelect(snapshot);
        syncEnvBadges(snapshot);
        if (workspaceDisappeared) {
            clearDirtyState();
            populateSettingsForm(snapshot);
            setFeedback(el.configFeedback, "Active workspace closed; switched back to Global scope.", "");
        } else if (!isConfigDirty) {
            populateSettingsForm(snapshot);
        } else {
            const isGlobal = selectedScope === "global";
            el.webhookScopeBanner.classList.toggle("hidden", isGlobal);
            el.webhookUrlInput.disabled = !isGlobal;
            el.btnWebhookSave.disabled = !isGlobal;
            el.btnWebhookTest.disabled = !isGlobal;
            el.btnWebhookRemove.disabled = !isGlobal;
        }

        if (snapshot.webhook && snapshot.webhook.configured) {
            el.webhookStatusPill.setAttribute("data-tone", "connected");
            el.webhookStatusPill.textContent = snapshot.webhook.host
                ? "Configured \u00b7 " + snapshot.webhook.host
                : "Configured";
        } else {
            el.webhookStatusPill.removeAttribute("data-tone");
            el.webhookStatusPill.textContent = "Not configured";
        }

        renderDiagnostics(snapshot);
    }

    async function apiGet(url) {
        const res = await fetch(url, {
            method: "GET",
            cache: "no-store"
        });
        if (!res.ok) {
            throw new Error("HTTP " + res.status);
        }
        return res.json();
    }

    async function apiPost(url, body) {
        const res = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Agy-Csrf-Token": csrfToken
            },
            body: JSON.stringify(body || {})
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            const errMsg = data && typeof data.error === "string" ? data.error : ("HTTP " + res.status);
            throw new Error(errMsg);
        }
        return data;
    }

    async function refreshState() {
        if (inFlightState) return;
        inFlightState = true;
        try {
            const snapshot = await apiGet("api/state");
            renderSnapshot(snapshot);
        } catch (err) {
            setFeedback(el.actionFeedback, "State sync failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            inFlightState = false;
        }
    }

    async function refreshLogs() {
        if (inFlightLogs) return;
        inFlightLogs = true;
        try {
            const payload = await apiGet("api/logs?limit=100");
            const lines = Array.isArray(payload.lines) ? payload.lines : [];
            if (lines.length === 0) {
                el.logsOutput.textContent = payload.logEnabled === false
                    ? "File logging is currently disabled."
                    : "No log lines recorded yet.";
            } else {
                el.logsOutput.textContent = lines.join("\\n");
            }
            el.logsMeta.textContent = lines.length + " lines";
        } catch (err) {
            el.logsMeta.textContent = "Failed: " + (err && err.message ? err.message : "error");
        } finally {
            inFlightLogs = false;
        }
    }

    function syncPolling() {
        const visible = document.visibilityState === "visible";

        if (visible) {
            if (!stateTimer) {
                stateTimer = setInterval(() => {
                    if (document.visibilityState === "visible") {
                        void refreshState();
                    }
                }, STATE_POLL_MS);
            }
            if (!tickTimer) {
                tickTimer = setInterval(() => {
                    if (document.visibilityState === "visible") {
                        updateElapsedText();
                    }
                }, TIMER_TICK_MS);
            }
            if (el.logsDetails.open) {
                if (!logsTimer) {
                    logsTimer = setInterval(() => {
                        if (document.visibilityState === "visible" && el.logsDetails.open) {
                            void refreshLogs();
                        }
                    }, LOGS_POLL_MS);
                }
            } else if (logsTimer) {
                clearInterval(logsTimer);
                logsTimer = null;
            }
        } else {
            if (stateTimer) {
                clearInterval(stateTimer);
                stateTimer = null;
            }
            if (logsTimer) {
                clearInterval(logsTimer);
                logsTimer = null;
            }
            if (tickTimer) {
                clearInterval(tickTimer);
                tickTimer = null;
            }
        }
    }

    // Event bindings
    el.btnRefreshAll.addEventListener("click", () => {
        void refreshState();
        if (el.logsDetails.open) {
            void refreshLogs();
        }
    });

    el.btnReconnect.addEventListener("click", async () => {
        el.btnReconnect.disabled = true;
        setFeedback(el.actionFeedback, "Reconnecting to Discord IPC...", "");
        try {
            const result = await apiPost("api/actions/reconnect", {});
            if (result && result.discordConnected) {
                setFeedback(
                    el.actionFeedback,
                    result.connectedPipe ? "Reconnected (" + result.connectedPipe + ")" : "Reconnected",
                    "ok"
                );
            } else {
                setFeedback(el.actionFeedback, "Reconnect triggered (waiting for Discord client)", "");
            }
            await refreshState();
        } catch (err) {
            setFeedback(el.actionFeedback, "Reconnect failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnReconnect.disabled = false;
        }
    });

    el.btnClear.addEventListener("click", async () => {
        el.btnClear.disabled = true;
        setFeedback(el.actionFeedback, "Clearing Discord presence...", "");
        try {
            await apiPost("api/actions/clear", {});
            setFeedback(el.actionFeedback, "Presence cleared", "ok");
            await refreshState();
        } catch (err) {
            setFeedback(el.actionFeedback, "Clear failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnClear.disabled = false;
        }
    });

    el.scopeSelect.addEventListener("change", () => {
        const val = el.scopeSelect.value;
        if (val.startsWith("ws:")) {
            selectedScope = "workspace";
            selectedWorkspaceKey = val.slice(3);
        } else {
            selectedScope = "global";
            selectedWorkspaceKey = "";
        }
        clearDirtyState();
        setFeedback(el.configFeedback, "", "");
        if (latestSnapshot) {
            populateSettingsForm(latestSnapshot);
        }
    });

    for (const btn of el.profileButtons) {
        btn.addEventListener("click", () => {
            setSelectedProfile(btn.getAttribute("data-profile"));
            syncDirtyState();
        });
    }

    const dirtyInputs = [
        el.cfgShowRepoButton,
        el.cfgShowBranchUrl,
        el.cfgTechStackIcons,
        el.cfgTechStackIconSlot,
        el.cfgCustomButtonLabel,
        el.cfgCustomButtonUrl,
        el.cfgIdleTimeoutSeconds,
        el.cfgNotifyMinSeconds,
        el.cfgLogEnabled
    ];
    for (const input of dirtyInputs) {
        input.addEventListener("change", () => syncDirtyState());
        input.addEventListener("input", () => syncDirtyState());
    }

    el.btnResetConfig.addEventListener("click", () => {
        clearDirtyState();
        setFeedback(el.configFeedback, "Edits discarded", "");
        if (latestSnapshot) {
            populateSettingsForm(latestSnapshot);
        }
    });

    el.btnSaveConfig.addEventListener("click", async () => {
        syncDirtyState();
        if (dirtyKeys.size === 0) {
            setFeedback(el.configFeedback, "No changes to save.", "");
            return;
        }

        const updates = {};
        const removeKeys = [];

        if (dirtyKeys.has("privacyProfile")) {
            updates.privacyProfile = selectedProfile;
            updates.privacyMode = selectedProfile === "stealth";
        }
        if (dirtyKeys.has("showRepoButton")) {
            updates.showRepoButton = Boolean(el.cfgShowRepoButton.checked);
        }
        if (dirtyKeys.has("showBranchUrl")) {
            updates.showBranchUrl = Boolean(el.cfgShowBranchUrl.checked);
        }
        if (dirtyKeys.has("techStackIcons")) {
            const techRaw = el.cfgTechStackIcons.value;
            updates.techStackIcons = techRaw === "true" ? true : (techRaw === "false" ? false : "auto");
        }
        if (dirtyKeys.has("techStackIconSlot")) {
            updates.techStackIconSlot = el.cfgTechStackIconSlot.value === "large" ? "large" : "small";
        }
        if (dirtyKeys.has("idleTimeoutSeconds")) {
            const rawIdle = el.cfgIdleTimeoutSeconds.value.trim();
            const idleSec = /^\\d+$/.test(rawIdle) ? Number.parseInt(rawIdle, 10) : NaN;
            if (!Number.isInteger(idleSec) || idleSec <= 0) {
                setFeedback(el.configFeedback, "idleTimeoutSeconds must be a positive integer", "error");
                return;
            }
            updates.idleTimeoutSeconds = idleSec;
        }
        if (dirtyKeys.has("notifyMinSeconds")) {
            const rawNotify = el.cfgNotifyMinSeconds.value.trim();
            const notifySec = /^\\d+$/.test(rawNotify) ? Number.parseInt(rawNotify, 10) : NaN;
            if (!Number.isInteger(notifySec) || notifySec <= 0) {
                setFeedback(el.configFeedback, "notifyMinSeconds must be a positive integer", "error");
                return;
            }
            updates.notifyMinSeconds = notifySec;
        }
        if (dirtyKeys.has("customButtonLabel")) {
            const customLabel = el.cfgCustomButtonLabel.value.trim();
            if (customLabel) {
                updates.customButtonLabel = customLabel;
            } else {
                removeKeys.push("customButtonLabel");
            }
        }
        if (dirtyKeys.has("customButtonUrl")) {
            const customUrl = el.cfgCustomButtonUrl.value.trim();
            if (customUrl) {
                updates.customButtonUrl = customUrl;
            } else {
                removeKeys.push("customButtonUrl");
            }
        }
        if (selectedScope === "global" && dirtyKeys.has("logEnabled")) {
            updates.logEnabled = Boolean(el.cfgLogEnabled.checked);
        }

        const payload = {
            scope: selectedScope,
            updates
        };
        if (selectedScope === "workspace" && selectedWorkspaceKey) {
            payload.workspaceKey = selectedWorkspaceKey;
        }
        if (removeKeys.length > 0) {
            payload.removeKeys = removeKeys;
        }

        el.btnSaveConfig.disabled = true;
        setFeedback(el.configFeedback, "Saving configuration...", "");
        try {
            const result = await apiPost("api/config", payload);
            clearDirtyState();
            setFeedback(el.configFeedback, "Configuration saved", "ok");
            if (result && result.state) {
                renderSnapshot(result.state);
            } else {
                await refreshState();
            }
        } catch (err) {
            setFeedback(el.configFeedback, "Save failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnSaveConfig.disabled = false;
        }
    });

    el.btnWebhookSave.addEventListener("click", async () => {
        if (selectedScope !== "global") return;
        const url = el.webhookUrlInput.value.trim();
        if (!url) {
            setFeedback(el.webhookFeedback, "Enter a Discord webhook URL first", "error");
            return;
        }
        el.btnWebhookSave.disabled = true;
        setFeedback(el.webhookFeedback, "Saving webhook...", "");
        try {
            const result = await apiPost("api/config", {
                scope: "global",
                updates: { webhookUrl: url }
            });
            el.webhookUrlInput.value = "";
            setFeedback(el.webhookFeedback, "Webhook saved", "ok");
            if (result && result.state) {
                renderSnapshot(result.state);
            } else {
                await refreshState();
            }
        } catch (err) {
            setFeedback(el.webhookFeedback, "Webhook save failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnWebhookSave.disabled = selectedScope !== "global";
        }
    });

    el.btnWebhookTest.addEventListener("click", async () => {
        if (selectedScope !== "global") return;
        el.btnWebhookTest.disabled = true;
        setFeedback(el.webhookFeedback, "Sending test webhook...", "");
        try {
            const res = await apiPost("api/actions/test-webhook", {});
            if (res && res.ok) {
                setFeedback(el.webhookFeedback, "Test webhook delivered (HTTP " + (res.statusCode || 204) + ")", "ok");
            } else {
                const detail = res && res.reason ? res.reason : "delivery_failed";
                setFeedback(el.webhookFeedback, "Test failed: " + detail, "error");
            }
            await refreshState();
        } catch (err) {
            setFeedback(el.webhookFeedback, "Test failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnWebhookTest.disabled = selectedScope !== "global";
        }
    });

    el.btnWebhookRemove.addEventListener("click", async () => {
        if (selectedScope !== "global") return;
        el.btnWebhookRemove.disabled = true;
        setFeedback(el.webhookFeedback, "Removing webhook...", "");
        try {
            const result = await apiPost("api/config", {
                scope: "global",
                updates: {},
                removeKeys: ["webhookUrl"]
            });
            el.webhookUrlInput.value = "";
            setFeedback(el.webhookFeedback, "Webhook removed", "ok");
            if (result && result.state) {
                renderSnapshot(result.state);
            } else {
                await refreshState();
            }
        } catch (err) {
            setFeedback(el.webhookFeedback, "Remove failed: " + (err && err.message ? err.message : "error"), "error");
        } finally {
            el.btnWebhookRemove.disabled = selectedScope !== "global";
        }
    });

    el.logsDetails.addEventListener("toggle", () => {
        el.logsStatusHint.textContent = el.logsDetails.open ? "Live (4s)" : "Collapsed";
        if (el.logsDetails.open && document.visibilityState === "visible") {
            void refreshLogs();
        }
        syncPolling();
    });

    el.btnRefreshLogs.addEventListener("click", () => {
        void refreshLogs();
    });

    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
            void refreshState();
            if (el.logsDetails.open) {
                void refreshLogs();
            }
        }
        syncPolling();
    });

    // Initial boot
    if (document.visibilityState === "visible") {
        void refreshState();
    }
    syncPolling();
})();
</script>
</body>
</html>
`;
}
