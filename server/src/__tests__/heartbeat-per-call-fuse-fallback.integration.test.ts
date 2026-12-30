import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDb, agentWakeupRequests, agents, companies, heartbeatRuns, heartbeatRunEvents,
  issues, missions, workflowDefinitions, workflowRuns, workflowStepRuns,
} from "@paperwork/db";
import { EXECUTION_TARGET_CONTEXT_KEY } from "../services/heartbeat-failure-fallback.js";
import { readWorkflowAttemptProof } from "../services/heartbeat-finalization/workflow-attempt-proof.js";
import { producerAttempt } from "../services/work-products/producer-attempt.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { successfulAdapterResult, waitForRunTerminal } from "./heartbeat-raw-provider-session-rotation.helpers.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const executeSpy = vi.fn();
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));
import { heartbeatService } from "../services/heartbeat.ts";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

// [flaky-tests-1224 항목4] 랜덤 hex 절두 prefix는 짧아서 같은 파일 내 두 seed가
//   companies_issue_prefix_idx 유일 제약에 충돌할 수 있다(붕괴 확률 ~파일당 0.1%).
//   회사별 1씩 증가하는 카운터를 앞세워 항상 유일하게 만든다(text 컬럼 — 길이·문자 규칙 위반 없음).
let seedCounter = 0;

const DEFAULT_ADAPTER_CONFIG = {
  command: "pi",
  provider: "openai",
  model: "model-primary",
  fallback: {
    automatic: true,
    maxAttempts: 2,
    order: [
      { command: "pi", provider: "anthropic", model: "model-fallback-1" },
      { command: "pi", provider: "google", model: "model-fallback-2" },
    ],
  },
};

