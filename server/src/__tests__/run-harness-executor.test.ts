import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import {
  abortAllHarnessFanouts,
  abortRunHarnessFanouts,
  executeRunHarnessFanout,
  isActiveHarnessSliceRun,
} from "../services/run-harness-executor.js";

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "run-harness-exec-"));
});

afterEach(async () => {
  abortAllHarnessFanouts("test_cleanup");
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

function createMockDb() {
  const inserted: unknown[] = [];
  return {
    db: {
      insert: vi.fn(() => ({ values: vi.fn(async (v: unknown) => { inserted.push(v); return []; }) })),
    } as any,
    inserted,
  };
}

function makeRunAndAgent(overrides?: { runId?: string; maxConcurrentRuns?: number }) {
  const runId = overrides?.runId ?? "11111111-1111-4111-8111-111111111111";
  const scratchDir = path.join(tmpRoot, "scratch", runId);
  const run = {
    id: runId,
    companyId: "22222222-2222-4222-8222-222222222222",
    agentId: "33333333-3333-4333-8333-333333333333",
    issueId: "44444444-4444-4444-8444-444444444444",
    contextSnapshot: {
      projectId: "55555555-5555-4555-8555-555555555555",
      paperclipWorkspace: { cwd: path.join(tmpRoot, "repo"), runScratchDir: scratchDir },
    },
  };
  const agent = {
    id: run.agentId,
    companyId: run.companyId,
    name: "Worker",
    adapterType: "pi_local",
    adapterConfig: {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      env: { PAPERCLIP_API_KEY: "secret-1", PAPERWORK_API_KEY: "secret-2", SAFE_VAR: "ok" },
    },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: overrides?.maxConcurrentRuns ?? 4 } },
  };
  return { run, agent, scratchDir };
}

