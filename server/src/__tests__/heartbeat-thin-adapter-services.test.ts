import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  makeTurnBudgetContinuationCheckpoint,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY,
  type AdapterExecutionResult,
} from "@paperwork/adapter-utils";
import { hashLoadedInstructions, loadInstructionsWithInlinedReferences } from "@paperwork/adapter-utils/instructions";
import { resolvePreparedAdapterGuardPolicy } from "../services/heartbeat-execution-guards.js";
import { prepareHeartbeatAdapterExecution } from "../services/heartbeat-execution-prepare.js";
import {
  createEphemeralSkillsDir,
  materializeIsolatedSkillsDir,
  resetSkillMaterializerCacheForTests,
} from "../services/heartbeat-skill-materializer.js";
import { preflightAdapterModelAvailability } from "../services/heartbeat-adapter-preflight.js";
import {
  evaluateUnknownSessionRetryPolicy,
  executeWithUnknownSessionFreshRetry,
  hasTurnBudgetContinuationCheckpoint,
} from "../services/heartbeat-adapter-session-retry.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "p060-test-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetSkillMaterializerCacheForTests();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("heartbeat-execution-guards", () => {
  it("resolves pi_local defaults and per-call fuse tool profiles", () => {
    const policy = resolvePreparedAdapterGuardPolicy({
      adapterType: "pi_local",
      config: {
        perCallTimeFuse: {
          defaultBudgetMs: 120_000,
          profile: "research",
          profiles: { research: 180_000, fast: 15_000 },
          toolProfiles: { Bash: "fast" },
          shutdownHardBoundMs: 3_500,
          ownershipPollMs: 500,
        },
      },
    });
    expect(policy.maxTurns).toBe(60);
    expect(policy.wrapUpTurn).toBe(48);
    expect(policy.repeatLimit).toBe(4);
    expect(policy.perCallTimeFuse).toEqual({
      defaultBudgetMs: 120_000,
      profileBudgetMs: 180_000,
      toolBudgetsMs: { harness_fanout: 540_000, bash: 15_000 },
      shutdownHardBoundMs: 3_500,
      ownershipPollMs: 500,
    });
  });

  it("defaults harness_fanout above its HTTP timeout and honors explicit overrides", () => {
    const fallback = resolvePreparedAdapterGuardPolicy({ adapterType: "pi_local", config: {} });
    expect(fallback.perCallTimeFuse.toolBudgetsMs.harness_fanout).toBe(540_000);
    expect(fallback.perCallTimeFuse.toolBudgetsMs.harness_fanout).toBeGreaterThan(500_000);

    const override = resolvePreparedAdapterGuardPolicy({
      adapterType: "pi_local",
      config: {
        perCallTimeFuse: {
          profiles: { custom: 420_000 },
          toolProfiles: { harness_fanout: "custom" },
        },
      },
    });
    expect(override.perCallTimeFuse.toolBudgetsMs.harness_fanout).toBe(420_000);
  });

  it("defaults non-pi adapter maxTurns to 0 unless explicitly configured", () => {
    expect(resolvePreparedAdapterGuardPolicy({ adapterType: "claude_local", config: {} }).maxTurns).toBe(0);
    expect(resolvePreparedAdapterGuardPolicy({ adapterType: "claude_local", config: { maxTurnsPerRun: 12 } }).wrapUpTurn).toBe(10);
  });
});

