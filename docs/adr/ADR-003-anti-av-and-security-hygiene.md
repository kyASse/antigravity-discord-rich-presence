# ADR-003: Anti-AV & Security Hygiene

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

Background plugins running on Windows face two major operational risks:
1. False-positive antivirus (AV) alerts triggered by hidden PowerShell invocations (`-WindowStyle Hidden`, `-EncodedCommand`), WMI process queries (`Win32_Process`, `Get-CimInstance`), inline .NET (`Add-Type`), or COM scripting (`WScript.Shell`).
2. Security and privacy hazards from untrusted workspace repositories (malicious Git configs/remotes, `.agents/discord-rpc.json` overriding global webhooks), local symlink/hardlink/traversal attacks, and secret or home-path leaks in logs or CLI diagnostics.

## Decision

1. **AV-Clean Process Spawning:** Use native `node:child_process` (`spawn` / `execFile`) with `windowsHide: true` and direct `node` execution. Prohibit `-WindowStyle Hidden`, `-EncodedCommand`, `Win32_Process`, `Get-CimInstance`, `Add-Type`, and `WScript.Shell` across `src/`, `tools/`, `scripts/`, and `sidecars/`.
2. **Hardened Git Subprocesses ([`src/git.ts`](../../src/git.ts)):** Prefix every Git invocation with `-c protocol.ext.allow=never`, `-c submodule.recurse=false`, and `-c core.fsmonitor=false`, bounded by per-call timeouts and a circuit breaker ([`src/circuit-breaker.ts`](../../src/circuit-breaker.ts)).
3. **Atomic `0o600` I/O & Installer Defenses:**
   - [`src/fs-atomic.ts`](../../src/fs-atomic.ts) enforces symlink/hardlink rejection (`lstatSync`, `nlink > 1`), `0o600` permissions, and temp-file + atomic rename with Windows transient error backoff.
   - [`tools/install-manifest.cjs`](../../tools/install-manifest.cjs) executes a 4-phase atomic install (stage + SHA-256 verify -> rollback snapshot -> bounded-retry swap with full rollback on error -> manifest write + obsolete cleanup), rejects `..` traversal and symlinks, and preserves `PROTECTED_USER_PATHS` across upgrades and `--uninstall`.
4. **Secret Redaction & Global-Only Sensitive Keys:** [`src/sanitizer.ts`](../../src/sanitizer.ts) scrubs secrets, credentials, sensitive paths, and `os.homedir()` paths across Discord RPC payloads, logs ([`src/logger.ts`](../../src/logger.ts)), and CLI output ([`src/cli.ts`](../../src/cli.ts)). `webhookUrl` and `logEnabled` are honored only from environment variables or `~/.gemini/antigravity-discord-rpc.json`, never from workspace `.agents/discord-rpc.json`.

## Consequences

- Minimal AV friction on Windows without sacrificing silent background execution.
- Untrusted repositories cannot execute Git fsmonitor/submodule hooks or exfiltrate/hijack global Discord webhooks.
- Security rules are continuously enforced by automated tests (`tests/gates/`).
