import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import esbuild from "esbuild";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

// Must stay aligned with scripts/build.mjs
const COMMON_ESBUILD_OPTIONS: esbuild.BuildOptions = {
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    sourcemap: false,
    write: false,
    banner: {
        js: `#!/usr/bin/env node
import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);
`
    }
};

const BUNDLES = [
    { entry: "src/daemon.ts", out: "bin/daemon.js", maxBytes: 358_400 },
    { entry: "src/dispatch.ts", out: "bin/dispatch.js", maxBytes: 25_600 },
    { entry: "src/cli.ts", out: "bin/cli.js", maxBytes: 122_880 }
] as const;

const DISPATCH_FORBIDDEN_SYMBOLS = [
    "DaemonLogger",
    "PidLockManager",
    "GlobalConfigWatcher",
    "isPluginEnabledInHostConfig",
    "sendTaskCompletedWebhook"
] as const;

const CLI_FORBIDDEN_SYMBOLS = [
    "@xhayper/discord-rpc",
    "RpcDaemon",
    "NativeDiscordIpcClient",
    "WebUiServer"
] as const;

function countOccurrences(haystack: string, needle: string): number {
    if (!needle) return 0;
    let count = 0;
    let idx = 0;
    while ((idx = haystack.indexOf(needle, idx)) !== -1) {
        count++;
        idx += needle.length;
    }
    return count;
}

describe("Bundle Budget & Isolation Gate", () => {
    it("matches committed bin/*.js bundles byte-for-byte against fresh esbuild output", async () => {
        for (const bundle of BUNDLES) {
            const outPath = path.join(REPO_ROOT, bundle.out);
            assert.ok(fs.existsSync(outPath), `Missing ${bundle.out}. Run npm run build`);

            const result = await esbuild.build({
                ...COMMON_ESBUILD_OPTIONS,
                absWorkingDir: REPO_ROOT,
                entryPoints: [bundle.entry],
                outfile: bundle.out
            });
            assert.ok(result.outputFiles && result.outputFiles.length === 1, `Expected 1 output file for ${bundle.entry}`);

            const expectedNormalized = result.outputFiles[0].text.replace(/\r\n/g, "\n");
            const actualNormalized = fs.readFileSync(outPath, "utf8").replace(/\r\n/g, "\n");

            assert.ok(
                Buffer.from(actualNormalized, "utf8").equals(Buffer.from(expectedNormalized, "utf8")),
                `${bundle.out} is stale or does not match ${bundle.entry} build output. Run npm run build`
            );
        }
    });

    it("enforces bundle byte-size ceilings", () => {
        for (const bundle of BUNDLES) {
            const outPath = path.join(REPO_ROOT, bundle.out);
            const sizeBytes = fs.statSync(outPath).size;
            assert.ok(
                sizeBytes <= bundle.maxBytes,
                `${bundle.out} (${sizeBytes} bytes) exceeds budget ceiling of ${bundle.maxBytes} bytes`
            );
        }
    });

    it("ensures bin/dispatch.js excludes daemon/config/webhook symbols", () => {
        const dispatchCode = fs.readFileSync(path.join(REPO_ROOT, "bin/dispatch.js"), "utf8");
        for (const symbol of DISPATCH_FORBIDDEN_SYMBOLS) {
            assert.equal(
                countOccurrences(dispatchCode, symbol),
                0,
                `bin/dispatch.js must contain 0 occurrences of "${symbol}"`
            );
        }
    });

    it("ensures bin/daemon.js contains 0 occurrences of @xhayper/discord-rpc", () => {
        const daemonCode = fs.readFileSync(path.join(REPO_ROOT, "bin/daemon.js"), "utf8");
        assert.equal(
            countOccurrences(daemonCode, "@xhayper/discord-rpc"),
            0,
            'bin/daemon.js must contain 0 occurrences of "@xhayper/discord-rpc"'
        );
    });

    it("ensures bin/cli.js excludes @xhayper/discord-rpc, RpcDaemon, NativeDiscordIpcClient, and WebUiServer", () => {
        const cliCode = fs.readFileSync(path.join(REPO_ROOT, "bin/cli.js"), "utf8");
        for (const symbol of CLI_FORBIDDEN_SYMBOLS) {
            assert.equal(
                countOccurrences(cliCode, symbol),
                0,
                `bin/cli.js must contain 0 occurrences of "${symbol}"`
            );
        }
    });
});
