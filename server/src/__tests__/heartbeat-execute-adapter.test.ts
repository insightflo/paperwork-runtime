import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getAdapterSessionManagement,
  makeTurnBudgetContinuationCheckpoint,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY,
  type AdapterExecutionResult,
  type ServerAdapterModule,
  type ThinAdapterExecutionContext,
} from "@paperclipai/adapter-utils";
import { hashLoadedInstructions, loadInstructionsWithInlinedReferences } from "@paperclipai/adapter-utils/instructions";
import { heartbeatRuns } from "@paperclipai/db";
import { abortHeartbeatAdapterExecution, executeHeartbeatAdapter } from "../services/heartbeat-execute-adapter.js";
import { buildProviderBackoffContract, resolveOverloadFailureHandling } from "../services/heartbeat-overload-backoff.js";
import {
  clearOperatorInterruptStdinWritersForTests,
  deliverOperatorInterruptForIssueComment,
  operatorInterruptFilePath,
} from "../services/operator-interrupt.js";

const tempDirs: string[] = [];
async function makeTempDir(prefix = "p060-w2-wire-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAdapter(executeImpl: ServerAdapterModule["execute"], overrides: Partial<ServerAdapterModule> = {}): ServerAdapterModule {
  return {
    type: "pi_local",
    execute: executeImpl,
    testEnvironment: async () => ({ adapterType: "pi_local", status: "pass", checks: [], testedAt: new Date().toISOString() }),
    ...overrides,
  };
}

function baseInput(adapter: ServerAdapterModule, overrides: Partial<Parameters<typeof executeHeartbeatAdapter>[0]> = {}) {
  return {
    adapter,
    adapterType: adapter.type,
    runId: "run-w2-1",
    agent: { id: "agent-1", companyId: "co-1", name: "Worker", adapterType: adapter.type, adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "issue-1" },
    config: {},
    context: {},
    onLog: async () => {},
    ...overrides,
  };
}

