import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHarnessRoutes } from "../routes/run-harness.js";
import * as executor from "../services/run-harness-executor.js";
import { runtimeExecutionLifecycle } from "../services/runtime-execution-lifecycle.js";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_ID = "22222222-2222-4222-8222-222222222222";
const COMPANY_ID = "33333333-3333-4333-8333-333333333333";

function createFakeDb(input: { run?: Record<string, unknown> | null; agent?: Record<string, unknown> | null; outcomes?: unknown[] }) {
  let callIndex = 0;
  const select = vi.fn(() => {
    const idx = callIndex++;
    const rows = idx === 0 ? (input.run ? [input.run] : []) : idx === 1 ? (input.agent ? [input.agent] : []) : (input.outcomes ?? []);
    const chain: Record<string, any> = {
      from: vi.fn(() => chain),
      where: vi.fn(() => chain),
      orderBy: vi.fn(() => chain),
      limit: vi.fn(() => chain),
      then: (onFulfilled: (v: unknown) => unknown, onRejected?: (r: unknown) => unknown) =>
        Promise.resolve(rows).then(onFulfilled, onRejected),
    };
    return chain;
  });
  const insert = vi.fn(() => ({ values: vi.fn(async () => []) }));
  return { select, insert } as any;
}

function makeApp(db: any, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", runHarnessRoutes(db));
  return app;
}

const runningRow = {
  id: RUN_ID,
  companyId: COMPANY_ID,
  agentId: AGENT_ID,
  status: "running",
  contextSnapshot: { paperworkRunHarnessDepth: 0 },
};

const agentRow = {
  id: AGENT_ID,
  companyId: COMPANY_ID,
  name: "Worker",
  adapterType: "pi_local",
  adapterConfig: { provider: "anthropic", model: "claude-sonnet-4-6" },
  runtimeConfig: { heartbeat: { maxConcurrentRuns: 4 } },
};

