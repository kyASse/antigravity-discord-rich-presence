import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import {
    DEFAULT_WORKSPACE_KEY,
    PresenceStateMachine,
    normalizeWorkspaceKey,
    toPublicWorkspaceId
} from "../src/state";
import { PresenceStatus, DEFAULT_CONFIG, type CompletedTurnSummary } from "../src/types";
import type { GitInfoResult } from "../src/git";

describe("Presence State Machine", () => {
    it("transitions to THINKING on PreInvocation", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        const activity = await sm.handleHook({ event: "PreInvocation", conversationId: "c1" });
        assert.equal(sm.getCurrentStatus(), PresenceStatus.THINKING);
        assert.match(activity?.details ?? "", /Agent is thinking/);
    });

    it("transitions to EXECUTING_TOOL on PreToolUse", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        const activity = await sm.handleHook({
            event: "PreToolUse",
            conversationId: "c1",
            toolName: "read_file",
            toolArgs: { Path: "foo.ts" }
        });
        assert.equal(sm.getCurrentStatus(), PresenceStatus.EXECUTING_TOOL);
        assert.match(activity?.details ?? "", /Reading foo.ts/);
    });

    it("transitions to WAITING_REVIEW on normal turn Stop (NO_TOOL_CALL)", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        await sm.handleHook({ event: "PreInvocation", conversationId: "c1" });
        const activity = await sm.handleHook({
            event: "Stop",
            conversationId: "c1",
            terminationReason: "NO_TOOL_CALL"
        });
        assert.equal(sm.getCurrentStatus(), PresenceStatus.WAITING_REVIEW);
        assert.match(activity?.details ?? "", /Waiting for user review/);
    });

    it("clears presence when session is cancelled or stopped completely", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        await sm.handleHook({ event: "PreInvocation", conversationId: "c1" });
        const activity = await sm.handleHook({
            event: "Stop",
            conversationId: "c1",
            terminationReason: "USER_CANCELED"
        });
        assert.equal(activity, null);
        assert.equal(sm.getCurrentStatus(), PresenceStatus.STOPPED);
    });

    it("arbitrates subagent activity without prematurely clearing primary agent", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        await sm.handleHook({ event: "PreInvocation", conversationId: "root" });
        await sm.handleHook({ event: "PreToolUse", conversationId: "sub1", isSubagent: true, toolName: "search_web" });
        assert.equal(sm.getActiveSubagentsCount(), 1);
        assert.equal(sm.getCurrentStatus(), PresenceStatus.EXECUTING_TOOL);

        // Subagent completes its turn
        await sm.handleHook({ event: "Stop", conversationId: "sub1", isSubagent: true, terminationReason: "NO_TOOL_CALL" });
        // Root agent is still active
        assert.equal(sm.getCurrentStatus(), PresenceStatus.THINKING);
    });

    it("transitions to IDLE on handleIdleTimeout when in WAITING_REVIEW", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        await sm.handleHook({ event: "PreInvocation", conversationId: "c1" });
        await sm.handleHook({ event: "Stop", conversationId: "c1", terminationReason: "NO_TOOL_CALL" });
        assert.equal(sm.getCurrentStatus(), PresenceStatus.WAITING_REVIEW);

        const activity = sm.handleIdleTimeout();
        assert.equal(sm.getCurrentStatus(), PresenceStatus.IDLE);
        assert.equal(activity?.details, "Idling in workspace");
        assert.equal(activity?.smallImageKey, "zzz");
    });

    it("does not transition to IDLE on handleIdleTimeout when actively working", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        await sm.handleHook({ event: "PreInvocation", conversationId: "c1" });
        assert.equal(sm.getCurrentStatus(), PresenceStatus.THINKING);

        const activity = sm.handleIdleTimeout();
        assert.equal(sm.getCurrentStatus(), PresenceStatus.THINKING);
        assert.match(activity?.details ?? "", /Agent is thinking/);
    });

    it("tracks multiple concurrent subagents and reflects counts", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        await sm.handleHook({ event: "PreInvocation", conversationId: "root" });
        await sm.handleHook({ event: "PreInvocation", conversationId: "sub1", isSubagent: true });
        await sm.handleHook({ event: "PreToolUse", conversationId: "sub2", isSubagent: true, toolName: "search_web" });

        assert.equal(sm.getActiveSubagentsCount(), 2);
        assert.equal(sm.getCurrentStatus(), PresenceStatus.EXECUTING_TOOL);

        // Stop one subagent
        await sm.handleHook({ event: "Stop", conversationId: "sub2", isSubagent: true, terminationReason: "NO_TOOL_CALL" });
        assert.equal(sm.getActiveSubagentsCount(), 1);
        assert.equal(sm.getCurrentStatus(), PresenceStatus.THINKING);

        // Stop the second subagent
        await sm.handleHook({ event: "Stop", conversationId: "sub1", isSubagent: true, terminationReason: "NO_TOOL_CALL" });
        assert.equal(sm.getActiveSubagentsCount(), 0);
        assert.equal(sm.getCurrentStatus(), PresenceStatus.THINKING);
    });

    it("maps legacy privacyMode=true to stealth mode by hiding repo, tool details, buttons, and party", async () => {
        const privateConfig = { ...DEFAULT_CONFIG, privacyMode: true };
        const sm = new PresenceStateMachine(privateConfig);
        const activity = await sm.handleHook({
            event: "PreToolUse",
            conversationId: "c1",
            toolName: "run_command",
            toolArgs: { CommandLine: "git commit -m 'secret token 123'" }
        });
        assert.equal(activity?.details, "Working in Antigravity");
        assert.equal(activity?.state, undefined);
        assert.equal(activity?.smallImageKey, undefined);
        assert.equal(activity?.smallImageText, undefined);
        assert.equal(activity?.buttons, undefined);
        assert.equal(activity?.party, undefined);
    });

    it("includes View Repository button when Git remote exists and showRepoButton is true", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-state-test-"));
        try {
            execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync(
                "git",
                ["config", "remote.origin.url", "https://github.com/test-owner/test-repo.git"],
                { cwd: tmpDir, stdio: "ignore" }
            );

            const sm = new PresenceStateMachine({ ...DEFAULT_CONFIG, showRepoButton: true });
            const activity = await sm.handleHook({
                event: "PreInvocation",
                conversationId: "c1",
                cwd: tmpDir
            });

            assert.ok(activity?.buttons);
            assert.deepEqual(activity.buttons, [
                { label: "View Repository", url: "https://github.com/test-owner/test-repo" }
            ]);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("prunes subagent from sessions on termination", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        await sm.handleHook({ event: "PreInvocation", conversationId: "root" });
        await sm.handleHook({ event: "PreInvocation", conversationId: "sub1", isSubagent: true });
        assert.equal(sm.getActiveSubagentsCount(), 1);

        await sm.handleHook({ event: "Stop", conversationId: "sub1", isSubagent: true, terminationReason: "NO_TOOL_CALL" });
        assert.equal(sm.getActiveSubagentsCount(), 0);
        // Verify sub1 was deleted from internal sessions
        assert.equal((sm as any).sessions.has("sub1"), false);
        assert.equal((sm as any).sessions.has("root"), true);
    });

    it("caps details, state, and button labels to Discord RPC limits while keeping subagent suffix", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "long-git-test-"));
        try {
            execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
            const longBranch = "feat/" + "very-long-branch-segment-".repeat(6);
            execFileSync("git", ["checkout", "-b", longBranch], { cwd: tmpDir, stdio: "ignore" });
            execFileSync(
                "git",
                ["config", "remote.origin.url", "https://github.com/test-owner/" + "r".repeat(500) + ".git"],
                { cwd: tmpDir, stdio: "ignore" }
            );

            const sm = new PresenceStateMachine({ ...DEFAULT_CONFIG, showRepoButton: true });
            await sm.handleHook({ event: "PreInvocation", conversationId: "sub1", isSubagent: true });
            const activity = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "root",
                cwd: tmpDir,
                toolName: "run_command",
                toolArgs: { CommandLine: "echo " + "x".repeat(200) }
            });

            assert.ok((activity?.details?.length ?? 0) <= 128);
            assert.ok(activity?.details?.includes("(1 subagent active)"));
            assert.ok((activity?.state?.length ?? 0) <= 128);
            assert.equal(activity?.buttons, undefined); // > 512 chars URL omitted
            assert.deepEqual(sm.getCurrentActivity(), activity);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("isolates cwd, gitInfo, and startTimestamp across concurrent workspaces and arbitrates by status then recency", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ws-a-"));
        const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "ws-b-"));
        try {
            execFileSync("git", ["init"], { cwd: dirA, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dirA, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test User"], { cwd: dirA, stdio: "ignore" });
            execFileSync("git", ["checkout", "-b", "feat/alpha"], { cwd: dirA, stdio: "ignore" });
            execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dirA, stdio: "ignore" });
            execFileSync("git", ["config", "remote.origin.url", "https://github.com/org/repo-alpha.git"], { cwd: dirA, stdio: "ignore" });

            execFileSync("git", ["init"], { cwd: dirB, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dirB, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test User"], { cwd: dirB, stdio: "ignore" });
            execFileSync("git", ["checkout", "-b", "fix/beta"], { cwd: dirB, stdio: "ignore" });
            execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dirB, stdio: "ignore" });
            execFileSync("git", ["config", "remote.origin.url", "https://github.com/org/repo-beta.git"], { cwd: dirB, stdio: "ignore" });

            let fakeNow = 1_000_000;
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, { now: () => fakeNow });

            // Workspace A starts THINKING at t=1_000_000
            const actA = await sm.handleHook({ event: "PreInvocation", conversationId: "conv-a", cwd: dirA });
            assert.equal(actA?.state, "Project: repo-alpha (feat/alpha)");
            assert.equal(actA?.startTimestamp, 1_000_000);

            // Workspace B starts EXECUTING_TOOL at t=1_005_000 -> higher priority wins
            fakeNow = 1_005_000;
            const actB = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "conv-b",
                cwd: dirB,
                toolName: "read_file",
                toolArgs: { Path: "beta.ts" }
            });
            assert.equal(actB?.state, "Project: repo-beta (fix/beta)");
            assert.equal(actB?.startTimestamp, 1_005_000);

            // Follow-up hook for conv-b omitting cwd keeps Workspace B context
            fakeNow = 1_006_000;
            const actB2 = await sm.handleHook({ event: "PostToolUse", conversationId: "conv-b" });
            assert.equal(actB2?.state, "Project: repo-beta (fix/beta)");

            // Cancelling Workspace B must not clear or overwrite Workspace A's git/startTimestamp
            fakeNow = 1_007_000;
            const afterCancelB = await sm.handleHook({
                event: "Stop",
                conversationId: "conv-b",
                terminationReason: "USER_CANCELED"
            });
            assert.equal(sm.getCurrentStatus(), PresenceStatus.THINKING);
            assert.equal(afterCancelB?.state, "Project: repo-alpha (feat/alpha)");
            assert.equal(afterCancelB?.startTimestamp, 1_000_000);
            assert.deepEqual(afterCancelB?.buttons, [
                { label: "View Repository", url: "https://github.com/org/repo-alpha" }
            ]);
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
            fs.rmSync(dirB, { recursive: true, force: true });
        }
    });

    it("does not leak subagents from Workspace A into Workspace B's displayed details", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ws-sub-a-"));
        const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "ws-sub-b-"));
        try {
            let fakeNow = 2_000_000;
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, { now: () => fakeNow });

            await sm.handleHook({ event: "PreInvocation", conversationId: "root-a", cwd: dirA });
            await sm.handleHook({ event: "PreInvocation", conversationId: "sub-a", isSubagent: true, cwd: dirA });

            fakeNow = 2_001_000;
            const actB = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "root-b",
                cwd: dirB,
                toolName: "edit_file",
                toolArgs: { Path: "main.ts" }
            });
            assert.equal(actB?.details, "Editing main.ts");
            assert.equal(actB?.state, `Project: ${path.basename(dirB)}`);
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
            fs.rmSync(dirB, { recursive: true, force: true });
        }
    });

    it("expires orphaned subagents after subagentTtlMs and recovers WAITING_REVIEW / STOPPED state", async () => {
        let fakeNow = 10_000;
        const sm = new PresenceStateMachine(DEFAULT_CONFIG, {
            subagentTtlMs: 5_000,
            now: () => fakeNow
        });

        await sm.handleHook({ event: "PreInvocation", conversationId: "root" });
        await sm.handleHook({ event: "PreToolUse", conversationId: "sub-orphan", isSubagent: true, toolName: "search_web" });
        await sm.handleHook({ event: "Stop", conversationId: "root", terminationReason: "NO_TOOL_CALL" });

        // Root finished turn, but orphaned subagent keeps status in EXECUTING_TOOL
        assert.equal(sm.getCurrentStatus(), PresenceStatus.EXECUTING_TOOL);
        assert.equal(sm.getActiveSubagentsCount(), 1);
        assert.equal(sm.getNextSubagentExpiryMs(), 5_000);

        // Advance before TTL: still active
        fakeNow = 14_000;
        assert.equal(sm.pruneStaleSubagents(), 0);
        assert.equal(sm.getNextSubagentExpiryMs(), 1_000);
        assert.equal(sm.getCurrentStatus(), PresenceStatus.EXECUTING_TOOL);

        // Advance past TTL: orphaned subagent pruned -> recovers to WAITING_REVIEW
        fakeNow = 15_000;
        assert.equal(sm.pruneStaleSubagents(), 1);
        assert.equal((sm as any).sessions.has("sub-orphan"), false);
        assert.equal(sm.getActiveSubagentsCount(), 0);
        assert.equal(sm.getNextSubagentExpiryMs(), null);
        assert.equal(sm.getCurrentStatus(), PresenceStatus.WAITING_REVIEW);
        assert.equal(sm.getCurrentActivity()?.details, "Waiting for user review");
    });

    it("refreshes subagent TTL on activity, returns STOPPED when only orphaned subagent existed, and resets startTimestamp on new session", async () => {
        let fakeNow = 20_000;
        const sm = new PresenceStateMachine(DEFAULT_CONFIG, {
            subagentTtlMs: 5_000,
            now: () => fakeNow
        });

        await sm.handleHook({ event: "PreInvocation", conversationId: "sub-only", isSubagent: true });
        fakeNow = 24_000;
        // Heartbeat / tool event resets subagent updatedAt
        await sm.handleHook({ event: "PreToolUse", conversationId: "sub-only", isSubagent: true, toolName: "read_file", toolArgs: { Path: "a.ts" } });

        fakeNow = 26_000; // 2s since last update (< 5s TTL)
        assert.equal(sm.getCurrentStatus(), PresenceStatus.EXECUTING_TOOL);

        fakeNow = 29_000; // 5s since last update (>= 5s TTL)
        assert.equal(sm.getCurrentStatus(), PresenceStatus.STOPPED);
        assert.equal(sm.getCurrentActivity(), null);

        // New session after orphaned subagents expired gets a fresh startTimestamp
        fakeNow = 50_000;
        const fresh = await sm.handleHook({ event: "PreInvocation", conversationId: "fresh-root" });
        assert.equal(fresh?.startTimestamp, 50_000);
    });

    it("populates Discord RPC party metrics during active subagent swarms, clears when subagents end, and resets peak across consecutive swarms", async () => {
        let fakeNow = 10_000;
        const sm = new PresenceStateMachine(DEFAULT_CONFIG, { now: () => fakeNow });

        // Primary agent alone: no party
        const solo = await sm.handleHook({ event: "PreInvocation", conversationId: "root-swarm" });
        assert.equal(solo?.party, undefined);

        // 2 subagents join -> 3 active agents of peak 3
        fakeNow = 10_100;
        await sm.handleHook({ event: "PreInvocation", conversationId: "sub-1", isSubagent: true });
        fakeNow = 10_200;
        const swarm3 = await sm.handleHook({
            event: "PreToolUse",
            conversationId: "sub-2",
            isSubagent: true,
            toolName: "search_web"
        });
        assert.deepEqual(swarm3?.party, { id: "root-swarm", size: [3, 3] });

        // 1 subagent completes -> 2 active of peak 3
        fakeNow = 10_300;
        const swarm2 = await sm.handleHook({
            event: "Stop",
            conversationId: "sub-2",
            isSubagent: true,
            terminationReason: "NO_TOOL_CALL"
        });
        assert.deepEqual(swarm2?.party, { id: "root-swarm", size: [2, 3] });

        // Last subagent completes -> party cleared
        fakeNow = 10_400;
        const backToSolo = await sm.handleHook({
            event: "Stop",
            conversationId: "sub-1",
            isSubagent: true,
            terminationReason: "NO_TOOL_CALL"
        });
        assert.equal(backToSolo?.party, undefined);

        // Consecutive swarm resets peakActiveAgents back to [2, 2]
        fakeNow = 10_500;
        const nextSwarm = await sm.handleHook({ event: "PreInvocation", conversationId: "sub-3", isSubagent: true });
        assert.deepEqual(nextSwarm?.party, { id: "root-swarm", size: [2, 2] });
    });

    it("falls back to antigravity-swarm party.id when no non-subagent primary session exists in the winning workspace", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ws-sub-only-"));
        try {
            let fakeNow = 30_000;
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, { now: () => fakeNow });

            await sm.handleHook({ event: "PreInvocation", conversationId: "sub-only-1", isSubagent: true, cwd: dirA });
            fakeNow = 30_100;
            const act = await sm.handleHook({ event: "PreInvocation", conversationId: "sub-only-2", isSubagent: true, cwd: dirA });
            assert.deepEqual(act?.party, { id: "antigravity-swarm", size: [2, 2] });
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
        }
    });

    it("prevents unscoped subagent in DEFAULT_WORKSPACE_KEY from hijacking an active non-default workspace", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ws-unscoped-"));
        try {
            let fakeNow = 1_000;
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, { now: () => fakeNow });

            await sm.handleHook({ event: "PreInvocation", conversationId: "root", cwd: dirA });
            fakeNow = 1_001;
            const act = await sm.handleHook({ event: "PreInvocation", conversationId: "sub1", isSubagent: true });

            assert.equal(act?.state, `Project: ${path.basename(dirA)}`);
            assert.equal(act?.startTimestamp, 1_000);
            assert.deepEqual(act?.party, { id: "root", size: [2, 2] });
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
        }
    });

    it("scopes SessionEnd to target workspace without stopping other active workspaces", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ws-end-a-"));
        const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "ws-end-b-"));
        try {
            let fakeNow = 40_000;
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, { now: () => fakeNow });

            await sm.handleHook({ event: "PreInvocation", conversationId: "conv-a", cwd: dirA });
            fakeNow = 40_100;
            await sm.handleHook({ event: "PreInvocation", conversationId: "conv-b", cwd: dirB });

            fakeNow = 40_200;
            const afterEndB = await sm.handleHook({ event: "SessionEnd", conversationId: "conv-b" });
            assert.equal(sm.getCurrentStatus(), PresenceStatus.THINKING);
            assert.equal(afterEndB?.state, `Project: ${path.basename(dirA)}`);
            assert.equal(afterEndB?.startTimestamp, 40_000);
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
            fs.rmSync(dirB, { recursive: true, force: true });
        }
    });

    it("caps party.id to 128 characters and isolates party counts per workspace", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "party-a-"));
        const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "party-b-"));
        try {
            let fakeNow = 5_000;
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, { now: () => fakeNow });
            const longConvId = "swarm-" + "x".repeat(150);

            await sm.handleHook({ event: "PreInvocation", conversationId: longConvId, cwd: dirA });
            const actA = await sm.handleHook({ event: "PreInvocation", conversationId: "sub-a1", isSubagent: true, cwd: dirA });
            assert.ok(actA?.party);
            assert.ok(actA.party.id.length >= 2 && actA.party.id.length <= 128);
            assert.deepEqual(actA.party.size, [2, 2]);

            // Workspace B with 1 subagent only counts its own agents
            fakeNow = 6_000;
            await sm.handleHook({ event: "PreInvocation", conversationId: "root-b", cwd: dirB });
            const actB = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "sub-b1",
                isSubagent: true,
                cwd: dirB,
                toolName: "read_file",
                toolArgs: { Path: "index.ts" }
            });
            assert.deepEqual(actB?.party, { id: "root-b", size: [2, 2] });
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
            fs.rmSync(dirB, { recursive: true, force: true });
        }
    });

    it("enforces stealth profile across all states and suppresses party/state/smallImage/buttons", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stealth-state-test-"));
        try {
            execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync(
                "git",
                ["config", "remote.origin.url", "https://github.com/test-owner/secret-repo.git"],
                { cwd: tmpDir, stdio: "ignore" }
            );

            const sm = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                privacyProfile: "stealth",
                showRepoButton: true
            });

            await sm.handleHook({ event: "PreInvocation", conversationId: "root", cwd: tmpDir });
            const executing = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "sub1",
                isSubagent: true,
                cwd: tmpDir,
                toolName: "read_file",
                toolArgs: { Path: "secret-file.ts" }
            });
            assert.equal(executing?.details, "Working in Antigravity");
            assert.equal(executing?.state, undefined);
            assert.equal(executing?.buttons, undefined);
            assert.equal(executing?.smallImageKey, undefined);
            assert.equal(executing?.smallImageText, undefined);
            assert.equal(executing?.party, undefined);
            assert.equal(executing?.largeImageKey, "antigravity");
            assert.ok(executing?.startTimestamp);

            await sm.handleHook({ event: "Stop", conversationId: "sub1", isSubagent: true, terminationReason: "NO_TOOL_CALL" });
            const review = await sm.handleHook({ event: "Stop", conversationId: "root", terminationReason: "NO_TOOL_CALL" });
            assert.equal(review?.details, "Working in Antigravity");
            assert.equal(review?.state, undefined);
            assert.equal(review?.smallImageKey, undefined);

            const idle = sm.handleIdleTimeout();
            assert.equal(idle?.details, "Working in Antigravity");
            assert.equal(idle?.state, undefined);
            assert.equal(idle?.smallImageKey, undefined);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("applies balanced vs showcase tool and sensitive filename rules in state machine", async () => {
        const balancedSm = new PresenceStateMachine({ ...DEFAULT_CONFIG, privacyProfile: "balanced" });
        const envAct = await balancedSm.handleHook({
            event: "PreToolUse",
            conversationId: "c1",
            toolName: "read_file",
            toolArgs: { Path: "/app/.env.production" }
        });
        assert.equal(envAct?.details, "Reading sensitive file");

        const cmdBalanced = await balancedSm.handleHook({
            event: "PreToolUse",
            conversationId: "c1",
            toolName: "run_command",
            toolArgs: { toolSummary: "Deploy prod", CommandLine: "npm run deploy --token=secret" }
        });
        assert.equal(cmdBalanced?.details, "Running: npm");

        const showcaseSm = new PresenceStateMachine({ ...DEFAULT_CONFIG, privacyProfile: "showcase" });
        const envShowcase = await showcaseSm.handleHook({
            event: "PreToolUse",
            conversationId: "c2",
            toolName: "read_file",
            toolArgs: { Path: "/app/.env" }
        });
        assert.equal(envShowcase?.details, "Reading sensitive file");

        const cmdShowcase = await showcaseSm.handleHook({
            event: "PreToolUse",
            conversationId: "c2",
            toolName: "run_command",
            toolArgs: { toolSummary: "Deploy using TOKEN=ghp_123456" }
        });
        assert.equal(cmdShowcase?.details, "Running: Deploy using TOKEN=***");
    });

    it("resolves per-workspace .agents/discord-rpc.json overrides with 5s TTL cache and env precedence", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ws-cfg-a-"));
        const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "ws-cfg-b-"));
        try {
            fs.mkdirSync(path.join(dirA, ".agents"), { recursive: true });
            fs.mkdirSync(path.join(dirB, ".agents"), { recursive: true });
            fs.writeFileSync(
                path.join(dirA, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "stealth", idleTimeoutSeconds: 90 }),
                "utf-8"
            );
            fs.writeFileSync(
                path.join(dirB, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "showcase", showRepoButton: false, idleTimeoutSeconds: 45 }),
                "utf-8"
            );

            let fakeNow = 10_000;
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, { now: () => fakeNow });

            // Workspace A: stealth with active subagent suppresses party/state/smallImage
            await sm.handleHook({ event: "PreInvocation", conversationId: "root-a", cwd: dirA });
            const actA = await sm.handleHook({ event: "PreInvocation", conversationId: "sub-a", isSubagent: true, cwd: dirA });
            assert.equal(actA?.details, "Working in Antigravity");
            assert.equal(actA?.state, undefined);
            assert.equal(actA?.party, undefined);
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 90);

            // Workspace B wins with EXECUTING_TOOL and uses showcase + showRepoButton: false + idleTimeoutSeconds: 45
            fakeNow = 11_000;
            await sm.handleHook({ event: "PreInvocation", conversationId: "root-b", cwd: dirB });
            const actB = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "sub-b",
                isSubagent: true,
                cwd: dirB,
                toolName: "run_command",
                toolArgs: { toolSummary: "Run integration tests" }
            });
            assert.equal(actB?.details, "Running: Run integration tests");
            assert.equal(actB?.state, `Project: ${path.basename(dirB)}`);
            assert.equal(actB?.buttons, undefined);
            assert.deepEqual(actB?.party, { id: "root-b", size: [2, 2] });
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 45);

            // Update Workspace B config on disk; cached within 5s, refreshed after > 5s
            fs.writeFileSync(
                path.join(dirB, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "stealth" }),
                "utf-8"
            );
            fakeNow = 13_000;
            const cachedB = sm.getCurrentActivity();
            assert.match(cachedB?.details ?? "", /Run integration tests/);

            fakeNow = 17_000;
            const refreshedB = sm.getCurrentActivity();
            assert.equal(refreshedB?.details, "Working in Antigravity");
            assert.equal(refreshedB?.party, undefined);

            // Explicit env override trumps workspace .agents/discord-rpc.json
            const envSm = new PresenceStateMachine(DEFAULT_CONFIG, {
                env: { AGY_DISCORD_PRIVACY_PROFILE: "showcase" },
                globalConfig: { privacyProfile: "stealth" }
            });
            fs.writeFileSync(
                path.join(dirA, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "stealth" }),
                "utf-8"
            );
            const envAct = await envSm.handleHook({
                event: "PreToolUse",
                conversationId: "c-env",
                cwd: dirA,
                toolName: "run_command",
                toolArgs: { toolSummary: "Full showcase command" }
            });
            assert.equal(envAct?.details, "Running: Full showcase command");
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
            fs.rmSync(dirB, { recursive: true, force: true });
        }
    });

    it("renders detected tech stack in small slot by default and reverts to brain on THINKING", async () => {
        const sm = new PresenceStateMachine(DEFAULT_CONFIG);
        const executing = await sm.handleHook({
            event: "PreToolUse",
            conversationId: "ts-small",
            toolName: "edit_file",
            toolArgs: { Path: "src/app.ts" }
        });
        assert.equal(executing?.smallImageKey, "typescript");
        assert.equal(executing?.smallImageText, "TypeScript");
        assert.equal(executing?.largeImageKey, "antigravity");
        assert.equal(executing?.largeImageText, "Antigravity");

        const thinking = await sm.handleHook({
            event: "PostToolUse",
            conversationId: "ts-small"
        });
        assert.equal(thinking?.smallImageKey, "brain");
        assert.equal(thinking?.smallImageText, "Thinking");
        assert.equal(thinking?.largeImageKey, "antigravity");
    });

    it("falls back to workspace manifest on non-file tools and suppresses both file and workspace stack on sensitive files", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-manifest-sens-"));
        try {
            fs.writeFileSync(path.join(tmpDir, "tsconfig.json"), "{}", "utf-8");

            // Default small slot
            const smSmall = new PresenceStateMachine(DEFAULT_CONFIG);
            const runCmd = await smSmall.handleHook({
                event: "PreToolUse",
                conversationId: "c-small",
                cwd: tmpDir,
                toolName: "run_command",
                toolArgs: { CommandLine: "npm test" }
            });
            assert.equal(runCmd?.smallImageKey, "typescript");
            assert.equal(runCmd?.smallImageText, "TypeScript");
            assert.equal(runCmd?.largeImageKey, "antigravity");

            const envSmall = await smSmall.handleHook({
                event: "PreToolUse",
                conversationId: "c-small",
                cwd: tmpDir,
                toolName: "read_file",
                toolArgs: { Path: path.join(tmpDir, ".env") }
            });
            assert.equal(envSmall?.smallImageKey, "gear");
            assert.equal(envSmall?.smallImageText, "Executing tool");
            assert.equal(envSmall?.largeImageKey, "antigravity");

            const keySmall = await smSmall.handleHook({
                event: "PreToolUse",
                conversationId: "c-small",
                cwd: tmpDir,
                toolName: "read_file",
                toolArgs: { Path: path.join(tmpDir, "id_rsa") }
            });
            assert.equal(keySmall?.smallImageKey, "gear");
            assert.equal(keySmall?.smallImageText, "Executing tool");
            assert.equal(keySmall?.largeImageKey, "antigravity");

            // Large slot
            const smLarge = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                techStackIconSlot: "large"
            });
            const runCmdLarge = await smLarge.handleHook({
                event: "PreToolUse",
                conversationId: "c-large",
                cwd: tmpDir,
                toolName: "run_command",
                toolArgs: { CommandLine: "npm test" }
            });
            assert.equal(runCmdLarge?.largeImageKey, "typescript");
            assert.equal(runCmdLarge?.largeImageText, "TypeScript — Antigravity");
            assert.equal(runCmdLarge?.smallImageKey, "gear");
            assert.equal(runCmdLarge?.smallImageText, "Executing tool");

            const envLarge = await smLarge.handleHook({
                event: "PreToolUse",
                conversationId: "c-large",
                cwd: tmpDir,
                toolName: "read_file",
                toolArgs: { Path: path.join(tmpDir, ".env") }
            });
            assert.equal(envLarge?.largeImageKey, "antigravity");
            assert.equal(envLarge?.largeImageText, "Antigravity");
            assert.equal(envLarge?.smallImageKey, "gear");
            assert.equal(envLarge?.smallImageText, "Executing tool");

            const keyLarge = await smLarge.handleHook({
                event: "PreToolUse",
                conversationId: "c-large",
                cwd: tmpDir,
                toolName: "read_file",
                toolArgs: { Path: path.join(tmpDir, "id_rsa") }
            });
            assert.equal(keyLarge?.largeImageKey, "antigravity");
            assert.equal(keyLarge?.largeImageText, "Antigravity");
            assert.equal(keyLarge?.smallImageKey, "gear");
            assert.equal(keyLarge?.smallImageText, "Executing tool");
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("never scans process.cwd() when cwd is omitted (DEFAULT_WORKSPACE_KEY isolation)", async () => {
        const smSmall = new PresenceStateMachine(DEFAULT_CONFIG);
        const execNoCwd = await smSmall.handleHook({
            event: "PreToolUse",
            conversationId: "no-cwd-small",
            toolName: "run_command",
            toolArgs: { CommandLine: "echo hi" }
        });
        assert.equal(execNoCwd?.smallImageKey, "gear");
        assert.equal(execNoCwd?.smallImageText, "Executing tool");
        assert.equal(execNoCwd?.largeImageKey, "antigravity");

        const smLarge = new PresenceStateMachine({
            ...DEFAULT_CONFIG,
            techStackIconSlot: "large"
        });
        const thinkNoCwd = await smLarge.handleHook({
            event: "PreInvocation",
            conversationId: "no-cwd-large"
        });
        assert.equal(thinkNoCwd?.smallImageKey, "brain");
        assert.equal(thinkNoCwd?.largeImageKey, "antigravity");
        assert.equal(thinkNoCwd?.largeImageText, "Antigravity");

        const execNoCwdLarge = await smLarge.handleHook({
            event: "PreToolUse",
            conversationId: "no-cwd-large",
            toolName: "run_command",
            toolArgs: { CommandLine: "echo hi" }
        });
        assert.equal(execNoCwdLarge?.smallImageKey, "gear");
        assert.equal(execNoCwdLarge?.largeImageKey, "antigravity");
        assert.equal(execNoCwdLarge?.largeImageText, "Antigravity");
    });

    it("disables tech stack icons for custom clientId under auto, allows explicit true, and suppresses in stealth", async () => {
        const customAuto = new PresenceStateMachine({
            ...DEFAULT_CONFIG,
            clientId: "999999999999999999",
            techStackIcons: "auto"
        });
        const autoAct = await customAuto.handleHook({
            event: "PreToolUse",
            conversationId: "c-auto",
            toolName: "edit_file",
            toolArgs: { Path: "src/app.ts" }
        });
        assert.equal(autoAct?.smallImageKey, "gear");
        assert.equal(autoAct?.smallImageText, "Executing tool");

        const customForced = new PresenceStateMachine({
            ...DEFAULT_CONFIG,
            clientId: "999999999999999999",
            techStackIcons: true
        });
        const forcedAct = await customForced.handleHook({
            event: "PreToolUse",
            conversationId: "c-forced",
            toolName: "edit_file",
            toolArgs: { Path: "src/app.ts" }
        });
        assert.equal(forcedAct?.smallImageKey, "typescript");
        assert.equal(forcedAct?.smallImageText, "TypeScript");

        const stealthSm = new PresenceStateMachine({
            ...DEFAULT_CONFIG,
            privacyProfile: "stealth",
            techStackIcons: true,
            techStackIconSlot: "large",
            showRepoButton: true,
            customButtonLabel: "Docs",
            customButtonUrl: "https://example.com/docs"
        });
        const stealthAct = await stealthSm.handleHook({
            event: "PreToolUse",
            conversationId: "c-stealth",
            toolName: "edit_file",
            toolArgs: { Path: "src/app.ts" }
        });
        assert.equal(stealthAct?.largeImageKey, "antigravity");
        assert.equal(stealthAct?.largeImageText, "Antigravity");
        assert.equal(stealthAct?.smallImageKey, undefined);
        assert.equal(stealthAct?.smallImageText, undefined);
        assert.equal(stealthAct?.buttons, undefined);

        // Daemon-style options (globalConfig: {} + env: { AGY_DISCORD_CLIENT_ID }) must preserve env clientId
        const daemonEnvAuto = new PresenceStateMachine(DEFAULT_CONFIG, {
            globalConfig: {},
            env: { AGY_DISCORD_CLIENT_ID: "999999999999999999" }
        });
        assert.equal(daemonEnvAuto.config.clientId, "999999999999999999");
        const daemonAutoAct = await daemonEnvAuto.handleHook({
            event: "PreToolUse",
            conversationId: "c-daemon-auto",
            toolName: "edit_file",
            toolArgs: { Path: "src/app.ts" }
        });
        assert.equal(daemonAutoAct?.smallImageKey, "gear");
        assert.equal(daemonAutoAct?.smallImageText, "Executing tool");

        const daemonEnvForced = new PresenceStateMachine(DEFAULT_CONFIG, {
            globalConfig: {},
            env: {
                AGY_DISCORD_CLIENT_ID: "999999999999999999",
                AGY_DISCORD_TECH_STACK_ICONS: "true"
            }
        });
        const daemonForcedAct = await daemonEnvForced.handleHook({
            event: "PreToolUse",
            conversationId: "c-daemon-forced",
            toolName: "edit_file",
            toolArgs: { Path: "src/app.ts" }
        });
        assert.equal(daemonForcedAct?.smallImageKey, "typescript");
        assert.equal(daemonForcedAct?.smallImageText, "TypeScript");
    });

    it("renders tech stack in large slot across active states and reverts to antigravity on IDLE", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-large-slot-"));
        try {
            fs.writeFileSync(path.join(tmpDir, "Cargo.toml"), '[package]\nname = "demo"\n', "utf-8");

            const sm = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                techStackIconSlot: "large"
            });

            const execAct = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "c-rust",
                cwd: tmpDir,
                toolName: "edit_file",
                toolArgs: { Path: path.join(tmpDir, "src", "main.rs") }
            });
            assert.equal(execAct?.largeImageKey, "rust");
            assert.equal(execAct?.largeImageText, "Rust — Antigravity");
            assert.equal(execAct?.smallImageKey, "gear");
            assert.equal(execAct?.smallImageText, "Executing tool");

            const thinkAct = await sm.handleHook({
                event: "PostToolUse",
                conversationId: "c-rust",
                cwd: tmpDir
            });
            assert.equal(thinkAct?.largeImageKey, "rust");
            assert.equal(thinkAct?.largeImageText, "Rust — Antigravity");
            assert.equal(thinkAct?.smallImageKey, "brain");

            const reviewAct = await sm.handleHook({
                event: "Stop",
                conversationId: "c-rust",
                cwd: tmpDir,
                terminationReason: "NO_TOOL_CALL"
            });
            assert.equal(reviewAct?.largeImageKey, "rust");
            assert.equal(reviewAct?.largeImageText, "Rust — Antigravity");
            assert.equal(reviewAct?.smallImageKey, "hourglass");

            const idleAct = sm.handleIdleTimeout();
            assert.equal(idleAct?.largeImageKey, "antigravity");
            assert.equal(idleAct?.largeImageText, "Antigravity");
            assert.equal(idleAct?.smallImageKey, "zzz");
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("builds smart View Branch URL when upstream exists, supports dual buttons, and handles partial/invalid Button 2", async () => {
        const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "state-dual-btn-"));
        try {
            const bareRemote = path.join(tmpBase, "remote.git");
            const gitRepo = path.join(tmpBase, "repo");
            const nonGitDir = path.join(tmpBase, "non-git");
            fs.mkdirSync(bareRemote);
            fs.mkdirSync(gitRepo);
            fs.mkdirSync(nonGitDir);

            execFileSync("git", ["init", "--bare"], { cwd: bareRemote, stdio: "ignore" });
            execFileSync("git", ["init"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["checkout", "-b", "feat/stage4"], { cwd: gitRepo, stdio: "ignore" });
            fs.writeFileSync(path.join(gitRepo, "README.md"), "# Demo");
            execFileSync("git", ["add", "."], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: gitRepo, stdio: "ignore" });

            // Local-only branch (no upstream yet) -> falls back to View Repository
            const smLocal = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                showRepoButton: true,
                showBranchUrl: true
            });
            const localAct = await smLocal.handleHook({
                event: "PreInvocation",
                conversationId: "c-local",
                cwd: gitRepo
            });
            // Push first, then point origin URL to GitHub HTTPS while keeping @{u} tracking ref.
            execFileSync("git", ["push", "-u", "origin", "feat/stage4"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync(
                "git",
                ["remote", "set-url", "origin", "https://github.com/test-owner/test-repo.git"],
                { cwd: gitRepo, stdio: "ignore" }
            );
            assert.equal(localAct?.buttons, undefined);

            // Tracked branch + showBranchUrl: true -> View Branch + Button 2
            const smTracked = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                showRepoButton: true,
                showBranchUrl: true,
                customButtonLabel: "Read Docs",
                customButtonUrl: "https://docs.example.com"
            });
            const trackedAct = await smTracked.handleHook({
                event: "PreInvocation",
                conversationId: "c-tracked",
                cwd: gitRepo
            });
            assert.deepEqual(trackedAct?.buttons, [
                { label: "View Branch", url: "https://github.com/test-owner/test-repo/tree/feat/stage4" },
                { label: "Read Docs", url: "https://docs.example.com" }
            ]);

            // showBranchUrl: false -> View Repository + Button 2
            const smNoBranch = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                showRepoButton: true,
                showBranchUrl: false,
                customButtonLabel: "Read Docs",
                customButtonUrl: "https://docs.example.com"
            });
            const noBranchAct = await smNoBranch.handleHook({
                event: "PreInvocation",
                conversationId: "c-no-branch",
                cwd: gitRepo
            });
            assert.deepEqual(noBranchAct?.buttons, [
                { label: "View Repository", url: "https://github.com/test-owner/test-repo" },
                { label: "Read Docs", url: "https://docs.example.com" }
            ]);

            // showRepoButton: false -> Button 2 appears alone
            const smOnlyCustom = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                showRepoButton: false,
                customButtonLabel: "Portfolio",
                customButtonUrl: "https://example.com"
            });
            const onlyCustomGit = await smOnlyCustom.handleHook({
                event: "PreInvocation",
                conversationId: "c-only-custom",
                cwd: gitRepo
            });
            assert.deepEqual(onlyCustomGit?.buttons, [
                { label: "Portfolio", url: "https://example.com" }
            ]);

            // Non-git workspace -> Button 2 appears alone even when showRepoButton is true
            const smNonGit = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                showRepoButton: true,
                customButtonLabel: "Portfolio",
                customButtonUrl: "https://example.com"
            });
            const nonGitAct = await smNonGit.handleHook({
                event: "PreInvocation",
                conversationId: "c-non-git",
                cwd: nonGitDir
            });
            assert.deepEqual(nonGitAct?.buttons, [
                { label: "Portfolio", url: "https://example.com" }
            ]);

            // Local-only branch (new branch without upstream) with https remote -> View Repository
            execFileSync("git", ["checkout", "-b", "local-feature"], { cwd: gitRepo, stdio: "ignore" });
            const smLocalHttps = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                showRepoButton: true,
                showBranchUrl: true
            });
            const localHttpsAct = await smLocalHttps.handleHook({
                event: "PreInvocation",
                conversationId: "c-local-https",
                cwd: gitRepo
            });
            assert.deepEqual(localHttpsAct?.buttons, [
                { label: "View Repository", url: "https://github.com/test-owner/test-repo" }
            ]);

            // Long customButtonLabel (> 32 chars) truncated cleanly
            const smLongLabel = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                showRepoButton: true,
                customButtonLabel: "Very Long Custom Companion Button Label",
                customButtonUrl: "https://docs.example.com"
            });
            const longLabelAct = await smLongLabel.handleHook({
                event: "PreInvocation",
                conversationId: "c-long-label",
                cwd: gitRepo
            });
            assert.equal(longLabelAct?.buttons?.length, 2);
            assert.equal(longLabelAct?.buttons?.[1]?.label.length, 32);
            assert.ok(longLabelAct?.buttons?.[1]?.label.endsWith("..."));

            // Partial / invalid Button 2 cases (including > 512 char URL) omit Button 2 cleanly without breaking Button 1
            for (const badCustom of [
                { customButtonUrl: "https://docs.example.com" },
                { customButtonLabel: "X", customButtonUrl: "https://docs.example.com" },
                { customButtonLabel: "Evil", customButtonUrl: "javascript:alert(1)" },
                { customButtonLabel: "Too Long URL", customButtonUrl: `https://docs.example.com/${"a".repeat(500)}` }
            ]) {
                const smBad = new PresenceStateMachine({
                    ...DEFAULT_CONFIG,
                    showRepoButton: true,
                    ...badCustom
                });
                const badAct = await smBad.handleHook({
                    event: "PreInvocation",
                    conversationId: "c-bad-btn2",
                    cwd: gitRepo
                });
                assert.deepEqual(badAct?.buttons, [
                    { label: "View Repository", url: "https://github.com/test-owner/test-repo" }
                ]);
            }

            // Stealth hides all buttons
            const smStealth = new PresenceStateMachine({
                ...DEFAULT_CONFIG,
                privacyProfile: "stealth",
                showRepoButton: true,
                customButtonLabel: "Docs",
                customButtonUrl: "https://docs.example.com"
            });
            const stealthAct = await smStealth.handleHook({
                event: "PreInvocation",
                conversationId: "c-stealth-btn",
                cwd: gitRepo
            });
            assert.equal(stealthAct?.buttons, undefined);
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
    });

    it("caches workspace tech stack manifest within techStackCacheTtlMs and refreshes after expiry", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "state-techstack-ttl-"));
        try {
            let now = 1_000;
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, {
                now: () => now,
                techStackCacheTtlMs: 30_000
            });

            // Initially no manifest -> falls back to default gear
            const initial = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "c-ttl",
                cwd: tmpDir,
                toolName: "run_command",
                toolArgs: { CommandLine: "cargo test" }
            });
            assert.equal(initial?.smallImageKey, "gear");

            // Add Cargo.toml while still within 30s TTL -> cached miss remains
            fs.writeFileSync(path.join(tmpDir, "Cargo.toml"), "[package]\nname = \"demo\"\n");
            now += 10_000;
            const cached = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "c-ttl",
                cwd: tmpDir,
                toolName: "run_command",
                toolArgs: { CommandLine: "cargo test" }
            });
            assert.equal(cached?.smallImageKey, "gear");

            // Advance past TTL -> manifest is re-scanned and Rust icon appears
            now += 25_000;
            const refreshed = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "c-ttl",
                cwd: tmpDir,
                toolName: "run_command",
                toolArgs: { CommandLine: "cargo test" }
            });
            assert.equal(refreshed?.smallImageKey, "rust");
            assert.equal(refreshed?.smallImageText, "Rust");
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
    });

    it("does not emit onTurnCompleted for short turns (< notifyMinSeconds) and starts subsequent turn fresh", async () => {
        let now = 1_000;
        const completed: CompletedTurnSummary[] = [];
        const sm = new PresenceStateMachine(
            { ...DEFAULT_CONFIG, notifyMinSeconds: 180, webhookUrl: "https://discord.com/api/webhooks/1/tok" },
            { now: () => now, onTurnCompleted: (s) => completed.push(s) }
        );

        await sm.handleHook({ event: "PreInvocation", conversationId: "c-short" });
        now += 10_000;
        await sm.handleHook({ event: "PreToolUse", conversationId: "c-short", toolName: "read_file", toolArgs: { Path: "a.ts" } });
        now += 169_000; // total 179s < 180s
        await sm.handleHook({ event: "Stop", conversationId: "c-short", terminationReason: "NO_TOOL_CALL" });
        assert.equal(completed.length, 0);

        // Next turn starts fresh from t = now (0 tool calls, not carrying over previous short turn)
        now += 5_000;
        await sm.handleHook({ event: "PreInvocation", conversationId: "c-short" });
        now += 180_000;
        await sm.handleHook({ event: "Stop", conversationId: "c-short", terminationReason: "NO_TOOL_CALL" });
        assert.equal(completed.length, 1);
        assert.equal(completed[0].durationSeconds, 180);
        assert.equal(completed[0].toolCalls, 0);
        assert.equal(completed[0].peakAgents, 1);
    });

    it("emits CompletedTurnSummary once on WAITING_REVIEW for long turns with git repoUrl button rules", async () => {
        const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "state-turn-summary-"));
        try {
            const bareRemote = path.join(tmpBase, "remote.git");
            const gitRepo = path.join(tmpBase, "my-repo");
            fs.mkdirSync(bareRemote);
            fs.mkdirSync(gitRepo);

            execFileSync("git", ["init", "--bare"], { cwd: bareRemote, stdio: "ignore" });
            execFileSync("git", ["init"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["checkout", "-b", "feat/notify"], { cwd: gitRepo, stdio: "ignore" });
            fs.writeFileSync(path.join(gitRepo, "README.md"), "# Demo");
            execFileSync("git", ["add", "."], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: gitRepo, stdio: "ignore" });
            execFileSync("git", ["push", "-u", "origin", "feat/notify"], { cwd: gitRepo, stdio: "ignore" });
            execFileSync(
                "git",
                ["remote", "set-url", "origin", "https://github.com/test-owner/my-repo.git"],
                { cwd: gitRepo, stdio: "ignore" }
            );

            // Case 1: showRepoButton: true, showBranchUrl: true -> branch URL
            let now = 10_000;
            const completedBranch: CompletedTurnSummary[] = [];
            const smBranch = new PresenceStateMachine(
                {
                    ...DEFAULT_CONFIG,
                    notifyMinSeconds: 120,
                    showRepoButton: true,
                    showBranchUrl: true,
                    webhookUrl: "https://discord.com/api/webhooks/123/secret"
                },
                { now: () => now, onTurnCompleted: (s) => completedBranch.push(s) }
            );

            await smBranch.handleHook({ event: "PreInvocation", conversationId: "c1", cwd: gitRepo });
            now += 10_000;
            await smBranch.handleHook({ event: "PreToolUse", conversationId: "c1", cwd: gitRepo, toolName: "read_file" });
            now += 10_000;
            await smBranch.handleHook({ event: "PreToolUse", conversationId: "sub1", isSubagent: true, cwd: gitRepo, toolName: "search_web" });
            now += 10_000;
            await smBranch.handleHook({ event: "Stop", conversationId: "sub1", isSubagent: true, terminationReason: "NO_TOOL_CALL" });
            now += 100_000; // total 130s >= 120s
            await smBranch.handleHook({ event: "Stop", conversationId: "c1", cwd: gitRepo, terminationReason: "NO_TOOL_CALL" });

            // Idle timeout afterward must not double-fire
            now += 300_000;
            smBranch.handleIdleTimeout();

            assert.equal(completedBranch.length, 1);
            assert.deepEqual(completedBranch[0], {
                workspaceKey: completedBranch[0].workspaceKey,
                privacyProfile: "balanced",
                durationSeconds: 130,
                toolCalls: 2,
                peakAgents: 2,
                completedAt: 140_000,
                repoName: "my-repo",
                branch: "feat/notify",
                repoUrl: "https://github.com/test-owner/my-repo/tree/feat/notify",
                webhookUrl: "https://discord.com/api/webhooks/123/secret"
            });

            // Case 2: showBranchUrl: false -> root repo URL
            now = 20_000;
            const completedRoot: CompletedTurnSummary[] = [];
            const smRoot = new PresenceStateMachine(
                {
                    ...DEFAULT_CONFIG,
                    notifyMinSeconds: 60,
                    showRepoButton: true,
                    showBranchUrl: false
                },
                { now: () => now, onTurnCompleted: (s) => completedRoot.push(s) }
            );
            await smRoot.handleHook({ event: "PreToolUse", conversationId: "c2", cwd: gitRepo, toolName: "read_file" });
            now += 65_000;
            await smRoot.handleHook({ event: "Stop", conversationId: "c2", cwd: gitRepo, terminationReason: "NO_TOOL_CALL" });
            assert.equal(completedRoot.length, 1);
            assert.equal(completedRoot[0].repoUrl, "https://github.com/test-owner/my-repo");
            assert.equal(completedRoot[0].toolCalls, 1);

            // Case 3: showRepoButton: false -> repoUrl omitted
            now = 30_000;
            const completedNoBtn: CompletedTurnSummary[] = [];
            const smNoBtn = new PresenceStateMachine(
                {
                    ...DEFAULT_CONFIG,
                    notifyMinSeconds: 60,
                    showRepoButton: false
                },
                { now: () => now, onTurnCompleted: (s) => completedNoBtn.push(s) }
            );
            await smNoBtn.handleHook({ event: "PreInvocation", conversationId: "c3", cwd: gitRepo });
            now += 60_000;
            await smNoBtn.handleHook({ event: "Stop", conversationId: "c3", cwd: gitRepo, terminationReason: "NO_TOOL_CALL" });
            assert.equal(completedNoBtn.length, 1);
            assert.equal(completedNoBtn[0].repoUrl, undefined);
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
    });

    it("does not start turn duration on SessionStart until PreInvocation or PreToolUse arrives", async () => {
        let now = 0;
        const completed: CompletedTurnSummary[] = [];
        const sm = new PresenceStateMachine(
            { ...DEFAULT_CONFIG, notifyMinSeconds: 180 },
            { now: () => now, onTurnCompleted: (s) => completed.push(s) }
        );

        await sm.handleHook({ event: "SessionStart", conversationId: "c-session" });
        now = 250_000;
        // Stop right after SessionStart without PreInvocation/PreToolUse -> must not emit
        await sm.handleHook({ event: "Stop", conversationId: "c-session", terminationReason: "NO_TOOL_CALL" });
        assert.equal(completed.length, 0);

        // SessionStart followed by PreInvocation later -> duration measured from PreInvocation
        now = 300_000;
        await sm.handleHook({ event: "SessionStart", conversationId: "c-session-2" });
        now = 450_000;
        await sm.handleHook({ event: "PreInvocation", conversationId: "c-session-2" });
        now = 500_000; // 200s since SessionStart, but only 50s since PreInvocation
        await sm.handleHook({ event: "Stop", conversationId: "c-session-2", terminationReason: "NO_TOOL_CALL" });
        assert.equal(completed.length, 0);

        // Next turn starting at 500_000 and ending at 680_000 emits 180s
        await sm.handleHook({ event: "PreInvocation", conversationId: "c-session-2" });
        now = 680_000;
        await sm.handleHook({ event: "Stop", conversationId: "c-session-2", terminationReason: "NO_TOOL_CALL" });
        assert.equal(completed.length, 1);
        assert.equal(completed[0].durationSeconds, 180);
    });

    it("isolates turn duration, toolCalls, and peakAgents across concurrent workspaces when background workspace finishes", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "turn-ws-a-"));
        const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "turn-ws-b-"));
        try {
            let now = 10_000;
            const completed: CompletedTurnSummary[] = [];
            const sm = new PresenceStateMachine(
                { ...DEFAULT_CONFIG, notifyMinSeconds: 180 },
                { now: () => now, onTurnCompleted: (s) => completed.push(s) }
            );

            // Workspace A starts with 2 tool calls and 2 subagents (peakAgents = 3)
            await sm.handleHook({ event: "PreInvocation", conversationId: "root-a", cwd: dirA });
            now += 1_000;
            await sm.handleHook({ event: "PreToolUse", conversationId: "root-a", cwd: dirA, toolName: "read_file" });
            now += 1_000;
            await sm.handleHook({ event: "PreInvocation", conversationId: "sub-a1", isSubagent: true, cwd: dirA });
            now += 1_000;
            await sm.handleHook({ event: "PreToolUse", conversationId: "sub-a2", isSubagent: true, cwd: dirA, toolName: "search_web" });
            now += 1_000;
            await sm.handleHook({ event: "Stop", conversationId: "sub-a1", isSubagent: true, terminationReason: "NO_TOOL_CALL" });
            await sm.handleHook({ event: "Stop", conversationId: "sub-a2", isSubagent: true, terminationReason: "NO_TOOL_CALL" });

            // Workspace B starts at t=20_000 with 4 tool calls and 1 subagent (peakAgents = 2)
            now = 20_000;
            await sm.handleHook({ event: "PreInvocation", conversationId: "root-b", cwd: dirB });
            await sm.handleHook({ event: "PreInvocation", conversationId: "sub-b1", isSubagent: true, cwd: dirB });
            for (let i = 0; i < 4; i++) {
                now += 1_000;
                await sm.handleHook({ event: "PreToolUse", conversationId: "root-b", cwd: dirB, toolName: "edit_file" });
            }

            // Workspace A finishes at t=210_000 (200s elapsed) while Workspace B remains active RPC winner
            now = 210_000;
            const act = await sm.handleHook({
                event: "Stop",
                conversationId: "root-a",
                cwd: dirA,
                terminationReason: "NO_TOOL_CALL"
            });

            assert.equal(act?.state, `Project: ${path.basename(dirB)}`);
            assert.equal(completed.length, 1);
            assert.equal(completed[0].repoName, path.basename(dirA));
            assert.equal(completed[0].durationSeconds, 200);
            assert.equal(completed[0].toolCalls, 2);
            assert.equal(completed[0].peakAgents, 3);

            // Workspace B finishes at t=230_000 (210s elapsed) -> unaffected counters
            await sm.handleHook({ event: "Stop", conversationId: "sub-b1", isSubagent: true, terminationReason: "NO_TOOL_CALL" });
            now = 230_000;
            await sm.handleHook({
                event: "Stop",
                conversationId: "root-b",
                cwd: dirB,
                terminationReason: "NO_TOOL_CALL"
            });

            assert.equal(completed.length, 2);
            assert.equal(completed[1].repoName, path.basename(dirB));
            assert.equal(completed[1].durationSeconds, 210);
            assert.equal(completed[1].toolCalls, 4);
            assert.equal(completed[1].peakAgents, 2);
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
            fs.rmSync(dirB, { recursive: true, force: true });
        }
    });

    it("resets turn metrics without emitting on explicit Stop cancellation or SessionEnd", async () => {
        let now = 1_000;
        const completed: CompletedTurnSummary[] = [];
        const sm = new PresenceStateMachine(
            { ...DEFAULT_CONFIG, notifyMinSeconds: 60 },
            { now: () => now, onTurnCompleted: (s) => completed.push(s) }
        );

        // Cancel via USER_CANCELED after > notifyMinSeconds
        await sm.handleHook({ event: "PreInvocation", conversationId: "c1" });
        await sm.handleHook({ event: "PreToolUse", conversationId: "c1", toolName: "read_file" });
        now += 100_000;
        await sm.handleHook({ event: "Stop", conversationId: "c1", terminationReason: "USER_CANCELED" });
        assert.equal(completed.length, 0);

        // Subsequent short turn starts fresh from 0
        now += 1_000;
        await sm.handleHook({ event: "PreInvocation", conversationId: "c1" });
        now += 30_000;
        await sm.handleHook({ event: "Stop", conversationId: "c1", terminationReason: "NO_TOOL_CALL" });
        assert.equal(completed.length, 0);

        // SessionEnd after > notifyMinSeconds resets without emitting
        now += 1_000;
        await sm.handleHook({ event: "PreInvocation", conversationId: "c2" });
        await sm.handleHook({ event: "PreToolUse", conversationId: "c2", toolName: "edit_file" });
        await sm.handleHook({ event: "PreToolUse", conversationId: "c2", toolName: "edit_file" });
        now += 120_000;
        await sm.handleHook({ event: "SessionEnd", conversationId: "c2" });
        assert.equal(completed.length, 0);

        // Subsequent long turn reflects only its own metrics
        now += 1_000;
        await sm.handleHook({ event: "PreInvocation", conversationId: "c2" });
        await sm.handleHook({ event: "PreToolUse", conversationId: "c2", toolName: "read_file" });
        now += 60_000;
        await sm.handleHook({ event: "Stop", conversationId: "c2", terminationReason: "NO_TOOL_CALL" });
        assert.equal(completed.length, 1);
        assert.equal(completed[0].durationSeconds, 60);
        assert.equal(completed[0].toolCalls, 1);
        assert.equal(completed[0].peakAgents, 1);
    });

    it("emits onTurnCompleted once when reapStaleSubagents recovers WAITING_REVIEW and resets without emitting on STOPPED", async () => {
        let now = 10_000;
        const completed: CompletedTurnSummary[] = [];
        const sm = new PresenceStateMachine(
            { ...DEFAULT_CONFIG, notifyMinSeconds: 15 },
            { now: () => now, subagentTtlMs: 5_000, onTurnCompleted: (s) => completed.push(s) }
        );

        // Primary finishes while subagent is still running (< 5s TTL)
        await sm.handleHook({ event: "PreInvocation", conversationId: "root" });
        now = 12_000;
        await sm.handleHook({ event: "PreToolUse", conversationId: "sub1", isSubagent: true, toolName: "search_web" });
        now = 14_000;
        await sm.handleHook({ event: "Stop", conversationId: "root", terminationReason: "NO_TOOL_CALL" });
        assert.equal(completed.length, 0);

        // Advance past subagent TTL (last subagent update at 12_000; at 26_000 elapsed=14s >= 5s TTL, turn elapsed=16s >= 15s)
        now = 26_000;
        const reaped = sm.reapStaleSubagents();
        assert.equal(reaped.prunedCount, 1);
        assert.equal(reaped.status, PresenceStatus.WAITING_REVIEW);
        assert.equal(completed.length, 1);
        assert.equal(completed[0].durationSeconds, 16);
        assert.equal(completed[0].toolCalls, 1);
        assert.equal(completed[0].peakAgents, 2);
        assert.equal(completed[0].completedAt, 26_000);

        // Calling reapStaleSubagents or handleHook again must not double-fire
        now = 30_000;
        sm.reapStaleSubagents();
        await sm.handleHook({ event: "PostInvocation", conversationId: "root" });
        assert.equal(completed.length, 1);

        // Subagent-only workspace pruned to STOPPED resets turn fields without emitting
        const dirSub = fs.mkdtempSync(path.join(os.tmpdir(), "turn-sub-only-"));
        try {
            now = 50_000;
            await sm.handleHook({ event: "PreToolUse", conversationId: "sub-only", isSubagent: true, cwd: dirSub, toolName: "read_file" });
            now = 70_000; // > 5s TTL and > 15s notifyMinSeconds
            const subReaped = sm.reapStaleSubagents();
            assert.equal(subReaped.prunedCount, 1);
            assert.equal(completed.length, 1);

            // Subsequent primary turn in same workspace starts fresh
            now = 80_000;
            await sm.handleHook({ event: "PreInvocation", conversationId: "fresh-root", cwd: dirSub });
            now = 95_000;
            await sm.handleHook({ event: "Stop", conversationId: "fresh-root", cwd: dirSub, terminationReason: "NO_TOOL_CALL" });
            assert.equal(completed.length, 2);
            assert.equal(completed[1].durationSeconds, 15);
            assert.equal(completed[1].toolCalls, 0);
            assert.equal(completed[1].peakAgents, 1);
        } finally {
            fs.rmSync(dirSub, { recursive: true, force: true });
        }
    });

    it("omits repoName, branch, and repoUrl in stealth privacyProfile while keeping duration, toolCalls, peakAgents, and webhookUrl", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "turn-stealth-"));
        try {
            execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["checkout", "-b", "secret-branch"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });
            execFileSync("git", ["config", "remote.origin.url", "https://github.com/org/private-repo.git"], { cwd: tmpDir, stdio: "ignore" });

            let now = 5_000;
            const completed: CompletedTurnSummary[] = [];
            const sm = new PresenceStateMachine(
                {
                    ...DEFAULT_CONFIG,
                    privacyProfile: "stealth",
                    showRepoButton: true,
                    notifyMinSeconds: 30,
                    webhookUrl: "https://discord.com/api/webhooks/1/tok"
                },
                { now: () => now, onTurnCompleted: (s) => completed.push(s) }
            );

            await sm.handleHook({ event: "PreInvocation", conversationId: "c-stealth", cwd: tmpDir });
            await sm.handleHook({ event: "PreToolUse", conversationId: "c-stealth", cwd: tmpDir, toolName: "read_file" });
            now += 35_000;
            await sm.handleHook({ event: "Stop", conversationId: "c-stealth", cwd: tmpDir, terminationReason: "NO_TOOL_CALL" });

            assert.equal(completed.length, 1);
            assert.equal(completed[0].privacyProfile, "stealth");
            assert.equal(completed[0].durationSeconds, 35);
            assert.equal(completed[0].toolCalls, 1);
            assert.equal(completed[0].peakAgents, 1);
            assert.equal(completed[0].webhookUrl, "https://discord.com/api/webhooks/1/tok");
            assert.equal(completed[0].repoName, undefined);
            assert.equal(completed[0].branch, undefined);
            assert.equal(completed[0].repoUrl, undefined);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("swallows exceptions thrown by onTurnCompleted in both handleHook and reapStaleSubagents", async () => {
        let now = 1_000;
        let callCount = 0;
        const sm = new PresenceStateMachine(
            { ...DEFAULT_CONFIG, notifyMinSeconds: 10 },
            {
                now: () => now,
                subagentTtlMs: 5_000,
                onTurnCompleted: () => {
                    callCount++;
                    throw new Error("listener boom");
                }
            }
        );

        await sm.handleHook({ event: "PreInvocation", conversationId: "c1" });
        now += 15_000;
        const act = await sm.handleHook({ event: "Stop", conversationId: "c1", terminationReason: "NO_TOOL_CALL" });
        assert.equal(callCount, 1);
        assert.equal(act?.details, "Waiting for user review");

        now += 1_000;
        await sm.handleHook({ event: "PreInvocation", conversationId: "c2" });
        await sm.handleHook({ event: "PreInvocation", conversationId: "sub2", isSubagent: true });
        now += 2_000;
        await sm.handleHook({ event: "Stop", conversationId: "c2", terminationReason: "NO_TOOL_CALL" });
        now += 10_000;
        const reaped = sm.reapStaleSubagents();
        assert.equal(callCount, 2);
        assert.equal(reaped.prunedCount, 1);
        assert.equal(reaped.status, PresenceStatus.WAITING_REVIEW);
    });

    it("hot-reloads global config while preserving startup clientId, config reference, env overrides, and workspace overrides", async () => {
        const dirDefault = fs.mkdtempSync(path.join(os.tmpdir(), "state-reload-default-"));
        const dirWorkspaceOverride = fs.mkdtempSync(path.join(os.tmpdir(), "state-reload-ws-"));
        try {
            fs.mkdirSync(path.join(dirWorkspaceOverride, ".agents"), { recursive: true });
            fs.writeFileSync(
                path.join(dirWorkspaceOverride, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "balanced", idleTimeoutSeconds: 90 }),
                "utf-8"
            );

            let fakeNow = 10_000;
            const startupConfig = {
                ...DEFAULT_CONFIG,
                clientId: "111111111111111111",
                privacyProfile: "balanced" as const,
                idleTimeoutSeconds: 300,
                customButtonLabel: "Startup",
                customButtonUrl: "https://startup.example.com"
            };
            const sm = new PresenceStateMachine(startupConfig, {
                now: () => fakeNow,
                gitProbe: async () => ({ info: { repoName: "demo", branch: "main" }, timedOut: false })
            });
            const initialConfigRef = sm.config;

            await sm.handleHook({
                event: "PreToolUse",
                conversationId: "c-default",
                cwd: dirDefault,
                toolName: "read_file",
                toolArgs: { Path: "src/app.ts" }
            });
            assert.equal(sm.getCurrentActivity()?.details, "Reading app.ts");
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 300);

            const reloaded = sm.updateGlobalConfig({
                clientId: "999999999999999999",
                privacyProfile: "stealth",
                idleTimeoutSeconds: 60
            });
            assert.equal(sm.config, initialConfigRef);
            assert.equal(sm.config.clientId, "111111111111111111");
            assert.equal(sm.config.privacyProfile, "stealth");
            assert.equal(sm.config.idleTimeoutSeconds, 60);
            assert.equal(sm.config.customButtonLabel, undefined);
            assert.equal(sm.config.customButtonUrl, undefined);
            assert.equal(DEFAULT_CONFIG.privacyProfile, "balanced");
            assert.equal(DEFAULT_CONFIG.idleTimeoutSeconds, 300);

            assert.equal(reloaded?.details, "Working in Antigravity");
            assert.equal(reloaded?.state, undefined);
            assert.equal(sm.getCurrentActivity()?.details, "Working in Antigravity");
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 60);

            // Workspace .agents/discord-rpc.json overrides continue winning over hot-reloaded global config
            fakeNow = 12_000;
            await sm.handleHook({
                event: "PreToolUse",
                conversationId: "c-ws",
                cwd: dirWorkspaceOverride,
                toolName: "edit_file",
                toolArgs: { Path: "src/index.ts" }
            });
            const wsActivity = sm.updateGlobalConfig({
                clientId: "999999999999999999",
                privacyProfile: "stealth",
                idleTimeoutSeconds: 45,
                customButtonLabel: "Global Docs",
                customButtonUrl: "https://docs.example.com"
            });
            assert.equal(sm.config.clientId, "111111111111111111");
            assert.equal(wsActivity?.details, "Editing index.ts");
            assert.deepEqual(wsActivity?.buttons, [{ label: "Global Docs", url: "https://docs.example.com" }]);
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 90);

            // AGY_DISCORD_* env overrides continue winning over hot-reloaded global config
            const envSm = new PresenceStateMachine(DEFAULT_CONFIG, {
                now: () => fakeNow,
                env: {
                    AGY_DISCORD_CLIENT_ID: "222222222222222222",
                    AGY_DISCORD_PRIVACY_PROFILE: "showcase",
                    AGY_DISCORD_IDLE_TIMEOUT: "420"
                },
                gitProbe: async () => ({ info: {}, timedOut: false })
            });
            await envSm.handleHook({
                event: "PreToolUse",
                conversationId: "c-env",
                cwd: dirDefault,
                toolName: "run_command",
                toolArgs: { toolSummary: "Run full suite" }
            });
            const envReloaded = envSm.updateGlobalConfig({
                clientId: "999999999999999999",
                privacyProfile: "stealth",
                idleTimeoutSeconds: 30
            });
            assert.equal(envSm.config.clientId, "222222222222222222");
            assert.equal(envSm.config.privacyProfile, "showcase");
            assert.equal(envReloaded?.details, "Running: Run full suite");
            assert.equal(envSm.getActiveIdleTimeoutSeconds(), 420);
        } finally {
            fs.rmSync(dirDefault, { recursive: true, force: true });
            fs.rmSync(dirWorkspaceOverride, { recursive: true, force: true });
        }
    });

    it("trips git circuit breaker after 3 timeouts, skips probes during cooldown, retains cached gitInfo, and recovers", async () => {
        const dirSlow = fs.mkdtempSync(path.join(os.tmpdir(), "state-git-breaker-slow-"));
        const dirHealthy = fs.mkdtempSync(path.join(os.tmpdir(), "state-git-breaker-ok-"));
        try {
            let fakeNow = 10_000;
            let slowCalls = 0;
            let healthyCalls = 0;
            let slowResult: GitInfoResult = {
                info: { repoName: "slow-repo", branch: "feat/initial" },
                timedOut: false
            };
            const openedWorkspaces: string[] = [];

            const sm = new PresenceStateMachine(DEFAULT_CONFIG, {
                now: () => fakeNow,
                gitProbe: async (dirPath) => {
                    if (path.resolve(dirPath) === path.resolve(dirSlow)) {
                        slowCalls += 1;
                        return slowResult;
                    }
                    healthyCalls += 1;
                    return { info: { repoName: "healthy-repo", branch: "main" }, timedOut: false };
                },
                onGitCircuitOpen: (workspaceKey) => {
                    openedWorkspaces.push(workspaceKey);
                }
            });

            // Initial healthy fetch populates cached gitInfo
            const initialAct = await sm.handleHook({
                event: "PreInvocation",
                conversationId: "c-slow",
                cwd: dirSlow
            });
            assert.equal(slowCalls, 1);
            assert.equal(initialAct?.state, "Project: slow-repo (feat/initial)");

            // Next 3 probes time out (each > 5s git cache TTL)
            slowResult = { info: {}, timedOut: true };
            fakeNow += 6_000;
            await sm.handleHook({ event: "PreInvocation", conversationId: "c-slow", cwd: dirSlow });
            assert.equal(slowCalls, 2);
            assert.equal(openedWorkspaces.length, 0);

            fakeNow += 6_000;
            await sm.handleHook({ event: "PreInvocation", conversationId: "c-slow", cwd: dirSlow });
            assert.equal(slowCalls, 3);
            assert.equal(openedWorkspaces.length, 0);

            fakeNow += 6_000;
            const onTripAct = await sm.handleHook({ event: "PreInvocation", conversationId: "c-slow", cwd: dirSlow });
            assert.equal(slowCalls, 4);
            assert.equal(openedWorkspaces.length, 1);
            // Cached gitInfo must remain intact after timeout
            assert.equal(onTripAct?.state, "Project: slow-repo (feat/initial)");

            // During 30s cooldown, gitProbe is skipped even past the 5s cache TTL
            fakeNow += 10_000;
            const duringCooldownAct = await sm.handleHook({
                event: "PreInvocation",
                conversationId: "c-slow",
                cwd: dirSlow
            });
            assert.equal(slowCalls, 4);
            assert.equal(duringCooldownAct?.state, "Project: slow-repo (feat/initial)");

            // Healthy workspace has an isolated breaker and still probes normally
            const healthyAct = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "c-healthy",
                cwd: dirHealthy,
                toolName: "read_file"
            });
            assert.equal(healthyCalls, 1);
            assert.equal(healthyAct?.state, "Project: healthy-repo (main)");

            // After 30s cooldown expires, half-open probe runs and recovers on success
            fakeNow += 25_000; // total 35s since trip >= 30s cooldown
            slowResult = {
                info: { repoName: "slow-repo", branch: "feat/recovered" },
                timedOut: false
            };
            const recoveredAct = await sm.handleHook({
                event: "PreToolUse",
                conversationId: "c-slow",
                cwd: dirSlow,
                toolName: "edit_file"
            });
            assert.equal(slowCalls, 5);
            assert.equal(recoveredAct?.state, "Project: slow-repo (feat/recovered)");
        } finally {
            fs.rmSync(dirSlow, { recursive: true, force: true });
            fs.rmSync(dirHealthy, { recursive: true, force: true });
        }
    });

    it("does not trip git circuit breaker on normal non-git responses", async () => {
        const dirNonGit = fs.mkdtempSync(path.join(os.tmpdir(), "state-git-nongit-"));
        try {
            let fakeNow = 10_000;
            let probeCalls = 0;
            let openedCount = 0;

            const sm = new PresenceStateMachine(DEFAULT_CONFIG, {
                now: () => fakeNow,
                gitProbe: async () => {
                    probeCalls += 1;
                    return { info: {}, timedOut: false };
                },
                onGitCircuitOpen: () => {
                    openedCount += 1;
                }
            });

            for (let i = 0; i < 5; i += 1) {
                await sm.handleHook({ event: "PreInvocation", conversationId: "c-nongit", cwd: dirNonGit });
                fakeNow += 6_000;
            }

            assert.equal(probeCalls, 5);
            assert.equal(openedCount, 0);
        } finally {
            fs.rmSync(dirNonGit, { recursive: true, force: true });
        }
    });

    it("returns STOPPED status snapshot with zero counts and no activeWorkspaceName when idle/empty", () => {
        const sm = new PresenceStateMachine({
            ...DEFAULT_CONFIG,
            privacyProfile: "balanced",
            webhookUrl: "https://discord.com/api/webhooks/111222/secret-tok"
        });

        const snapshot = sm.getStatusSnapshot();
        assert.deepEqual(snapshot, {
            status: PresenceStatus.STOPPED,
            activeWorkspaces: 0,
            activeSubagents: 0,
            effectivePrivacyProfile: "balanced"
        });
        assert.equal(snapshot.activeWorkspaceName, undefined);
        assert.ok(!JSON.stringify(snapshot).includes("secret-tok"));
    });

    it("returns accurate counts and sanitized metadata in getStatusSnapshot without leaking cwd or webhookUrl", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-ws-a-"));
        const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-ws-b-"));
        const webhookUrl = "https://discord.com/api/webhooks/333444/super_secret_webhook_token";
        try {
            let fakeNow = 50_000;
            const sm = new PresenceStateMachine(
                {
                    ...DEFAULT_CONFIG,
                    privacyProfile: "showcase",
                    webhookUrl
                },
                {
                    now: () => fakeNow,
                    gitProbe: async (cwd) => ({
                        info: {
                            repoName: cwd === dirA ? "repo-alpha" : "repo-beta",
                            branch: cwd === dirA ? "main" : "feat/status"
                        },
                        timedOut: false
                    })
                }
            );

            await sm.handleHook({ event: "PreInvocation", conversationId: "main-a", cwd: dirA });
            await sm.handleHook({ event: "PreInvocation", conversationId: "sub-a", isSubagent: true, cwd: dirA });
            fakeNow = 51_000;
            await sm.handleHook({
                event: "PreToolUse",
                conversationId: "main-b",
                cwd: dirB,
                toolName: "read_file",
                toolArgs: { Path: path.join(dirB, "src", "index.ts") }
            });

            const snapshot = sm.getStatusSnapshot();
            assert.equal(snapshot.status, PresenceStatus.EXECUTING_TOOL);
            assert.equal(snapshot.activeWorkspaces, 2);
            assert.equal(snapshot.activeSubagents, 1);
            assert.equal(snapshot.effectivePrivacyProfile, "showcase");
            assert.equal(snapshot.activeWorkspaceName, "repo-beta");
            assert.match(snapshot.currentDetails ?? "", /Reading index\.ts/);
            assert.equal(snapshot.currentState, "Project: repo-beta (feat/status)");

            const serialized = JSON.stringify(snapshot);
            assert.ok(!serialized.includes(dirA));
            assert.ok(!serialized.includes(dirB));
            assert.ok(!serialized.includes(webhookUrl));
            assert.ok(!serialized.includes("super_secret_webhook_token"));
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
            fs.rmSync(dirB, { recursive: true, force: true });
        }
    });

    it("omits activeWorkspaceName in getStatusSnapshot under stealth and for default workspace", async () => {
        const stealthDir = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-stealth-"));
        try {
            const stealthSm = new PresenceStateMachine(
                { ...DEFAULT_CONFIG, privacyProfile: "stealth" },
                {
                    gitProbe: async () => ({
                        info: { repoName: "hidden-repo", branch: "secret-branch" },
                        timedOut: false
                    })
                }
            );
            await stealthSm.handleHook({
                event: "PreToolUse",
                conversationId: "c-stealth",
                cwd: stealthDir,
                toolName: "edit_file",
                toolArgs: { Path: "secret.ts" }
            });

            const stealthSnapshot = stealthSm.getStatusSnapshot();
            assert.equal(stealthSnapshot.status, PresenceStatus.EXECUTING_TOOL);
            assert.equal(stealthSnapshot.effectivePrivacyProfile, "stealth");
            assert.equal(stealthSnapshot.activeWorkspaceName, undefined);
            assert.equal("activeWorkspaceName" in stealthSnapshot, false);
            assert.equal(stealthSnapshot.currentDetails, "Working in Antigravity");
            assert.equal(stealthSnapshot.currentState, undefined);
            assert.ok(!JSON.stringify(stealthSnapshot).includes("hidden-repo"));
            assert.ok(!JSON.stringify(stealthSnapshot).includes(stealthDir));

            const defaultWsSm = new PresenceStateMachine({ ...DEFAULT_CONFIG, privacyProfile: "balanced" });
            await defaultWsSm.handleHook({ event: "PreInvocation", conversationId: "c-default" });
            const defaultSnapshot = defaultWsSm.getStatusSnapshot();
            assert.equal(defaultSnapshot.activeWorkspaces, 1);
            assert.equal(defaultSnapshot.activeWorkspaceName, undefined);
            assert.equal("activeWorkspaceName" in defaultSnapshot, false);
        } finally {
            fs.rmSync(stealthDir, { recursive: true, force: true });
        }
    });

    it("returns only global/env webhookUrl from getEffectiveWebhookUrl and ignores workspace overrides", async () => {
        const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-webhook-ws-"));
        try {
            fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
            fs.writeFileSync(
                path.join(wsDir, ".agents", "discord-rpc.json"),
                JSON.stringify({
                    webhookUrl: "https://discord.com/api/webhooks/999/workspace-ignored"
                }),
                "utf-8"
            );

            const noneSm = new PresenceStateMachine(DEFAULT_CONFIG, { env: {} });
            await noneSm.handleHook({ event: "PreInvocation", conversationId: "c-none", cwd: wsDir });
            assert.equal(noneSm.getEffectiveWebhookUrl(), undefined);

            const globalSm = new PresenceStateMachine(
                { ...DEFAULT_CONFIG, webhookUrl: "  https://discord.com/api/webhooks/111/global-ok  " },
                { env: {} }
            );
            await globalSm.handleHook({ event: "PreInvocation", conversationId: "c-global", cwd: wsDir });
            assert.equal(
                globalSm.getEffectiveWebhookUrl(),
                "https://discord.com/api/webhooks/111/global-ok"
            );

            const envSm = new PresenceStateMachine(
                { ...DEFAULT_CONFIG, webhookUrl: "https://discord.com/api/webhooks/111/global-ok" },
                { env: { AGY_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/222/env-wins" } }
            );
            await envSm.handleHook({ event: "PreInvocation", conversationId: "c-env", cwd: wsDir });
            assert.equal(
                envSm.getEffectiveWebhookUrl(),
                "https://discord.com/api/webhooks/222/env-wins"
            );
        } finally {
            fs.rmSync(wsDir, { recursive: true, force: true });
        }
    });

    it("builds redacted, winning-first workspace snapshots for Control Center", async () => {
        const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "cc-snap-home-"));
        const dirA = path.join(fakeHome, "projects", "alpha-app");
        const dirB = path.join(fakeHome, "projects", "beta-app");
        const dirC = path.join(fakeHome, "projects", "gamma-bad");
        fs.mkdirSync(path.join(dirA, ".agents"), { recursive: true });
        fs.mkdirSync(dirB, { recursive: true });
        fs.mkdirSync(path.join(dirC, ".agents"), { recursive: true });

        try {
            fs.writeFileSync(
                path.join(dirA, ".agents", "discord-rpc.json"),
                JSON.stringify({
                    privacyProfile: "stealth",
                    webhookUrl: "https://discord.com/api/webhooks/999/ws-secret",
                    logEnabled: false,
                    clientId: "999999",
                    idleTimeoutSeconds: 45
                }),
                "utf-8"
            );
            fs.writeFileSync(path.join(dirC, ".agents", "discord-rpc.json"), "{bad json", "utf-8");

            let fakeNow = 100_000;
            const sm = new PresenceStateMachine(
                {
                    ...DEFAULT_CONFIG,
                    privacyProfile: "balanced",
                    webhookUrl: "https://discord.com/api/webhooks/111/global-secret"
                },
                {
                    now: () => fakeNow,
                    gitProbe: async (cwd) => {
                        if (cwd === dirA) {
                            return { info: { repoName: "alpha-repo", branch: "main" }, timedOut: false };
                        }
                        if (cwd === dirB) {
                            return { info: { repoName: "beta-repo", branch: "feat/ui" }, timedOut: false };
                        }
                        return { info: {}, timedOut: true };
                    }
                }
            );

            // Workspace A: THINKING with 1 subagent, valid workspace config (stealth)
            await sm.handleHook({ event: "PreInvocation", conversationId: "main-a", cwd: dirA });
            await sm.handleHook({ event: "PreInvocation", conversationId: "sub-a", isSubagent: true, cwd: dirA });

            // Workspace B: EXECUTING_TOOL -> wins arbitration even though updated slightly earlier or later
            fakeNow = 101_000;
            await sm.handleHook({
                event: "PreToolUse",
                conversationId: "main-b",
                cwd: dirB,
                toolName: "read_file",
                toolArgs: { Path: "index.ts" }
            });

            // Workspace C: STOPPED with malformed workspace config and 1 git timeout
            fakeNow = 102_000;
            await sm.handleHook({
                event: "Stop",
                conversationId: "main-c",
                cwd: dirC,
                terminationReason: "USER_CANCELED"
            });

            // Default workspace with STOPPED session should be excluded
            await sm.handleHook({
                event: "Stop",
                conversationId: "default-stopped",
                terminationReason: "USER_CANCELED"
            });

            const snapshots = sm.getControlCenterWorkspaceSnapshots(fakeHome);
            assert.equal(snapshots.length, 3);
            assert.equal(snapshots[0].key, toPublicWorkspaceId(normalizeWorkspaceKey(dirB)));
            assert.match(snapshots[0].key, /^ws_[0-9a-f]{16}$/);
            assert.equal(snapshots[0].name, "beta-repo");
            assert.equal(snapshots[0].branch, "feat/ui");
            assert.equal(snapshots[0].status, PresenceStatus.EXECUTING_TOOL);
            assert.equal(snapshots[0].activeSubagents, 0);
            assert.equal(snapshots[0].effectivePrivacyProfile, "balanced");
            assert.equal(snapshots[0].hasWorkspaceConfig, false);
            assert.deepEqual(snapshots[0].workspaceOverrides, {});
            assert.deepEqual(snapshots[0].gitBreaker, { open: false, failCount: 0, remainingMs: 0 });
            assert.ok(snapshots[0].displayPath.startsWith("<USER_HOME>"));
            assert.ok(!snapshots[0].displayPath.includes(fakeHome));

            // Second is gamma-bad (most-recently-updated non-winner: updatedAt = 102_000)
            assert.equal(snapshots[1].key, toPublicWorkspaceId(normalizeWorkspaceKey(dirC)));
            assert.match(snapshots[1].key, /^ws_[0-9a-f]{16}$/);
            assert.equal(snapshots[1].name, "gamma-bad");
            assert.equal(snapshots[1].hasWorkspaceConfig, false);
            assert.deepEqual(snapshots[1].workspaceOverrides, {});
            assert.equal(snapshots[1].gitBreaker.failCount, 1);
            assert.equal(snapshots[1].gitBreaker.open, false);
            assert.equal(snapshots[1].branch, undefined);

            // Third is alpha-app (updatedAt = 100_000)
            assert.equal(snapshots[2].key, toPublicWorkspaceId(normalizeWorkspaceKey(dirA)));
            assert.match(snapshots[2].key, /^ws_[0-9a-f]{16}$/);
            assert.equal(snapshots[2].name, "alpha-repo");
            assert.equal(snapshots[2].branch, "main");
            assert.equal(snapshots[2].status, PresenceStatus.THINKING);
            assert.equal(snapshots[2].activeSubagents, 1);
            assert.equal(snapshots[2].effectivePrivacyProfile, "stealth");
            assert.equal(snapshots[2].hasWorkspaceConfig, true);
            assert.deepEqual(snapshots[2].workspaceOverrides, {
                privacyProfile: "stealth",
                privacyMode: true,
                idleTimeoutSeconds: 45
            });

            for (const [snap, folder] of [
                [snapshots[0], "beta-app"],
                [snapshots[1], "gamma-bad"],
                [snapshots[2], "alpha-app"]
            ] as const) {
                assert.equal(snap.key.toLowerCase().includes(folder), false);
                assert.equal(snap.key.includes("/"), false);
                assert.equal(snap.key.includes("\\"), false);
            }

            const serialized = JSON.stringify(snapshots);
            const lowerSerialized = serialized.toLowerCase();
            for (const variant of new Set([
                fakeHome,
                fakeHome.replace(/\\/g, "/"),
                fakeHome.replace(/\//g, "\\"),
                JSON.stringify(fakeHome).slice(1, -1)
            ])) {
                assert.ok(!lowerSerialized.includes(variant.toLowerCase()), `Leaked fakeHome variant: ${variant}`);
            }
            assert.ok(!serialized.includes("ws-secret"));
            assert.ok(!serialized.includes("global-secret"));

            // Active DEFAULT_WORKSPACE_KEY is included without leaking process.cwd()
            await sm.handleHook({ event: "PreInvocation", conversationId: "default-active" });
            const withDefault = sm.getControlCenterWorkspaceSnapshots(fakeHome);
            const defaultItem = withDefault.find((w) => w.key === DEFAULT_WORKSPACE_KEY);
            assert.ok(defaultItem);
            assert.equal(defaultItem.hasWorkspaceConfig, false);
            assert.deepEqual(defaultItem.workspaceOverrides, {});
            assert.ok(!defaultItem.displayPath.includes(process.cwd()));
        } finally {
            fs.rmSync(fakeHome, { recursive: true, force: true });
        }
    });

    it("invalidates workspace config cache immediately for target or all workspaces", async () => {
        const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ws-inv-a-"));
        const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "ws-inv-b-"));
        try {
            fs.mkdirSync(path.join(dirA, ".agents"), { recursive: true });
            fs.mkdirSync(path.join(dirB, ".agents"), { recursive: true });
            fs.writeFileSync(
                path.join(dirA, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "showcase", idleTimeoutSeconds: 60 }),
                "utf-8"
            );
            fs.writeFileSync(
                path.join(dirB, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "showcase", idleTimeoutSeconds: 70 }),
                "utf-8"
            );

            // Use small timestamp (< 5000ms TTL) to ensure invalidation works even near epoch 0
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, { now: () => 1_000 });
            await sm.handleHook({ event: "PreInvocation", conversationId: "c-a", cwd: dirA });
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 60);

            fs.writeFileSync(
                path.join(dirA, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "stealth", idleTimeoutSeconds: 15 }),
                "utf-8"
            );
            // Still cached before invalidation
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 60);

            // Invalidating an unrelated workspace keeps dirA cached
            sm.invalidateWorkspaceConfigCache(normalizeWorkspaceKey(dirB));
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 60);

            // Invalidating dirA by internal normalized key refreshes immediately
            sm.invalidateWorkspaceConfigCache(normalizeWorkspaceKey(dirA));
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 15);
            assert.equal(sm.getCurrentActivity()?.details, "Working in Antigravity");

            // Invalidating dirA by opaque public ID also refreshes immediately
            fs.writeFileSync(
                path.join(dirA, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "showcase", idleTimeoutSeconds: 77 }),
                "utf-8"
            );
            sm.invalidateWorkspaceConfigCache(toPublicWorkspaceId(normalizeWorkspaceKey(dirA)));
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 77);

            // Invalidating all workspaces refreshes again
            fs.writeFileSync(
                path.join(dirA, ".agents", "discord-rpc.json"),
                JSON.stringify({ privacyProfile: "balanced", idleTimeoutSeconds: 99 }),
                "utf-8"
            );
            sm.invalidateWorkspaceConfigCache();
            assert.equal(sm.getActiveIdleTimeoutSeconds(), 99);
            assert.match(sm.getCurrentActivity()?.details ?? "", /Agent is thinking/);
        } finally {
            fs.rmSync(dirA, { recursive: true, force: true });
            fs.rmSync(dirB, { recursive: true, force: true });
        }
    });

    it("exposes sorted env-overridden keys, redacted global config snapshot, and guarded getWorkspaceCwd", async () => {
        const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-getters-"));
        try {
            const sm = new PresenceStateMachine(DEFAULT_CONFIG, {
                env: {
                    AGY_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/111/env-secret",
                    AGY_DISCORD_PRIVACY_PROFILE: "stealth",
                    AGY_DISCORD_IDLE_TIMEOUT: "45"
                },
                globalConfig: {
                    webhookUrl: "https://discord.com/api/webhooks/222/global-secret",
                    showRepoButton: false,
                    logEnabled: false
                }
            });

            // Sorted keys only; never values
            assert.deepEqual(sm.getEnvOverriddenKeys(), [
                "idleTimeoutSeconds",
                "privacyMode",
                "privacyProfile",
                "webhookUrl"
            ]);

            // Global config snapshot omits webhookUrl and is a shallow copy
            const snap1 = sm.getGlobalConfigSnapshot();
            assert.deepEqual(snap1, { showRepoButton: false, logEnabled: false });
            assert.equal("webhookUrl" in snap1, false);
            snap1.showRepoButton = true;
            assert.equal(sm.getGlobalConfigSnapshot().showRepoButton, false);

            // updateGlobalConfig refreshes snapshot and still omits webhookUrl
            sm.updateGlobalConfig({
                webhookUrl: "https://discord.com/api/webhooks/333/new-secret",
                privacyProfile: "showcase",
                idleTimeoutSeconds: 200
            });
            const snap2 = sm.getGlobalConfigSnapshot();
            assert.deepEqual(snap2, {
                privacyProfile: "showcase",
                privacyMode: false,
                idleTimeoutSeconds: 200
            });
            assert.equal("webhookUrl" in snap2, false);

            // getWorkspaceCwd returns cwd only for tracked non-default opaque public IDs
            const wsPublicId = toPublicWorkspaceId(normalizeWorkspaceKey(wsDir));
            assert.equal(sm.getWorkspaceCwd(DEFAULT_WORKSPACE_KEY), undefined);
            assert.equal(sm.getWorkspaceCwd(normalizeWorkspaceKey(wsDir)), undefined);
            assert.equal(sm.getWorkspaceCwd(wsPublicId), undefined);

            await sm.handleHook({ event: "PreInvocation", conversationId: "c-default" });
            assert.equal(sm.getWorkspaceCwd(DEFAULT_WORKSPACE_KEY), undefined);

            await sm.handleHook({ event: "PreInvocation", conversationId: "c-ws", cwd: wsDir });
            assert.equal(sm.getWorkspaceCwd(normalizeWorkspaceKey(wsDir)), undefined);
            assert.equal(sm.getWorkspaceCwd(wsPublicId), path.resolve(wsDir));
        } finally {
            fs.rmSync(wsDir, { recursive: true, force: true });
        }
    });
});