afterEach(async () => {
  clearOperatorInterruptStdinWritersForTests();
  delete process.env.PAPERCLIP_HOME;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("heartbeat-execute-adapter wiring", () => {
  it("populates preparedExecution, signal, onStdinReady, and cleans up claude ephemeral skillsDir", async () => {
    const root = await makeTempDir();
    const skillDir = path.join(root, "skills", "alpha");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "# Alpha\n", "utf8");

    let capturedCtx: ThinAdapterExecutionContext | null = null;
    let capturedSkillsDir: string | null = null;
    const adapter = makeAdapter(
      async (ctx) => {
        capturedCtx = ctx as ThinAdapterExecutionContext;
        capturedSkillsDir = capturedCtx.preparedExecution?.skillsDir ?? null;
        expect(capturedSkillsDir).toBeTruthy();
        expect(await fs.lstat(path.join(capturedSkillsDir!, ".claude", "skills", "alpha"))).toBeDefined();
        expect(abortHeartbeatAdapterExecution("run-w2-1", "test-abort")).toBe(true);
        expect(capturedCtx.signal?.aborted).toBe(true);
        return { exitCode: 0, signal: null, timedOut: false };
      },
      { type: "claude_local" },
    );

    const res = await executeHeartbeatAdapter(
      baseInput(adapter, {
        config: { cwd: root, promptTemplate: "Work {{agent.id}}" },
        skillEntries: [{ key: "paperclip/alpha", runtimeName: "alpha", source: skillDir, required: true }],
      }),
    );
    expect(res.exitCode).toBe(0);
    expect(capturedCtx?.preparedExecution?.guardPolicy?.maxTurns).toBe(0);
    expect(capturedCtx?.onStdinReady).toBeTypeOf("function");
    await expect(fs.stat(capturedSkillsDir!)).rejects.toThrow();
  });

  it("enforces pi_local model preflight before invoking adapter.execute", async () => {
    const executeSpy = vi.fn(async (): Promise<AdapterExecutionResult> => ({ exitCode: 0, signal: null, timedOut: false }));
    const adapter = makeAdapter(executeSpy, { type: "pi_local" });
    await expect(
      executeHeartbeatAdapter(
        baseInput(adapter, {
          config: { model: "openai/missing" },
          listModels: async () => [{ id: "openai/gpt-4.1", label: "gpt-4.1" }],
        }),
      ),
    ).rejects.toThrow("unavailable");
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("retries unknown_session once with a fresh session, and stays compatible with legacy adapters", async () => {
    const root = await makeTempDir();
    const calls: Array<{ runtimeSession: string | null; preparedResume: string | null }> = [];
    const adapter = makeAdapter(
      async (ctx) => {
        const thin = ctx as ThinAdapterExecutionContext;
        calls.push({ runtimeSession: ctx.runtime.sessionId, preparedResume: thin.preparedExecution?.resumeSessionId ?? null });
        if (calls.length === 1) return { exitCode: 1, signal: null, timedOut: false, errorCode: "unknown_session" };
        return { exitCode: 0, signal: null, timedOut: false, sessionId: "fresh-1" };
      },
      { type: "process" },
    );

    const res = await executeHeartbeatAdapter(
      baseInput(adapter, {
        runtime: { sessionId: "stale-1", sessionParams: { sessionId: "stale-1", cwd: root }, sessionDisplayId: "stale-1", taskKey: null },
        config: { cwd: root },
      }),
    );
    expect(res.sessionId).toBe("fresh-1");
    expect(calls).toEqual([
      { runtimeSession: "stale-1", preparedResume: "stale-1" },
      { runtimeSession: null, preparedResume: null },
    ]);
  });

  it("fails closed on P0-31 continuation checkpoint and compact instruction injection on unknown_session", async () => {
    const root = await makeTempDir();
    const checkpoint = makeTurnBudgetContinuationCheckpoint({
      adapterType: "pi_local",
      sessionId: "ckpt-1",
      sessionParams: { sessionId: "ckpt-1", cwd: root },
      cwd: root,
    });
    const executeSpy = vi.fn(async (): Promise<AdapterExecutionResult> => ({
      exitCode: 1, signal: null, timedOut: false, errorCode: "unknown_session", sessionId: "ckpt-1", clearSession: true,
    }));
    const adapter = makeAdapter(executeSpy, { type: "process" });

    const ckptRes = await executeHeartbeatAdapter(
      baseInput(adapter, {
        runtime: { sessionId: "ckpt-1", sessionParams: { sessionId: "ckpt-1", cwd: root }, sessionDisplayId: "ckpt-1", taskKey: null },
        config: { cwd: root },
        context: { [TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]: checkpoint },
      }),
    );
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(ckptRes.errorCode).toBe(TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE);
    expect(ckptRes.clearSession).toBe(false);

    executeSpy.mockClear();
    const instrPath = path.join(root, "AGENTS.md");
    await fs.writeFile(instrPath, "Rules.\n", "utf8");
    const contentHash = hashLoadedInstructions(await loadInstructionsWithInlinedReferences(instrPath));
    const compactRes = await executeHeartbeatAdapter(
      baseInput(adapter, {
        runtime: { sessionId: "s-2", sessionParams: { sessionId: "s-2", cwd: root }, sessionDisplayId: "s-2", taskKey: null },
        config: { cwd: root, instructionsFilePath: "AGENTS.md" },
        context: { paperclipInstructionInjection: { mode: "compact", contentHash, deliveryToken: "tok-1" } },
      }),
    );
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(compactRes.errorCode).toBe("unknown_session");
    expect(compactRes.clearSession).toBe(true);
  });

  it("pushes operator interrupts via onStdinReady, flushes queued files, and falls back when writer rejects", async () => {
    const home = await makeTempDir("p060-int-");
    process.env.PAPERCLIP_HOME = home;
    const agentHome = path.join(home, "instances", "default", "workspaces", "agent-1");
    await fs.mkdir(path.join(agentHome, "interrupts"), { recursive: true });
    await fs.writeFile(
      operatorInterruptFilePath(agentHome, "issue-9"),
      JSON.stringify({ commentId: "c-queued", body: "queued msg", createdAt: "2026-12-03T00:00:00.000Z", issueId: "issue-9" }),
      "utf8",
    );

    const db = {
      select: () => ({
        from: (table: unknown) => ({
          where: async () => (table === heartbeatRuns ? [{ id: "run-w2-1", agentId: "agent-1" }] : []),
        }),
      }),
    } as never;

    const chunks: string[] = [];
    let allowWrite = true;
    const adapter = makeAdapter(
      async (ctx) => {
        (ctx as ThinAdapterExecutionContext).onStdinReady?.((chunk) => {
          if (!allowWrite) return false;
          chunks.push(chunk);
          return true;
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        await deliverOperatorInterruptForIssueComment({
          db, companyId: "co-1", issueId: "issue-9", commentId: "c-live", body: "live msg", createdAt: "2026-12-03T00:01:00.000Z",
        });
        allowWrite = false;
        await deliverOperatorInterruptForIssueComment({
          db, companyId: "co-1", issueId: "issue-9", commentId: "c-fallback", body: "fallback msg", createdAt: "2026-12-03T00:02:00.000Z",
        });
        return { exitCode: 0, signal: null, timedOut: false };
      },
      { type: "process" },
    );

    await executeHeartbeatAdapter(
      baseInput(adapter, { context: { issueId: "issue-9", paperclipWorkspace: { agentHome } } }),
    );
    expect(chunks.some((c) => c.includes("queued msg"))).toBe(true);
    expect(chunks.some((c) => c.includes("live msg"))).toBe(true);
    const fallbackRaw = JSON.parse(await fs.readFile(operatorInterruptFilePath(agentHome, "issue-9"), "utf8")) as { commentId: string };
    expect(fallbackRaw.commentId).toBe("c-fallback");
  });

  it("classifies typed provider_rate_limited/provider_overloaded with retryAfterMs and registers devin_local", () => {
    const rateLimited = resolveOverloadFailureHandling({
      errorText: "vendor error", errorCode: "provider_rate_limited", errorMeta: { retryAfterMs: 180_000 },
    });
    expect(rateLimited).toMatchObject({ isOverload: true, retryQueued: true, errorClass: "rate_limit", cooldownSec: 180 });

    const contract = buildProviderBackoffContract({
      parentRunId: "11111111-1111-4111-8111-111111111111",
      attempt: rateLimited.attempt,
      errorClass: rateLimited.errorClass!,
      now: new Date("2026-12-03T00:00:00.000Z"),
      cooldownSec: rateLimited.cooldownSec,
    });
    expect(contract.notBefore).toBe("2026-12-03T00:03:00.000Z");

    expect(resolveOverloadFailureHandling({ errorText: null, errorCode: "provider_overloaded" })).toMatchObject({
      isOverload: true, errorClass: "overloaded", cooldownSec: 120,
    });
    expect(
      resolveOverloadFailureHandling({
        errorText: "429 overloaded", errorCode: "per_call_time_fuse_exceeded", retryAfterMs: 180_000,
      }).isOverload,
    ).toBe(false);
    expect(getAdapterSessionManagement("devin_local")).toMatchObject({ supportsSessionResume: true });
  });
});
