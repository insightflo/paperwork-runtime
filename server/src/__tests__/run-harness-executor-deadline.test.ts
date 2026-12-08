import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import {
  abortAllHarnessFanouts,
  executeRunHarnessFanout,
  FANOUT_GROUP_WALL_CLOCK_BUDGET_MS,
} from "../services/run-harness-executor.js";

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "run-harness-deadline-"));
});

afterEach(async () => {
  abortAllHarnessFanouts("test_cleanup");
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

function createMockDb() {
  return {
    insert: vi.fn(() => ({ values: vi.fn(async () => []) })),
  } as any;
}

function makeRunAndAgent(runId = "11111111-1111-4111-8111-111111111111") {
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
    adapterConfig: { provider: "anthropic", model: "claude-sonnet-4-6", env: {} },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 4 } },
  };
  return { run, agent };
}

function slices() {
  return [
    { id: "s1", title: "A", prompt: "do A", writeTargets: ["a.ts"], timeoutSec: 240 },
    { id: "s2", title: "B", prompt: "do B", writeTargets: ["b.ts"], timeoutSec: 240 },
    { id: "s3", title: "C", prompt: "do C", writeTargets: ["c.ts"], timeoutSec: 240 },
  ];
}

function sliceIdOf(ctx: any): string {
  return String(ctx.config.promptTemplate).match(/id=(s\d+)/)?.[1] ?? "unknown";
}

function success() {
  return { exitCode: 0, signal: null, timedOut: false, summary: "ok" };
}

async function withTwoSliceHeadroom<T>(tracker: ReturnType<typeof createProviderPacingTracker>, agentId: string, fn: () => Promise<T>): Promise<T> {
  const key = { adapterType: "pi_local", provider: "anthropic", model: "claude-sonnet-4-6" };
  const priorCap = process.env.PAPERWORK_PROVIDER_MAX_INFLIGHT;
  process.env.PAPERWORK_PROVIDER_MAX_INFLIGHT = "4";
  for (const id of ["fleet-a", "fleet-b", "fleet-c"]) tracker.acquire(id, key, agentId);
  try {
    return await fn();
  } finally {
    for (const id of ["fleet-a", "fleet-b", "fleet-c"]) tracker.release(id);
    if (priorCap === undefined) delete process.env.PAPERWORK_PROVIDER_MAX_INFLIGHT;
    else process.env.PAPERWORK_PROVIDER_MAX_INFLIGHT = priorCap;
  }
}