describe("heartbeat-execution-prepare", () => {
  it("prepares env, cwd resume check, planning disallowedTools, compact instructions, and vision brief", async () => {
    const wsDir = await makeTempDir("p060-ws-");
    const instructionsPath = path.join(wsDir, "AGENTS.md");
    await fs.writeFile(instructionsPath, "Follow rules strictly.\n", "utf8");
    const loaded = await loadInstructionsWithInlinedReferences(instructionsPath);
    const contentHash = hashLoadedInstructions(loaded);

    const context: Record<string, unknown> = {
      taskId: "issue-1",
      paperclipWorkspace: { cwd: wsDir, source: "project_workspace" },
      paperclipStepInputManifest: { inputs: { missionOwnerPlanningContext: { available: true } } },
      paperclipInstructionInjection: { mode: "compact", contentHash, deliveryToken: "tok-1" },
    };

    const prepared = await prepareHeartbeatAdapterExecution({
      adapterType: "claude_local",
      runId: "run-abc",
      agent: { id: "agent-1", companyId: "co-1", name: "Planner", adapterType: "claude_local", adapterConfig: {} },
      runtime: {
        sessionId: "sess-1",
        sessionParams: { sessionId: "sess-1", cwd: "/different/cwd" },
        sessionDisplayId: "sess-1",
        taskKey: "issue-1",
      },
      config: {
        instructionsFilePath: "AGENTS.md",
        bootstrapPromptTemplate: "BOOT {{agent.name}}",
        promptTemplate: "DO {{agent.id}}",
        env: { PAPERCLIP_API_KEY: "spoof", SECRET_KEY: "hidden" },
      },
      context,
      authToken: "real-token",
    });

    expect(prepared.cwd).toBe(wsDir);
    expect(prepared.resumeSessionId).toBeNull();
    expect(prepared.disallowedTools).toEqual(["WebSearch", "WebFetch", "Task"]);
    expect(prepared.prompt).toContain("BOOT Planner");
    expect(prepared.prompt).toContain("Paperwork vision delegation");
    expect(prepared.prompt).toContain("DO agent-1");
    expect(prepared.systemPrompt).toContain("Agent Instructions Reference");
    expect(prepared.env.PAPERCLIP_API_KEY).toBe("real-token");
    expect(prepared.redactedEnv.SECRET_KEY).toBe("***REDACTED***");
    expect((context.paperclipInstructionInjectionDelivery as { mode: string }).mode).toBe("compact");
  });
});

describe("heartbeat-skill-materializer", () => {
  it("injects desired skills, prunes broken paperclip symlinks, and cleans ephemeral dirs", async () => {
    const root = await makeTempDir("p060-skills-");
    const repoRoot = path.join(root, "repo");
    const skillsSrc = path.join(repoRoot, "skills", "alpha");
    await fs.mkdir(skillsSrc, { recursive: true });
    await fs.writeFile(path.join(repoRoot, "pnpm-workspace.yaml"), "packages:\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "package.json"), "{}\n", "utf8");
    await fs.mkdir(path.join(repoRoot, "server"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, "packages", "adapter-utils"), { recursive: true });
    await fs.writeFile(path.join(skillsSrc, "SKILL.md"), "# Alpha\n", "utf8");

    const skillsHome = path.join(root, "isolated");
    await fs.mkdir(skillsHome, { recursive: true });
    await fs.symlink(path.join(repoRoot, "skills", "removed-skill"), path.join(skillsHome, "removed-skill"));

    const res = await materializeIsolatedSkillsDir({
      skillsHome,
      skillEntries: [{ key: "paperclip/alpha", runtimeName: "alpha", source: skillsSrc }],
      desiredSkillNames: ["paperclip/alpha"],
      pruneBrokenOnly: true,
    });
    expect(res.injected).toEqual(["alpha"]);
    expect(res.removed).toEqual(["removed-skill"]);

    const eph = await createEphemeralSkillsDir({
      adapterSubdir: ".claude",
      skillEntries: [{ key: "paperclip/alpha", runtimeName: "alpha", source: skillsSrc }],
    });
    expect(await fs.lstat(path.join(eph.skillsDir, "alpha"))).toBeDefined();
    await eph.cleanup();
    await expect(fs.stat(eph.rootDir)).rejects.toThrow();
  });
});

describe("heartbeat-adapter-preflight", () => {
  it("enforces pi_local explicit model availability via registry listModels", async () => {
    const listModels = vi.fn(async () => [{ id: "anthropic/claude-sonnet-4", label: "Sonnet 4" }]);

    const missing = await preflightAdapterModelAvailability({ adapterType: "pi_local", config: {}, listModels });
    expect(missing.ok).toBe(false);
    expect(missing.reason).toBe("model_missing");

    const unavailable = await preflightAdapterModelAvailability({
      adapterType: "pi_local",
      config: { model: "openai/gpt-missing" },
      listModels,
    });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.reason).toBe("model_unavailable");

    const valid = await preflightAdapterModelAvailability({
      adapterType: "pi_local",
      config: { model: "anthropic/claude-sonnet-4" },
      listModels,
    });
    expect(valid.ok).toBe(true);

    const claudeDefault = await preflightAdapterModelAvailability({ adapterType: "claude_local", config: {}, listModels });
    expect(claudeDefault.ok).toBe(true);
  });
});