async function seed(db: Db, opts: { adapterConfig?: Record<string, unknown>; withWorkflow?: boolean } = {}) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const prefix = `PF${String(++seedCounter)}${companyId.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
  await db.insert(companies).values({ id: companyId, name: "P059 Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId, companyId, name: "P059 Agent", role: "engineer", status: "active",
    adapterType: "pi_local", adapterConfig: opts.adapterConfig ?? DEFAULT_ADAPTER_CONFIG, runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "P059 mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "P059 issue", status: "todo",
    assigneeAgentId: agentId, identifier: `${prefix}-1`,
  });
  if (!opts.withWorkflow) return { companyId, agentId, missionId, issueId, prefix, workflowRunId: null, workflowStepRunId: null };
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  const workflowStepRunId = randomUUID();
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "P059 WF", status: "active" });
  await db.insert(workflowRuns).values({
    id: workflowRunId, workflowId, companyId, missionId, status: "running", triggeredBy: "system",
  });
  await db.insert(workflowStepRuns).values({
    id: workflowStepRunId, workflowRunId, stepId: "step-1", issueId, status: "running",
    executionGeneration: 1, retryCount: 0, iterationIndex: 0,
  });
  return { companyId, agentId, missionId, issueId, prefix, workflowRunId, workflowStepRunId };
}

function fuseResult(model: string, provider = "openai", errorMessage = "per-call time fuse exceeded") {
  return { ...successfulAdapterResult(), exitCode: 1, errorCode: "per_call_time_fuse_exceeded", errorMessage, provider, model };
}

function okResult(model: string, provider = "openai") {
  return { ...successfulAdapterResult(), exitCode: 0, errorCode: null, errorMessage: null, provider, model };
}

async function invokeAndSettle(db: Db, fixture: { agentId: string; missionId: string; issueId: string }, extraContext: Record<string, unknown> = {}) {
  const heartbeat = heartbeatService(db);
  const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
    issueId: fixture.issueId, missionId: fixture.missionId, taskKey: `issue:${fixture.issueId}`, ...extraContext,
  }, "manual", { actorId: "test", actorType: "system" });
  if (!run) throw new Error("expected run");
  const terminal = await waitForRunTerminal(heartbeat, run.id);
  await new Promise((resolve) => setTimeout(resolve, 150));
  return { heartbeat, run, terminal };
}

const successorsOf = (db: Db, runId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
const eventsOf = (db: Db, runId: string) => db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));

// [flaky-tests-1224 항목2] 후계 런·이벤트는 부모 런이 종결(heartbeat.ts setRunStatus)된
//   뒤에야 폴백 처리가 기록한다 — 고정 150ms settle 직후 즉시 검사는 부하에서 그
//   차이를 못 보고 플레이크한다. 기대하는 존재는 유한 폴(5s, 기존 waitForRunTerminal
//   패턴과 동일)로 기다리고, 부재를 검사하는 단언은 폴로 증명할 수 없으므로 기존
//   settle 시간을 그대로 유지한다.
async function waitForChildRun(db: Db, parentRunId: string) {
  const deadline = Date.now() + 5_000;
  let children = await successorsOf(db, parentRunId);
  while (children.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    children = await successorsOf(db, parentRunId);
  }
  return children;
}

async function waitForRunEvent(
  db: Db,
  runId: string,
  matches: (event: typeof heartbeatRunEvents.$inferSelect) => boolean,
) {
  const deadline = Date.now() + 5_000;
  let events = await eventsOf(db, runId);
  while (!events.some(matches) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    events = await eventsOf(db, runId);
  }
  return events;
}

describeEmbeddedPostgres("P0-59 per_call_time_fuse_exceeded 2x consecutive fallback promotion", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p059-fuse-fallback-"); db = createDb(tempDb.connectionString); }, 60_000);
  afterEach(async () => { executeSpy.mockReset(); globalUsageLimitGate.clear(); await new Promise((r) => setTimeout(r, 100)); });
  afterAll(async () => { await tempDb?.cleanup(); });

  it("1. does not fallback after a single per_call_time_fuse_exceeded hit", async () => {
    const f = await seed(db);
    executeSpy.mockImplementationOnce(async () => fuseResult("model-primary"));
    const { run, terminal } = await invokeAndSettle(db, f);
    expect(terminal.errorCode).toBe("per_call_time_fuse_exceeded");
    expect(await successorsOf(db, run.id)).toHaveLength(0);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agentId));
    expect(wakes.filter((w) => w.reason === "adapter_fallback")).toHaveLength(0);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it("2. promotes 2x consecutive same-issue same-model fuse to #1 fallback model and executes it", async () => {
    const f = await seed(db);
    executeSpy
      .mockImplementationOnce(async () => fuseResult("model-primary"))
      .mockImplementationOnce(async () => fuseResult("model-primary"))
      .mockImplementationOnce(async (ctx: { config: Record<string, unknown> }) => okResult(String(ctx.config.model), String(ctx.config.provider)));
    const first = await invokeAndSettle(db, f);
    expect(await successorsOf(db, first.run.id)).toHaveLength(0);

    const second = await invokeAndSettle(db, f);
    const children = await waitForChildRun(db, second.run.id);
    expect(children).toHaveLength(1);
    const childTerminal = await waitForRunTerminal(second.heartbeat, children[0]!.id);
    expect(childTerminal.status).toBe("succeeded");
    expect(childTerminal.retryOfRunId).toBe(second.run.id);
    expect(childTerminal.contextSnapshot).toMatchObject({
      wakeReason: "adapter_fallback",
      fallbackOfRunId: second.run.id,
      fallbackReason: "per_call_time_fuse_exceeded",
      fallbackAttempt: 1,
      fallbackCandidateIndex: 0,
      fallbackProvider: "anthropic",
      fallbackModel: "model-fallback-1",
      [EXECUTION_TARGET_CONTEXT_KEY]: { adapterType: "pi_local", provider: "anthropic", model: "model-fallback-1" },
    });
    expect(executeSpy).toHaveBeenCalledTimes(3);
    expect(executeSpy.mock.calls[2]?.[0]?.config).toMatchObject({ provider: "anthropic", model: "model-fallback-1" });
  });

  it("3. resets consecutive fuse streak after an intervening succeeded run", async () => {
    const f = await seed(db);
    executeSpy
      .mockImplementationOnce(async () => fuseResult("model-primary"))
      .mockImplementationOnce(async () => okResult("model-primary"))
      .mockImplementationOnce(async () => fuseResult("model-primary"));
    await invokeAndSettle(db, f);
    await invokeAndSettle(db, f);
    const third = await invokeAndSettle(db, f);
    expect(await successorsOf(db, third.run.id)).toHaveLength(0);
    expect(executeSpy).toHaveBeenCalledTimes(3);
  });

  it("4. resets consecutive fuse streak when an intervening run uses a different model", async () => {
    const f = await seed(db);
    executeSpy
      .mockImplementationOnce(async () => fuseResult("model-primary"))
      .mockImplementationOnce(async () => fuseResult("model-other"))
      .mockImplementationOnce(async () => fuseResult("model-primary"));
    await invokeAndSettle(db, f);
    const second = await invokeAndSettle(db, f);
    expect(await successorsOf(db, second.run.id)).toHaveLength(0);
    const third = await invokeAndSettle(db, f);
    expect(await successorsOf(db, third.run.id)).toHaveLength(0);
    expect(executeSpy).toHaveBeenCalledTimes(3);
  });

  it("5. resets on intervening different errorCode and isolates streaks across issues", async () => {
    const f = await seed(db);
    executeSpy.mockImplementationOnce(async () => fuseResult("model-primary"));
    await invokeAndSettle(db, f);
    // Intervening cancelled run on the same issue breaks streak
    await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, status: "cancelled",
      errorCode: "cancelled", invocationSource: "on_demand", finishedAt: new Date(),
      contextSnapshot: { [EXECUTION_TARGET_CONTEXT_KEY]: { adapterType: "pi_local", provider: "openai", model: "model-primary" } },
    });
    executeSpy.mockImplementationOnce(async () => fuseResult("model-primary"));
    const afterCancel = await invokeAndSettle(db, f);
    expect(await successorsOf(db, afterCancel.run.id)).toHaveLength(0);

    // Different issue for same agent & model stays isolated (streak = 1 on issue B)
    const issueB = randomUUID();
    await db.insert(issues).values({
      id: issueB, companyId: f.companyId, missionId: f.missionId, title: "Issue B",
      status: "todo", assigneeAgentId: f.agentId, identifier: `${f.prefix}-2`,
    });
    executeSpy.mockImplementationOnce(async () => fuseResult("model-primary"));
    const onIssueB = await invokeAndSettle(db, { ...f, issueId: issueB });
    expect(await successorsOf(db, onIssueB.run.id)).toHaveLength(0);
  });

  it("6. keeps single-hit turn_budget_exceeded and 2x permanently excluded classes out of adapter fallback", async () => {
    const f = await seed(db);
    const fail = (errorCode: string, errorMessage: string) =>
      ({ ...successfulAdapterResult(), exitCode: 1, errorCode, errorMessage, provider: "openai", model: "model-primary" });
    executeSpy
      .mockImplementationOnce(async () => fail("turn_budget_exceeded", "turn budget reached"))
      .mockImplementationOnce(async () => fail("no_progress_loop", "no progress"))
      .mockImplementationOnce(async () => fail("no_progress_loop", "no progress"));
    const first = await invokeAndSettle(db, f);
    expect(await successorsOf(db, first.run.id)).toHaveLength(0);
    await invokeAndSettle(db, f);
    const third = await invokeAndSettle(db, f);
    expect(await successorsOf(db, third.run.id)).toHaveLength(0);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agentId));
    expect(wakes.filter((w) => w.reason === "adapter_fallback")).toHaveLength(0);
  });

  it("7. fails closed on automatic: false and when fallback attempt budget is exhausted", async () => {
    const autoOff = await seed(db, {
      adapterConfig: { ...DEFAULT_ADAPTER_CONFIG, fallback: { ...DEFAULT_ADAPTER_CONFIG.fallback, automatic: false } },
    });
    executeSpy.mockImplementation(async () => fuseResult("model-primary"));
    await invokeAndSettle(db, autoOff);
    const offSecond = await invokeAndSettle(db, autoOff);
    expect(await successorsOf(db, offSecond.run.id)).toHaveLength(0);
    const offEvents = await waitForRunEvent(db, offSecond.run.id, (e) => (e.payload as Record<string, unknown> | null)?.reason === "fallback_automatic_disabled");
    expect(offEvents.some((e) => (e.payload as Record<string, unknown> | null)?.reason === "fallback_automatic_disabled")).toBe(true);

    const exhausted = await seed(db, {
      adapterConfig: {
        command: "pi", provider: "anthropic", model: "model-fallback-1",
        fallback: { automatic: true, maxAttempts: 1, order: [{ command: "pi", provider: "anthropic", model: "model-fallback-1" }] },
      },
    });
    executeSpy.mockImplementation(async () => fuseResult("model-fallback-1", "anthropic"));
    await invokeAndSettle(db, exhausted);
    const exhaustedSecond = await invokeAndSettle(db, exhausted, { fallbackAttempt: 1 });
    expect(await successorsOf(db, exhaustedSecond.run.id)).toHaveLength(0);
    const suppressedEvents = await waitForRunEvent(db, exhaustedSecond.run.id, (e) => e.message?.includes("adapter fallback suppressed") ?? false);
    expect(suppressedEvents.some((e) => e.message?.includes("adapter fallback suppressed"))).toBe(true);
  });

  it("8. preserves P0-50 overload backoff immunity while promoting 2x consecutive fuse", async () => {
    const f = await seed(db);
    executeSpy
      .mockImplementationOnce(async () => fuseResult("model-primary", "openai", "429 too many requests: overloaded"))
      .mockImplementationOnce(async () => fuseResult("model-primary", "openai", "429 too many requests: overloaded"))
      .mockImplementationOnce(async () => okResult("model-fallback-1", "anthropic"));
    const first = await invokeAndSettle(db, f);
    expect(await successorsOf(db, first.run.id)).toHaveLength(0);
    expect((await eventsOf(db, first.run.id)).some((e) => e.message?.includes("transient server overload"))).toBe(false);

    const second = await invokeAndSettle(db, f);
    expect((await eventsOf(db, second.run.id)).some((e) => e.message?.includes("transient server overload"))).toBe(false);
    const children = await waitForChildRun(db, second.run.id);
    expect(children).toHaveLength(1);
    const childTerminal = await waitForRunTerminal(second.heartbeat, children[0]!.id);
    expect(childTerminal.status).toBe("succeeded");
  });

  it("9. preserves workflow step+generation lineage with canonical producerAttempt proof and resets on new generation", async () => {
    const f = await seed(db, { withWorkflow: true });
    executeSpy
      .mockImplementationOnce(async () => fuseResult("model-primary"))
      .mockImplementationOnce(async () => fuseResult("model-primary"))
      .mockImplementationOnce(async () => okResult("model-fallback-1", "anthropic"));
    await invokeAndSettle(db, f);
    const second = await invokeAndSettle(db, f);
    const children = await waitForChildRun(db, second.run.id);
    expect(children).toHaveLength(1);
    const childTerminal = await waitForRunTerminal(second.heartbeat, children[0]!.id);
    expect(childTerminal).toMatchObject({
      status: "succeeded",
      workflowStepRunId: f.workflowStepRunId,
      workflowExecutionGeneration: 1,
    });
    const [childWake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, childTerminal.wakeupRequestId!));
    expect(childWake).toMatchObject({
      reason: "adapter_fallback", workflowRunId: f.workflowRunId,
      workflowStepRunId: f.workflowStepRunId, workflowExecutionGeneration: 1,
    });
    expect(readWorkflowAttemptProof(childWake!)).toMatchObject({
      workflowRunId: f.workflowRunId, stepRunId: f.workflowStepRunId,
      executionGeneration: 1, parentHeartbeatRunId: second.run.id,
    });
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, f.workflowStepRunId!));
    await expect(producerAttempt(db, childTerminal, step!)).resolves.toEqual({ retryCount: 0, iterationIndex: 0 });

    // Higher workflowExecutionGeneration resets the streak (1 fuse in gen 2 -> no fallback)
    const fGen = await seed(db, { withWorkflow: true });
    executeSpy.mockImplementation(async () => fuseResult("model-primary"));
    await invokeAndSettle(db, fGen);
    await db.update(workflowStepRuns).set({ executionGeneration: 2 }).where(eq(workflowStepRuns.id, fGen.workflowStepRunId!));
    const gen2Run = await invokeAndSettle(db, fGen);
    expect(gen2Run.terminal.workflowExecutionGeneration).toBe(2);
    expect(await successorsOf(db, gen2Run.run.id)).toHaveLength(0);
  });
});
