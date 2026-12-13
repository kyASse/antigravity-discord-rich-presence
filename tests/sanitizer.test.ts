import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    sanitizeGitUrl,
    sanitizeCommand,
    isSensitiveFilename,
    mapToolToAction,
    truncateRpcText,
    validateRpcButtonUrl,
    sanitizeSecretText,
    sanitizeHomeDirPaths,
    sanitizeLogLine
} from "../src/sanitizer";

describe("Sanitizer", () => {
    it("strips credentials from HTTP/HTTPS/SSH git remote urls", () => {
        assert.equal(
            sanitizeGitUrl("https://x-access-token:ghp_123456789@github.com/owner/repo.git"),
            "https://github.com/owner/repo"
        );
        assert.equal(
            sanitizeGitUrl("git@github.com:owner/repo.git"),
            "https://github.com/owner/repo"
        );
        assert.equal(sanitizeGitUrl("not-a-url"), undefined);
        assert.equal(sanitizeGitUrl(""), undefined);
        assert.equal(
            sanitizeGitUrl("ssh://git@github.com/owner/repo.git"),
            "https://github.com/owner/repo"
        );
        assert.equal(
            sanitizeGitUrl("https://user:pass@gitlab.corp.net:8080/group/project.git"),
            "https://gitlab.corp.net:8080/group/project"
        );
    });

    it("sanitizes commands and masks passwords in privacy mode", () => {
        assert.equal(sanitizeCommand("npm test -- --grep auth"), "npm test -- --grep auth");
        assert.equal(sanitizeCommand("git commit -m 'secret password=123'", true), "git");
        assert.equal(sanitizeCommand("export TOKEN=abcdef && run", false), "export TOKEN=*** && run");
        assert.equal(sanitizeCommand("export PASSWORD=supersecret && run"), "export PASSWORD=*** && run");
        assert.equal(sanitizeCommand(""), "");

        // Issue 1: CLI flag regex with whitespace and = syntax
        assert.equal(sanitizeCommand("tool --token ghp_secret123"), "tool --token ***");
        assert.equal(sanitizeCommand("tool --password='my secret'"), "tool --password=***");
        assert.equal(sanitizeCommand("cmd --secret=xyz --api-key 123"), "cmd --secret=*** --api-key ***");

        // Issue 3: Quoted secrets with spaces
        assert.equal(sanitizeCommand('export PASSWORD="my super secret" && run'), "export PASSWORD=*** && run");
        assert.equal(sanitizeCommand("export SECRET='another secret phrase' && run"), "export SECRET=*** && run");

        // Issue 4: Inline URLs with token-only auth
        assert.equal(
            sanitizeCommand("git clone https://ghp_token123@github.com/org/repo.git"),
            "git clone https://github.com/org/repo.git"
        );
        assert.equal(
            sanitizeCommand("git clone https://user:pass@github.com/org/repo.git"),
            "git clone https://github.com/org/repo.git"
        );
    });

    it("maps tools into human-friendly actions", () => {
        assert.equal(mapToolToAction("read_file", { Path: "/project/src/index.ts" }), "Reading index.ts");
        assert.equal(mapToolToAction("write_file", { Path: "/project/src/app.ts" }), "Editing app.ts");
        assert.equal(mapToolToAction("edit_file", { Path: "C:\\project\\src\\config.ts" }), "Editing config.ts");
        assert.equal(mapToolToAction("run_command", { toolSummary: "Unit test execution" }), "Running: Unit test execution");
        assert.equal(mapToolToAction("run_command", { CommandLine: "npm test" }), "Running: npm test");

        // Issue 2: mapToolToAction ignores toolSummary when privacyMode is true
        assert.equal(
            mapToolToAction("run_command", { toolSummary: "Private Task", CommandLine: "git commit -m 'secret'" }, true),
            "Running: git"
        );
        assert.equal(
            mapToolToAction("run_command", { toolSummary: "Private Task" }, true),
            "Running command"
        );

        assert.equal(mapToolToAction("invoke_subagent", {}), "Dispatching Subagent");
        assert.equal(mapToolToAction("search_web", {}), "Searching web documentation");
        assert.equal(mapToolToAction("unknown_tool", {}), "Executing unknown_tool");
    });

    it("truncates RPC fields cleanly by Unicode codepoints and enforces >= 2 chars", () => {
        assert.equal(truncateRpcText("a", 128), undefined);
        assert.equal(truncateRpcText("  ", 128), undefined);
        assert.equal(truncateRpcText("ab", 128), "ab");
        assert.equal(truncateRpcText("abc", 1), undefined);
        assert.equal(truncateRpcText("abc", 0), undefined);
        assert.equal(truncateRpcText("abc", -5), undefined);
        assert.equal(truncateRpcText("abc", Number.NaN), undefined);
        assert.equal(truncateRpcText("abcd", 2), "ab");

        const longEmoji = "🚀".repeat(140);
        const truncated = truncateRpcText(longEmoji, 128)!;
        assert.equal(Array.from(truncated).length, 128);
        assert.ok(truncated.endsWith("..."));
        assert.ok(!truncated.includes("\uFFFD"));

        const mixed = "a".repeat(126) + "🚀".repeat(3);
        const truncatedMixed = truncateRpcText(mixed, 128)!;
        assert.equal(Array.from(truncatedMixed).length, 128);
        assert.ok(truncatedMixed.endsWith("..."));
        assert.ok(!truncatedMixed.includes("\uFFFD"));
    });

    it("validates RPC button URL scheme and 512-char limit", () => {
        assert.equal(validateRpcButtonUrl("https://github.com/org/repo"), "https://github.com/org/repo");
        assert.equal(validateRpcButtonUrl("ftp://example.com/repo"), undefined);
        assert.equal(validateRpcButtonUrl("https://github.com/" + "a".repeat(500)), undefined);
    });

    it("sanitizes toolSummary secrets when privacyMode is false", () => {
        assert.equal(
            mapToolToAction("run_command", { toolSummary: "Deploy using TOKEN=ghp_1234567890abcdef" }, false),
            "Running: Deploy using TOKEN=***"
        );
    });

    it("detects sensitive filenames while allowing normal source files", () => {
        const sensitive = [
            ".env",
            ".env.local",
            "/app/.env.production",
            "C:\\keys\\server.pem",
            "private.key",
            "cert.p12",
            "bundle.pfx",
            "keystore.jks",
            "app.keystore",
            "putty.ppk",
            "/home/user/.ssh/id_rsa",
            "id_ed25519",
            "id_ecdsa",
            "id_dsa",
            ".npmrc",
            ".pypirc",
            ".netrc",
            ".htpasswd",
            ".pgpass",
            "secrets.json",
            "client_secret.yaml",
            "credentials.json",
            "aws-credentials.toml",
            "service-account-prod.json"
        ];
        for (const file of sensitive) {
            assert.equal(isSensitiveFilename(file), true, `Expected sensitive: ${file}`);
        }

        const safe = [
            "src/index.ts",
            "src/config.ts",
            "src/tokenizer.ts",
            "src/auth.ts",
            "/home/user/.ssh/id_rsa.pub",
            ""
        ];
        for (const file of safe) {
            assert.equal(isSensitiveFilename(file), false, `Expected non-sensitive: ${file}`);
        }
    });

    it("applies balanced vs showcase vs stealth rules in mapToolToAction", () => {
        assert.equal(mapToolToAction("read_file", { Path: "/app/.env.production" }, "balanced"), "Reading sensitive file");
        assert.equal(mapToolToAction("edit_file", { Path: "C:\\repo\\secrets.json" }, "balanced"), "Editing sensitive file");
        assert.equal(mapToolToAction("read_file", { Path: "src/index.ts" }, "balanced"), "Reading index.ts");
        assert.equal(
            mapToolToAction("run_command", { toolSummary: "Deploy app", CommandLine: "npm run deploy --token=abc" }, "balanced"),
            "Running: npm"
        );
        assert.equal(mapToolToAction("run_command", { toolSummary: "Deploy app" }, "balanced"), "Running command");

        assert.equal(mapToolToAction("read_file", { Path: "/app/.env" }, "showcase"), "Reading sensitive file");
        assert.equal(mapToolToAction("write_file", { Path: "/app/id_rsa" }, "showcase"), "Editing sensitive file");
        assert.equal(
            mapToolToAction("run_command", { toolSummary: "Deploy using TOKEN=ghp_123456" }, "showcase"),
            "Running: Deploy using TOKEN=***"
        );
        assert.equal(
            mapToolToAction("run_command", { CommandLine: "npm test -- --grep auth" }, "showcase"),
            "Running: npm test -- --grep auth"
        );

        assert.equal(
            mapToolToAction("run_command", { toolSummary: "Secret", CommandLine: "git status" }, "stealth"),
            "Running: git"
        );
    });

    it("detects sensitive directory segments, system/host paths, and modern DB/auth files without plugin false positives", () => {
        const sensitivePaths = [
            "C:\\Users\\Alice\\.ssh\\id_rsa",
            "C:\\Users\\Alice\\.ssh\\config",
            "/home/alice/.aws/credentials",
            "/home/alice/.aws/config",
            "~/.gnupg/secring.gpg",
            "~/.kube/config",
            "~/.azure/accessTokens.json",
            "/etc/shadow",
            "/etc/gshadow",
            "/etc/master.passwd",
            "/etc/sudoers",
            "C:\\Windows\\System32\\config\\SAM",
            "C:\\Windows\\System32\\config\\SYSTEM",
            "C:\\Windows\\System32\\config\\SECURITY",
            "/Users/alice/Library/Keychains/login.keychain-db",
            "/home/alice/.config/gh/hosts.yml",
            "/home/alice/.config/gcloud/credentials.db",
            "c:/users/alice/.gemini/config/config.json",
            "~/.gemini/config/mcp_config.json",
            "~/.gemini/antigravity/state.vscdb",
            "~/.gemini/antigravity/conversations/abc.db",
            "/tmp/oauth_creds.json",
            "/tmp/google_accounts.json",
            "/tmp/transcript.jsonl",
            "/tmp/transcript_full.jsonl",
            "/tmp/antigravity-discord-rpc.json",
            "/tmp/.git-credentials",
            "/tmp/.claude.json",
            "/tmp/kubeconfig",
            "/tmp/auth.json",
            "/tmp/token.json",
            "/tmp/keys.txt",
            "/tmp/Login Data",
            "/tmp/Local State",
            "/tmp/Web Data",
            "/tmp/Cookies",
            "/tmp/vault.kdbx",
            "/tmp/vpn.ovpn",
            "/tmp/app.sqlite",
            "/tmp/app.sqlite3",
            "/tmp/app.db",
            "id_ed25519_sk"
        ];
        for (const file of sensitivePaths) {
            assert.equal(isSensitiveFilename(file), true, `Expected sensitive: ${file}`);
        }

        const safePaths = [
            "C:\\Users\\Alice\\.gemini\\config\\plugins\\my-plugin\\src\\index.ts",
            "/home/alice/.gemini/config/plugins/my-plugin/package.json",
            "/workspace/project/src/config.json",
            "C:\\Users\\Alice\\.ssh\\id_ed25519_sk.pub",
            "/etc/shadow-utils-docs.md",
            "C:\\Windows\\System32\\config\\sample.txt"
        ];
        for (const file of safePaths) {
            assert.equal(isSensitiveFilename(file), false, `Expected non-sensitive: ${file}`);
        }
    });

    it("masks modern API tokens, query params, and Discord webhooks in sanitizeCommand and sanitizeSecretText", () => {
        const cmd = "curl https://generativelanguage.googleapis.com?key=AIzaSyDummyToken123456 -H 'x-api-key: sk-proj-secret123456'";
        const maskedCmd = sanitizeCommand(cmd, false);
        assert.ok(!maskedCmd.includes("AIzaSyDummyToken123456"), `Expected AIza masked in: ${maskedCmd}`);
        assert.ok(!maskedCmd.includes("sk-proj-secret123456"), `Expected sk- masked in: ${maskedCmd}`);
        assert.ok(maskedCmd.includes("?key=***"), `Expected query key masked in: ${maskedCmd}`);

        assert.equal(sanitizeCommand("echo github_pat_1234567890abcdef", false), "echo ***");
        assert.equal(sanitizeCommand("echo xai-1234567890", false), "echo ***");
        assert.equal(sanitizeCommand("echo ghp_1234567890abcdef", false), "echo ***");
        assert.equal(sanitizeCommand("curl https://example.com/hook?token=secret&foo=1", false), "curl https://example.com/hook?token=***&foo=1");
        assert.equal(
            sanitizeCommand("curl -X POST https://discord.com/api/webhooks/123456/abc-TOKEN_xyz", false),
            "curl -X POST https://discord.com/api/webhooks/***/***"
        );

        // sanitizeSecretText masks Discord webhooks (including ptb/canary/discordapp/versioned), inline URL creds, query params, and tokens
        assert.equal(
            sanitizeSecretText("POST https://discord.com/api/webhooks/123456/abc-TOKEN_xyz failed"),
            "POST https://discord.com/api/webhooks/***/*** failed"
        );
        assert.equal(
            sanitizeSecretText("POST https://ptb.discordapp.com/api/v10/webhooks/999/secret_tok"),
            "POST https://discord.com/api/webhooks/***/***"
        );
        assert.equal(
            sanitizeSecretText("clone https://user:pass@github.com/org/repo.git?signature=sig123"),
            "clone https://***@github.com/org/repo.git?signature=***"
        );
        assert.equal(
            sanitizeSecretText("keys: sk-ant-secret123 AIzaSyDummyToken123456 xai-1234567890 github_pat_1234567890abcdef"),
            "keys: *** *** *** ***"
        );
    });

    it("redacts user home directory variants with <USER_HOME> and skips short home paths", () => {
        const home = "C:\\Users\\Alice";
        assert.equal(
            sanitizeHomeDirPaths("Reading C:\\Users\\Alice\\repo\\file.ts", home),
            "Reading <USER_HOME>\\repo\\file.ts"
        );
        assert.equal(
            sanitizeHomeDirPaths("Reading C:/Users/Alice/repo/file.ts", home),
            "Reading <USER_HOME>/repo/file.ts"
        );
        assert.equal(
            sanitizeHomeDirPaths('{"path":"C:\\\\Users\\\\Alice\\\\repo\\\\file.ts"}', home),
            '{"path":"<USER_HOME>\\\\repo\\\\file.ts"}'
        );

        if (process.platform === "win32") {
            assert.equal(
                sanitizeHomeDirPaths("Reading c:\\users\\alice\\repo\\file.ts", home),
                "Reading <USER_HOME>\\repo\\file.ts"
            );
            assert.equal(
                sanitizeHomeDirPaths("Reading c:/users/alice/repo/file.ts", home),
                "Reading <USER_HOME>/repo/file.ts"
            );
        }

        // Skips replacement if homeDir.length < 4
        assert.equal(sanitizeHomeDirPaths("in /a/file.ts", "/a"), "in /a/file.ts");
        assert.equal(sanitizeHomeDirPaths("in C:\\file.ts", "C:\\"), "in C:\\file.ts");
    });

    it("sanitizes log lines by collapsing newlines, masking secrets, and redacting home paths", () => {
        assert.equal(
            sanitizeLogLine("line1\r\nAuthorization: Bearer mysecret99 in C:\\Users\\Alice\\file", "C:\\Users\\Alice"),
            "line1 Authorization: Bearer *** in <USER_HOME>\\file"
        );
        assert.equal(
            sanitizeLogLine("err\n\nhttps://canary.discord.com/api/webhooks/123/tok\rC:/Users/Alice/.env", "C:\\Users\\Alice"),
            "err https://discord.com/api/webhooks/***/*** <USER_HOME>/.env"
        );
    });
});