const agentActor: Express.Request["actor"] = {
  type: "agent",
  agentId: AGENT_ID,
  companyId: COMPANY_ID,
  runId: RUN_ID,
  source: "agent_jwt",
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("run-harness routes fail-closed auth & gating", () => {
  it("rejects unauthenticated, board, runId mismatch, non-zero depth header, and depth-1 run context", async () => {
    const db = createFakeDb({ run: runningRow, agent: agentRow });

    const r401 = await request(makeApp(db, { type: "none", source: "none" }))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/route`)
      .send({ taskSummary: "check" });
    expect(r401.status).toBe(401);

    const rBoard = await request(makeApp(db, { type: "board", userId: "u1", isInstanceAdmin: true, source: "session" }))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/fanout`)
      .send({ slices: [] });
    expect(rBoard.status).toBe(403);

    const rMismatch = await request(makeApp(db, { ...agentActor, runId: "other-run" }))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/route`)
      .send({ taskSummary: "check" });
    expect(rMismatch.status).toBe(403);
    expect(rMismatch.body.code).toBe("run_id_mismatch");

    const rDepthHeader = await request(makeApp(db, agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/fanout`)
      .set("x-paperwork-harness-depth", "1")
      .send({ slices: [] });
    expect(rDepthHeader.status).toBe(403);
    expect(rDepthHeader.body.code).toBe("harness_depth_exceeded");

    const depth1Db = createFakeDb({ run: { ...runningRow, contextSnapshot: { paperworkRunHarnessDepth: 1 } }, agent: agentRow });
    const rDepthSnap = await request(makeApp(depth1Db, agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/route`)
      .send({ taskSummary: "check" });
    expect(rDepthSnap.status).toBe(403);
    expect(rDepthSnap.body.code).toBe("harness_depth_exceeded");
  });

  it("rejects active slice run IDs, non-running runs (409), disabled harness (503), and shutting-down runtime (503)", async () => {
    vi.spyOn(executor, "isActiveHarnessSliceRun").mockReturnValueOnce(true);
    const rActiveSlice = await request(makeApp(createFakeDb({ run: runningRow, agent: agentRow }), agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/route`)
      .send({ taskSummary: "check" });
    expect(rActiveSlice.status).toBe(403);
    expect(rActiveSlice.body.code).toBe("harness_depth_exceeded");

    const finishedDb = createFakeDb({ run: { ...runningRow, status: "succeeded" }, agent: agentRow });
    const r409 = await request(makeApp(finishedDb, agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/route`)
      .send({ taskSummary: "check" });
    expect(r409.status).toBe(409);
    expect(r409.body.code).toBe("run_not_running");

    vi.stubEnv("PAPERWORK_RUN_HARNESS_ENABLED", "0");
    const rDisabled = await request(makeApp(createFakeDb({ run: runningRow, agent: agentRow }), agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/route`)
      .send({ taskSummary: "check" });
    expect(rDisabled.status).toBe(503);
    expect(rDisabled.body.code).toBe("harness_disabled");

    vi.stubEnv("PAPERWORK_RUN_HARNESS_ENABLED", "1");
    vi.spyOn(runtimeExecutionLifecycle, "shutdownState").mockReturnValueOnce({ signal: "SIGTERM", startedAt: new Date() });
    const rShutdown = await request(makeApp(createFakeDb({ run: runningRow, agent: agentRow }), agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/fanout`)
      .send({ slices: [] });
    expect(rShutdown.status).toBe(503);
    expect(rShutdown.body.code).toBe("runtime_shutting_down");
  });

  it("serves /harness/route and /harness/fanout and aborts fanout on client disconnect", async () => {
    const coldSharpRes = await request(makeApp(createFakeDb({ run: runningRow, agent: agentRow, outcomes: [] }), agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/route`)
      .send({ taskSummary: "Update two independent files", subtaskCount: 2, independentTargets: ["a.ts", "b.ts"] });
    expect(coldSharpRes.status).toBe(200);
    expect(coldSharpRes.body.route).toBe("sharp");
    expect(coldSharpRes.body.reason).toBe("cold_start_sharp_default");

    const largeSplitRes = await request(makeApp(createFakeDb({ run: runningRow, agent: agentRow, outcomes: [] }), agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/route`)
      .send({
        taskSummary: "Large multi-module refactor",
        subtaskCount: 2,
        independentTargets: ["a.ts", "b.ts"],
        estimatedMinutes: 10,
      });
    expect(largeSplitRes.status).toBe(200);
    expect(largeSplitRes.body.route).toBe("split");
    expect(largeSplitRes.body.reason).toBe("large_task_multi_target_split");

    let capturedSignal: AbortSignal | undefined;
    const fanoutSpy = vi.spyOn(executor, "executeRunHarnessFanout").mockImplementationOnce(async (_db, _input, deps) => {
      capturedSignal = deps?.signal;
      return { groupId: "g-1", route: "split", slices: [] };
    });

    const fanoutDb = createFakeDb({ run: runningRow, agent: agentRow });
    const fanoutRes = await request(makeApp(fanoutDb, agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/fanout`)
      .send({
        slices: [
          { id: "s1", title: "A", prompt: "do A", writeTargets: ["a.ts"], maxTurns: 40, timeoutSec: 480 },
          { id: "s2", title: "B", prompt: "do B", writeTargets: ["b.ts"] },
        ],
      });
    expect(fanoutRes.status).toBe(200);
    expect(fanoutRes.body.groupId).toBe("g-1");
    expect(fanoutSpy).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    const rejectedMaxTurns = await request(makeApp(createFakeDb({ run: runningRow, agent: agentRow }), agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/fanout`)
      .send({
        slices: [
          { id: "s1", title: "A", prompt: "do A", writeTargets: ["a.ts"], maxTurns: 41 },
          { id: "s2", title: "B", prompt: "do B", writeTargets: ["b.ts"] },
        ],
      });
    expect(rejectedMaxTurns.status).toBe(400);
    expect(rejectedMaxTurns.body.code).toBe("invalid_request");

    const rejectedTimeoutSec = await request(makeApp(createFakeDb({ run: runningRow, agent: agentRow }), agentActor))
      .post(`/api/heartbeat-runs/${RUN_ID}/harness/fanout`)
      .send({
        slices: [
          { id: "s1", title: "A", prompt: "do A", writeTargets: ["a.ts"], timeoutSec: 481 },
          { id: "s2", title: "B", prompt: "do B", writeTargets: ["b.ts"] },
        ],
      });
    expect(rejectedTimeoutSec.status).toBe(400);
    expect(rejectedTimeoutSec.body.code).toBe("invalid_request");
  });

  it("aborts in-flight fanout signal if response closes before writableEnded", async () => {
    let capturedSignal: AbortSignal | undefined;
    let releaseHandler!: () => void;
    const gate = new Promise<void>((resolve) => { releaseHandler = resolve; });
    vi.spyOn(executor, "executeRunHarnessFanout").mockImplementationOnce(async (_db, _input, deps) => {
      capturedSignal = deps?.signal;
      await gate;
      return { groupId: "g-abort", route: "split", slices: [] };
    });

    const app = makeApp(createFakeDb({ run: runningRow, agent: agentRow }), agentActor);
    const server = app.listen(0);
    try {
      const addr = server.address() as { port: number };
      const ac = new AbortController();
      const fetchPromise = fetch(`http://127.0.0.1:${addr.port}/api/heartbeat-runs/${RUN_ID}/harness/fanout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({
          slices: [
            { id: "s1", title: "A", prompt: "do A", writeTargets: ["a.ts"] },
            { id: "s2", title: "B", prompt: "do B", writeTargets: ["b.ts"] },
          ],
        }),
      }).catch(() => undefined);

      await vi.waitFor(() => expect(capturedSignal).toBeDefined());
      ac.abort();
      await vi.waitFor(() => expect(capturedSignal!.aborted).toBe(true));
      releaseHandler();
      await fetchPromise;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