describe("run-harness-executor", () => {
  it("rejects overlapping writeTargets fail-closed before spawning any adapter", async () => {
    const { db } = createMockDb();
    const { run, agent } = makeRunAndAgent();
    const executeSpy = vi.fn();
    await expect(executeRunHarnessFanout(db, {
      run, agent,
      request: { slices: [{ id: "s1", title: "A", prompt: "do A", writeTargets: ["src/routes"] }, { id: "s2", title: "B", prompt: "do B", writeTargets: ["src/routes/users.ts"] }] },
    }, { findAdapter: () => ({ type: "pi_local", execute: executeSpy, testEnvironment: vi.fn() }) })).rejects.toMatchObject({ status: 400, details: { code: "overlapping_write_targets" } });
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("degrades to sharp without spawning when pacing cooldown or max groups cap triggers", async () => {
    const { db } = createMockDb();
    const { run, agent } = makeRunAndAgent();
    const tracker = createProviderPacingTracker();
    tracker.recordAdapterFailure({ adapterType: "pi_local", provider: "anthropic", model: "claude-sonnet-4-6" }, { errorCode: "provider_overloaded", errorMessage: "429", errorMeta: { retryAfterSec: 30 } });
    const executeSpy = vi.fn();
    const cooled = await executeRunHarnessFanout(db, {
      run, agent,
      request: { groupId: "g-cool", slices: [{ id: "s1", title: "A", prompt: "do A", writeTargets: ["a.ts"] }, { id: "s2", title: "B", prompt: "do B", writeTargets: ["b.ts"] }] },
    }, { pacingTracker: tracker, findAdapter: () => ({ type: "pi_local", execute: executeSpy, testEnvironment: vi.fn() }) });
    expect(cooled).toEqual({ groupId: "g-cool", route: "degrade_to_sharp", degradedReason: "provider_cooldown_active", slices: [] });
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("isolates depth-1 slices, strips API keys, caps inline summary, releases pacing first, and records cost", async () => {
    const { db } = createMockDb();
    const { run, agent, scratchDir } = makeRunAndAgent({ maxConcurrentRuns: 4 });
    const tracker = createProviderPacingTracker();
    const createEventIfAbsent = vi.fn(async () => ({ id: "cost-1" }));
    const seenContexts: Array<{ runId: string; authToken: unknown; config: Record<string, unknown>; context: Record<string, unknown> }> = [];
    const hugeText = "X".repeat(4000);

    const res = await executeRunHarnessFanout(db, {
      run, agent,
      request: {
        groupId: "grp-iso",
        slices: [
          { id: "s1", title: "Slice 1", prompt: "p1", writeTargets: ["a.ts"], maxTurns: 99, timeoutSec: 999 },
          { id: "s2", title: "Slice 2", prompt: "p2", writeTargets: ["b.ts"], maxTurns: 0, timeoutSec: 5 },
          { id: "s3", title: "Slice 3", prompt: "p3", writeTargets: ["c.ts"] },
        ],
      },
    }, {
      pacingTracker: tracker, costs: { createEventIfAbsent } as any,
      findAdapter: () => ({
        type: "pi_local", testEnvironment: vi.fn(),
        execute: async (ctx) => {
          expect(isActiveHarnessSliceRun(ctx.runId)).toBe(true);
          seenContexts.push({ runId: ctx.runId, authToken: ctx.authToken, config: ctx.config, context: ctx.context });
          return { exitCode: 0, signal: null, timedOut: false, summary: hugeText, provider: "anthropic", model: "claude-sonnet-4-6", usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 10 }, costUsd: 0.12 };
        },
      }),
    });

    expect(res.groupId).toBe("grp-iso");
    expect(res.slices).toHaveLength(3);
    expect(tracker.inFlightCount()).toBe(0);
    for (const s of res.slices) {
      expect(s.status).toBe("succeeded");
      expect(Buffer.byteLength(s.summary, "utf8")).toBeLessThanOrEqual(2048);
      expect(s.outputPath).toBe(path.join(scratchDir, "slices", "grp-iso", s.id, "result.md"));
      expect((await fs.readFile(s.outputPath, "utf8")).trim()).toBe(hugeText);
      expect(isActiveHarnessSliceRun(s.id)).toBe(false);
    }

    const s1Ctx = seenContexts.find((c) => String(c.config.promptTemplate).includes("id=s1"))!;
    const s2Ctx = seenContexts.find((c) => String(c.config.promptTemplate).includes("id=s2"))!;
    const s3Ctx = seenContexts.find((c) => String(c.config.promptTemplate).includes("id=s3"))!;
    expect(s1Ctx.authToken).toBeUndefined();
    expect((s1Ctx.config.env as Record<string, unknown>).PAPERCLIP_API_KEY).toBeUndefined();
    expect((s1Ctx.config.env as Record<string, unknown>).PAPERWORK_API_KEY).toBeUndefined();
    expect((s1Ctx.config.env as Record<string, unknown>).SAFE_VAR).toBe("ok");
    expect(s1Ctx.config.ephemeralSession).toBe(true);
    expect(s1Ctx.config.maxTurns).toBe(40);
    expect(s1Ctx.config.timeoutSec).toBe(480);
    expect(s2Ctx.config.maxTurns).toBe(1);
    expect(s2Ctx.config.timeoutSec).toBe(15);
    expect(s3Ctx.config.maxTurns).toBe(24);
    expect(s3Ctx.config.timeoutSec).toBe(240);
    expect(s1Ctx.context.paperworkRunHarnessDepth).toBe(1);
    expect(s1Ctx.context.paperworkRunHarnessEnabled).toBe(false);
    expect(createEventIfAbsent).toHaveBeenCalledTimes(3);
    expect(createEventIfAbsent).toHaveBeenCalledWith(run.companyId, expect.objectContaining({
      heartbeatRunId: run.id, billingCode: "run_harness_slice", automaticDedupeKey: `run-harness-slice:${run.id}:grp-iso:s1`,
    }));
  });

  it("enforces single active fanout lock and aborts in-flight slices + PIDs on parent cancel", async () => {
    const { db } = createMockDb();
    const { run, agent } = makeRunAndAgent({ runId: "11111111-1111-4111-8111-999999999999" });
    const tracker = createProviderPacingTracker();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    let signalRef: AbortSignal | undefined;
    let releaseSlice!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSlice = resolve; });

    const fanoutPromise = executeRunHarnessFanout(
      db,
      { run, agent, request: { slices: [{ id: "s1", title: "A", prompt: "do A", writeTargets: ["a.ts"] }, { id: "s2", title: "B", prompt: "do B", writeTargets: ["b.ts"] }] } },
      {
        pacingTracker: tracker,
        findAdapter: () => ({
          type: "pi_local", testEnvironment: vi.fn(),
          execute: async (ctx) => {
            signalRef = (ctx as any).signal;
            await ctx.onSpawn?.({ pid: 424242, startedAt: new Date().toISOString() });
            await gate;
            return { exitCode: 1, signal: "SIGTERM", timedOut: false, errorCode: "aborted", errorMessage: "aborted" };
          },
        }),
      },
    );

    await vi.waitFor(() => expect(signalRef).toBeDefined());
    await expect(
      executeRunHarnessFanout(db, {
        run, agent,
        request: { slices: [{ id: "s3", title: "C", prompt: "do C", writeTargets: ["c.ts"] }, { id: "s4", title: "D", prompt: "do D", writeTargets: ["d.ts"] }] },
      }),
    ).rejects.toMatchObject({ status: 409, details: { code: "fanout_already_active" } });

    expect(abortRunHarnessFanouts(run.id, "parent_run_cancelled")).toBe(true);
    expect(signalRef!.aborted).toBe(true);
    expect(killSpy).toHaveBeenCalledWith(424242, "SIGTERM");

    releaseSlice();
    const settled = await fanoutPromise;
    expect(settled.slices.every((s) => s.status === "aborted")).toBe(true);
    expect(tracker.inFlightCount()).toBe(0);
    killSpy.mockRestore();
  });

  it("executes 2 slices for default maxConcurrentRuns=1 with acquired parent run, applies fallbackModel, and drops exited PIDs before sibling abort", async () => {
    const { db } = createMockDb();
    const { run, agent } = makeRunAndAgent({ runId: "11111111-1111-4111-8111-888888888888", maxConcurrentRuns: 1 });
    run.contextSnapshot = { ...run.contextSnapshot, fallbackModel: "claude-haiku-4-5" } as typeof run.contextSnapshot & { fallbackModel: string };
    const tracker = createProviderPacingTracker();
    tracker.acquire(run.id, { adapterType: "pi_local", provider: "anthropic", model: "claude-haiku-4-5" }, agent.id);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const seenModels: unknown[] = [];
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let s1Returned = false;
    let secondSpawned = false;

    const fanoutPromise = executeRunHarnessFanout(
      db,
      { run, agent, request: { slices: [{ id: "s1", title: "A", prompt: "do A", writeTargets: ["a.ts"] }, { id: "s2", title: "B", prompt: "do B", writeTargets: ["b.ts"] }] } },
      {
        pacingTracker: tracker,
        findAdapter: () => ({
          type: "pi_local", testEnvironment: vi.fn(),
          execute: async (ctx) => {
            seenModels.push(ctx.config.model);
            if (String(ctx.config.promptTemplate).includes("id=s1")) {
              await ctx.onSpawn?.({ pid: 111111, startedAt: new Date().toISOString() });
              s1Returned = true;
              return { exitCode: 0, signal: null, timedOut: false, summary: "done s1" };
            }
            await ctx.onSpawn?.({ pid: 222222, startedAt: new Date().toISOString() });
            secondSpawned = true;
            await secondGate;
            return { exitCode: 1, signal: "SIGTERM", timedOut: false, errorCode: "aborted", errorMessage: "aborted" };
          },
        }),
      },
    );

    await vi.waitFor(() => expect(s1Returned && secondSpawned && tracker.inFlightCount() === 2).toBe(true));
    expect(abortRunHarnessFanouts(run.id, "parent_run_cancelled")).toBe(true);
    expect(killSpy).toHaveBeenCalledWith(222222, "SIGTERM");
    expect(killSpy).not.toHaveBeenCalledWith(111111, expect.anything());

    releaseSecond();
    const res = await fanoutPromise;
    expect(res.route).toBe("split");
    expect(seenModels).toEqual(["claude-haiku-4-5", "claude-haiku-4-5"]);
    expect(res.slices.map((s) => s.status)).toEqual(["succeeded", "aborted"]);
    tracker.release(run.id);
    killSpy.mockRestore();
  });

  it("sets fallbackAction=continue_inline_sharp on >=50% slice failure and omits it on majority success", async () => {
    const { db } = createMockDb();
    const { run, agent } = makeRunAndAgent({ runId: "11111111-1111-4111-8111-777777777777" });
    const fourSlices = [
      { id: "s1", title: "A", prompt: "do A", writeTargets: ["a.ts"] },
      { id: "s2", title: "B", prompt: "do B", writeTargets: ["b.ts"] },
      { id: "s3", title: "C", prompt: "do C", writeTargets: ["c.ts"] },
      { id: "s4", title: "D", prompt: "do D", writeTargets: ["d.ts"] },
    ];
    const mkAdapter = (failIds: Set<string>) => ({
      type: "pi_local", testEnvironment: vi.fn(),
      execute: async (ctx: any) => {
        const match = String(ctx.config.promptTemplate).match(/id=(s\d+)/)?.[1] ?? "";
        if (failIds.has(match)) return { exitCode: null, signal: "SIGTERM", timedOut: true, errorMessage: "Timed out after 240s" };
        return { exitCode: 0, signal: null, timedOut: false, summary: "ok" };
      },
    });
    const halfFail = await executeRunHarnessFanout(db, { run, agent, request: { groupId: "g-half", slices: fourSlices } }, { pacingTracker: createProviderPacingTracker(), findAdapter: () => mkAdapter(new Set(["s1", "s2"])) });
    expect(halfFail.fallbackAction).toBe("continue_inline_sharp");
    expect(halfFail.fallbackGuidance).toContain("do NOT retry harness_fanout");

    const majorityOk = await executeRunHarnessFanout(db, { run, agent, request: { groupId: "g-ok", slices: fourSlices } }, { pacingTracker: createProviderPacingTracker(), findAdapter: () => mkAdapter(new Set(["s1"])) });
    expect(majorityOk.fallbackAction).toBeUndefined();
    expect(majorityOk.fallbackGuidance).toBeUndefined();
  });
});