describe("heartbeat-adapter-session-retry", () => {
  it("fails closed on P0-31 turnBudgetContinuationCheckpoint without clearing or rotating", async () => {
    const checkpoint = makeTurnBudgetContinuationCheckpoint({
      adapterType: "pi_local",
      sessionId: "/tmp/pi-sess.jsonl",
      sessionParams: { sessionId: "/tmp/pi-sess.jsonl", cwd: "/repo" },
      cwd: "/repo",
    });
    const context: Record<string, unknown> = {
      [TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]: checkpoint,
    };
    expect(hasTurnBudgetContinuationCheckpoint(context)).toBe(true);

    const runAttempt = vi.fn(async (): Promise<AdapterExecutionResult> => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "unknown_session",
      errorMessage: "session not found",
      sessionId: "/tmp/pi-sess.jsonl",
      clearSession: true,
    }));

    const outcome = await executeWithUnknownSessionFreshRetry({
      context,
      initialResumedSessionId: "/tmp/pi-sess.jsonl",
      cwd: "/repo",
      runAttempt,
    });

    expect(runAttempt).toHaveBeenCalledTimes(1);
    expect(outcome.retriedFreshSession).toBe(false);
    expect(outcome.policyReason).toBe("turn_budget_continuation_checkpoint_invalid");
    expect(outcome.result.errorCode).toBe(TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE);
    expect(outcome.result.clearSession).toBe(false);
    expect(outcome.result.sessionId).toBe("/tmp/pi-sess.jsonl");
    expect(context[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]).toEqual(checkpoint);
  });

  it("fails closed when compact instruction injection requires the same session", () => {
    const decision = evaluateUnknownSessionRetryPolicy({
      context: { paperclipInstructionInjectionDelivery: { mode: "compact" } },
      result: { exitCode: 1, signal: null, timedOut: false, errorCode: "unknown_session" },
      resumedSessionId: "sess-1",
      cwd: "/repo",
    });
    expect(decision.action).toBe("fail_closed");
    if (decision.action === "fail_closed") {
      expect(decision.reason).toBe("instruction_injection_requires_same_session");
      expect(decision.result.clearSession).toBe(true);
    }
  });

  it("retries exactly once with a fresh session on standard unknown_session failure", async () => {
    const runAttempt = vi
      .fn<(_opts: { forceFreshSession: boolean }) => Promise<AdapterExecutionResult>>()
      .mockResolvedValueOnce({ exitCode: 1, signal: null, timedOut: false, errorCode: "unknown_session" })
      .mockResolvedValueOnce({ exitCode: 0, signal: null, timedOut: false, sessionId: "fresh-sess" });

    const outcome = await executeWithUnknownSessionFreshRetry({
      context: {},
      initialResumedSessionId: "old-sess",
      cwd: "/repo",
      runAttempt,
    });

    expect(runAttempt).toHaveBeenCalledTimes(2);
    expect(runAttempt.mock.calls[0]?.[0]).toEqual({ forceFreshSession: false });
    expect(runAttempt.mock.calls[1]?.[0]).toEqual({ forceFreshSession: true });
    expect(outcome.retriedFreshSession).toBe(true);
    expect(outcome.result.exitCode).toBe(0);
    expect(outcome.result.sessionId).toBe("fresh-sess");
  });
});