describe("run-harness-executor group deadline", () => {
  it("clamps a wave-2 slice to the remaining group wall-clock budget", async () => {
    const db = createMockDb();
    const { run, agent } = makeRunAndAgent();
    const tracker = createProviderPacingTracker();
    let fakeNow = 0;
    const timeouts = new Map<string, unknown>();
    const started = new Set<string>();
    let releaseWave!: () => void;
    const waveStarted = new Promise<void>((resolve) => { releaseWave = resolve; });

    const execute = async (ctx: any) => {
      const id = sliceIdOf(ctx);
      timeouts.set(id, ctx.config.timeoutSec);
      if (id === "s1" || id === "s2") {
        started.add(id);
        if (started.size === 2) releaseWave();
        await waveStarted;
        if (id === "s1") fakeNow += 210_000;
      }
      return success();
    };

    await withTwoSliceHeadroom(tracker, agent.id, () => executeRunHarnessFanout(db, {
      run, agent, request: { groupId: "g-clamp", slices: slices() },
    }, {
      pacingTracker: tracker,
      groupWallClockBudgetMs: 300_000,
      now: () => fakeNow,
      findAdapter: () => ({ type: "pi_local", execute, testEnvironment: vi.fn() }),
    }));

    expect(timeouts.get("s1")).toBe(240);
    expect(timeouts.get("s2")).toBe(240);
    expect(timeouts.get("s3")).toBe(90);
  });

  it("skips execution when the group budget is exhausted and returns continue_inline_sharp", async () => {
    const db = createMockDb();
    const { run, agent } = makeRunAndAgent("11111111-1111-4111-8111-222222222222");
    const tracker = createProviderPacingTracker();
    let fakeNow = 0;
    let advanced = false;
    const executed: string[] = [];
    const started = new Set<string>();
    let releaseWave!: () => void;
    const waveStarted = new Promise<void>((resolve) => { releaseWave = resolve; });

    const execute = async (ctx: any) => {
      const id = sliceIdOf(ctx);
      executed.push(id);
      started.add(id);
      if (started.size === 2) releaseWave();
      await waveStarted;
      if (!advanced) {
        fakeNow += 286_000;
        advanced = true;
      }
      if (id === "s2") return { exitCode: 1, signal: null, timedOut: false, errorMessage: "boom" };
      return success();
    };

    const res = await withTwoSliceHeadroom(tracker, agent.id, () => executeRunHarnessFanout(db, {
      run, agent, request: { groupId: "g-exhausted", slices: slices() },
    }, {
      pacingTracker: tracker,
      groupWallClockBudgetMs: 300_000,
      now: () => fakeNow,
      findAdapter: () => ({ type: "pi_local", execute, testEnvironment: vi.fn() }),
    }));

    const skipped = res.slices.find((s) => s.id === "s3")!;
    expect([...executed].sort()).toEqual(["s1", "s2"]);
    expect(skipped.status).toBe("failed");
    expect(skipped.errorCode).toBe("timeout");
    expect(skipped.durationMs).toBe(0);
    expect(skipped.summary).toBe("Skipped slice: fanout group wall-clock budget exhausted.");
    expect((await fs.readFile(skipped.outputPath, "utf8")).trim()).toBe(skipped.summary);
    expect(res.fallbackAction).toBe("continue_inline_sharp");
  });

  it("touches the parent at start, during execution, and on completion, then clears the interval", async () => {
    const db = createMockDb();
    const { run, agent } = makeRunAndAgent("11111111-1111-4111-8111-333333333333");
    const events: string[] = [];
    const touchParentRun = vi.fn(async (id: string) => { events.push(`touch:${id}`); });
    const execute = async (ctx: any) => {
      const id = sliceIdOf(ctx);
      events.push(`start:${id}`);
      const callsAtStart = touchParentRun.mock.calls.length;
      await vi.waitFor(() => expect(touchParentRun.mock.calls.length).toBeGreaterThan(callsAtStart));
      events.push(`end:${id}`);
      return success();
    };

    const res = await executeRunHarnessFanout(db, {
      run, agent,
      request: { groupId: "g-keepalive", slices: slices().slice(0, 2) },
    }, {
      pacingTracker: createProviderPacingTracker(),
      touchParentRun,
      keepaliveIntervalMs: 25,
      findAdapter: () => ({ type: "pi_local", execute, testEnvironment: vi.fn() }),
    });

    expect(res.slices.every((s) => s.status === "succeeded")).toBe(true);
    expect(events[0]).toBe(`touch:${run.id}`);
    expect(events.filter((e) => e === `touch:${run.id}`).length).toBeGreaterThanOrEqual(3);
    const lastEnd = events.lastIndexOf("end:s2");
    expect(events.slice(lastEnd + 1)).toContain(`touch:${run.id}`);
    const settledCalls = touchParentRun.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(touchParentRun.mock.calls.length).toBe(settledCalls);
  });

  it("isolates parent keepalive failures so fanout still succeeds", async () => {
    const db = createMockDb();
    const { run, agent } = makeRunAndAgent("11111111-1111-4111-8111-444444444444");
    const touchParentRun = vi.fn(async (_id: string) => { throw new Error("db unavailable"); });
    const execute = vi.fn(async () => success());

    const res = await executeRunHarnessFanout(db, {
      run, agent,
      request: { groupId: "g-touch-error", slices: slices().slice(0, 2) },
    }, {
      pacingTracker: createProviderPacingTracker(),
      touchParentRun,
      keepaliveIntervalMs: 10,
      findAdapter: () => ({ type: "pi_local", execute, testEnvironment: vi.fn() }),
    });

    expect(res.slices.map((s) => s.status)).toEqual(["succeeded", "succeeded"]);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("keeps the group budget below the outer fanout HTTP timeout", () => {
    expect(FANOUT_GROUP_WALL_CLOCK_BUDGET_MS).toBe(480_000);
    expect(FANOUT_GROUP_WALL_CLOCK_BUDGET_MS).toBeLessThan(500_000);
  });
});
