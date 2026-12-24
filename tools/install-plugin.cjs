#!/usr/bin/env node
"use strict";

const os = require("node:os");
const path = require("node:path");
const {
    DEFAULT_PLUGIN_DIR_NAME,
    executeAtomicInstall,
    executeUninstall
} = require("./install-manifest.cjs");

const HELP_TEXT = [
    "Usage: node tools/install-plugin.cjs [options]",
    "",
    "Target selection (mutually exclusive; defaults to --global):",
    `  --global             Install to ~/.gemini/config/plugins/${DEFAULT_PLUGIN_DIR_NAME}`,
    `  --workspace [dir]    Install to <dir || cwd>/.agents/plugins/${DEFAULT_PLUGIN_DIR_NAME}`,
    "  --target <dir>       Install to an explicit target directory",
    "",
    "Modes:",
    "  --dry-run            Plan actions without modifying target directory",
    "  --uninstall          Remove manifest-tracked files while preserving user data",
    "  --json               Emit structured JSON output",
    "  -h, --help           Show this help message"
].join("\n");

function parseArgs(argv) {
    let mode = null;
    let workspaceDir = null;
    let targetDir = null;
    let dryRun = false;
    let uninstall = false;
    let json = false;
    let help = false;

    const setMode = (nextMode) => {
        if (mode !== null && mode !== nextMode) {
            throw new Error(`Conflicting target flags: --${mode} and --${nextMode}`);
        }
        mode = nextMode;
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") {
            help = true;
        } else if (arg === "--global") {
            setMode("global");
        } else if (arg === "--workspace") {
            setMode("workspace");
            const next = argv[i + 1];
            if (typeof next === "string" && next.length > 0 && !next.startsWith("-")) {
                workspaceDir = next;
                i++;
            } else {
                workspaceDir = process.cwd();
            }
        } else if (arg.startsWith("--workspace=")) {
            setMode("workspace");
            const val = arg.slice("--workspace=".length);
            workspaceDir = val.length > 0 ? val : process.cwd();
        } else if (arg === "--target") {
            setMode("target");
            const next = argv[i + 1];
            if (typeof next !== "string" || next.length === 0 || next.startsWith("-")) {
                throw new Error("Missing directory value for --target");
            }
            targetDir = next;
            i++;
        } else if (arg.startsWith("--target=")) {
            setMode("target");
            const val = arg.slice("--target=".length);
            if (val.length === 0) {
                throw new Error("Missing directory value for --target");
            }
            targetDir = val;
        } else if (arg === "--dry-run") {
            dryRun = true;
        } else if (arg === "--uninstall") {
            uninstall = true;
        } else if (arg === "--json") {
            json = true;
        } else {
            throw new Error(`Unknown flag: ${arg}`);
        }
    }

    const effectiveMode = mode || "global";
    let resolvedTarget;
    if (effectiveMode === "global") {
        resolvedTarget = path.join(os.homedir(), ".gemini", "config", "plugins", DEFAULT_PLUGIN_DIR_NAME);
    } else if (effectiveMode === "workspace") {
        resolvedTarget = path.join(path.resolve(workspaceDir || process.cwd()), ".agents", "plugins", DEFAULT_PLUGIN_DIR_NAME);
    } else {
        resolvedTarget = path.resolve(targetDir);
    }

    return {
        mode: effectiveMode,
        targetDir: resolvedTarget,
        dryRun,
        uninstall,
        json,
        help
    };
}

function formatHumanSummary(payload) {
    const lines = [];
    const verb = payload.action === "uninstall"
        ? (payload.dryRun ? "Planned uninstall" : "Uninstalled")
        : (payload.dryRun ? "Planned install" : "Installed");

    lines.push(`${verb} Antigravity Discord Rich Presence (${payload.mode})`);
    lines.push(`Target: ${payload.targetDir}`);

    if (payload.action === "uninstall") {
        lines.push(`Files to remove / removed: ${payload.removedFiles.length}`);
        lines.push(`Manifest removed: ${payload.manifestRemoved ? "yes" : "no"}`);
    } else {
        const count = payload.dryRun ? payload.plannedCount : payload.installedCount;
        lines.push(`Plugin version: ${payload.pluginVersion}`);
        lines.push(`Managed files: ${count}`);
        if (payload.removedFiles.length > 0) {
            lines.push(`Obsolete/stale files cleaned: ${payload.removedFiles.length}`);
        }
    }

    if (payload.skippedProtected.length > 0) {
        lines.push(`Protected user paths preserved: ${payload.skippedProtected.length}`);
    }

    lines.push(`Manage in Antigravity: ${payload.link}`);
    return lines.join("\n");
}

function main(argv = process.argv.slice(2)) {
    const wantsJson = argv.includes("--json");
    try {
        const opts = parseArgs(argv);
        if (opts.help) {
            process.stdout.write(`${HELP_TEXT}\n`);
            return 0;
        }

        const sourceDir = path.resolve(__dirname, "..");
        const pluginDirName = path.basename(opts.targetDir);
        const link = `[Antigravity Discord Rich Presence](customization://${pluginDirName})`;

        const result = opts.uninstall
            ? executeUninstall({ targetDir: opts.targetDir, dryRun: opts.dryRun })
            : executeAtomicInstall({ sourceDir, targetDir: opts.targetDir, dryRun: opts.dryRun });

        const payload = {
            ok: true,
            action: opts.uninstall ? "uninstall" : "install",
            mode: opts.mode,
            pluginDirName,
            link,
            ...result
        };

        if (opts.json) {
            process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
            process.stdout.write(`${formatHumanSummary(payload)}\n`);
        }
        return 0;
    } catch (err) {
        const message = err && err.message ? err.message : String(err);
        if (wantsJson) {
            process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
        } else {
            process.stderr.write(`Error: ${message}\n`);
        }
        return 1;
    }
}

if (require.main === module) {
    process.exitCode = main();
}

module.exports = { parseArgs, main };
