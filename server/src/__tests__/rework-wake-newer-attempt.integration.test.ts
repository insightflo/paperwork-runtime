// server/src/__tests__/rework-wake-newer-attempt.integration.test.ts
//
// [purpose] S1-38: a resume wake of generation G for a workflow step whose previous
//   run (generation < G) is still finishing was merged into that run
//   (issue_execution_same_name) and lost: the run never read it and only the
//   five-minute reconciler recovered. Rules 1-2 of the plan:
//   1. DEFER — a resume wake is not merged into the active run of the same agent
//      when that run names the same step run and its typed generation is lower than
//      G; an existing plain deferred row with a lower generation is settled, not
//      absorbed; a row with equal G absorbs as today.
//   2. SETTLE — when no active run remains and the function creates a run or a
//      queued wake for a resume wake of generation G (the direct branch and the
//      mission queue branch), plain deferred rows of the same step with generation
//      <= G are settled in the same transaction (review 2 note 1: mission queue →
//      completed/runId null; direct → coalesced/runId = the new run), and the stored
//      context of an equal-G resume row is merged below the new wake's context so
//      prior QA findings are not lost (review 2 note 3: only from a row that is
//      itself a resume wake; the new wake keeps identity/wake-origin/proof).
// [scope] A (release start, v1 on + off), B/B2/B3 (the ownerless window and races),
//   C (unchanged merges), C2 (keyed deferred rows keep main's absorption rules: a bounded
//   key keeps its own row; a workflow-step-retry row absorbs an unkeyed same-generation
//   wake), D (terminal old runs). Typed columns only — no text parsing.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, instanceSettings,
  issues, missions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService, DEFERRED_WAKE_CONTEXT_KEY } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { enqueueHeartbeatWakeup, type HeartbeatEnqueueWakeupDeps } from "../services/heartbeat-enqueue-wakeup.js";
import { enrichWakeContextSnapshot } from "../services/heartbeat-wake-context.js";
import { ISSUE_RUN_START_STATUSES, PROMOTED_REJECT_ISSUE_STATUSES } from "../services/heartbeat-queue-lifecycle.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { promoteQueuedWakeupRequest as promoteQueuedViaQueue, type HeartbeatFollowupQueueDeps } from "../services/heartbeat-followup-queue.js";
import { promoteQueuedWakeupRequest as promoteFollowup, type HeartbeatFollowupPromotionDeps } from "../services/heartbeat-followup-promotion.js";
import { promoteStoredDeferredWakes } from "../services/heartbeat-stored-recovery-admission.js";
import { budgetService } from "../services/budgets.js";
import { sweepOrphanedLocks } from "../services/heartbeat-orphan-lock-sweeper.js";
import { reconcileRunnableWorkflowStepWakeups } from "../services/workflow/runnable-step-wakeups-reconciler.js";
import { resetStepRunForRework } from "../services/workflow/control-flow/step-reset.js";
import { workProductService } from "../services/work-products.js";
import { parseObject } from "../adapters/utils.js";

// The only execution double (the A lifecycle tests): never start a CLI/provider.
const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
  runningProcesses: new Map(),
}));

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip rework wake tests: ${support.reason ?? "unsupported host"}`);

const completed = {
  exitCode: 0, signal: null, timedOut: false, usage: null,
  provider: "test", model: "test", resultJson: null, runtimeServices: [],
};
const minutesAgo = (min: number) => new Date(Date.now() - min * 60_000);
vi.setConfig({ testTimeout: 150_000 });

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let root: string;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("rework-wake-newer-");
  db = createDb(temp.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "rework-wake-newer-"));
  vi.stubEnv("PAPERCLIP_HOME", root);
  vi.stubEnv("PAPERCLIP_STORAGE_PROVIDER", "local_disk");
  vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(root, "storage"));
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "23".repeat(32));
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
}, 60_000);

const seededCompanies = new Set<string>();

/** Deletes every company-scoped row of the worlds seeded by this file. The order is
 *  derived by retry passes so FK children always go before their parents. */
async function deleteCompanyScopedRows() {
  if (seededCompanies.size === 0) return;
  const ids = [...seededCompanies].map((id) => `'${id}'::uuid`).join(",");
  const tables = (await db.execute(sql`
    select c.table_name as table_name
    from information_schema.columns c
    join information_schema.tables t
      on t.table_name = c.table_name and t.table_schema = c.table_schema
    where c.table_schema = 'public' and c.column_name = 'company_id' and t.table_type = 'BASE TABLE'
  `)) as Array<{ table_name: string }>;
  let remaining = tables.map((row) => row.table_name).filter((name) => name !== "instance_settings");
  for (let pass = 0; pass < 12 && remaining.length > 0; pass++) {
    const blocked: string[] = [];
    for (const table of remaining) {
      try {
        await db.execute(sql.raw(`delete from "${table}" where company_id in (${ids})`));
      } catch {
        blocked.push(table);
      }
    }
    if (blocked.length === remaining.length) {
      throw new Error(`company-scoped cleanup made no progress on: ${blocked.join(", ")}`);
    }
    remaining = blocked;
  }
}

afterEach(async () => {
  await db.update(instanceSettings).set({ experimental: { enableHeartbeatFinalizationV1: false } })
    .where(eq(instanceSettings.singletonKey, "default"));
  await waitForHeartbeatExecutionsToDrain(db, 60_000).catch(() => undefined);
  await deleteCompanyScopedRows();
  seededCompanies.clear();
}, 60_000);

afterAll(async () => {
  await waitForHeartbeatExecutionsToDrain(db, 20_000).catch(() => undefined);
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
}, 60_000);

const setFlag = (enabled: boolean) => db.update(instanceSettings)
  .set({ experimental: { enableHeartbeatFinalizationV1: enabled } })
  .where(eq(instanceSettings.singletonKey, "default"));

type World = {
  companyId: string; agentId: string; missionId: string; workflowId: string;
  workflowRunId: string; issueId: string; stepRunId: string;
};

async function seedWorld(options: {
  stepStatus?: string; stepGeneration?: number; issueStatus?: string;
} = {}): Promise<World> {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID();
  const workflowId = randomUUID(), workflowRunId = randomUUID(), issueId = randomUUID(), stepRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Rework wake co",
    issuePrefix: `RWK${companyId.replaceAll("-", "").slice(0, 12)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: agentId, companyId, name: "Rework wake producer", role: "worker",
    status: "active", adapterType: "process", adapterConfig: { cwd: root, promptTemplate: "rework wake" },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } }, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId,
    title: "rework wake mission", status: "active" });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "rework wake wf",
    stepsJson: [{ id: "write", name: "Write", type: "agent", agentId, dependencies: [] }] });
  // startedAt backdated past the 5-minute reconciler settling cutoff.
  await db.insert(workflowRuns).values({ id: workflowRunId, companyId, workflowId, missionId,
    status: "running", triggeredBy: "test", startedAt: minutesAgo(6), metadata: {} });
  await db.insert(issues).values({ id: issueId, companyId, missionId, title: "Write step issue",
    status: options.issueStatus ?? "todo", assigneeAgentId: agentId,
    originKind: "workflow_execution", originRunId: workflowRunId });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: "write",
    issueId, status: options.stepStatus ?? "pending",
    executionGeneration: options.stepGeneration ?? 0, startedAt: minutesAgo(1) });
  seededCompanies.add(companyId);
  return { companyId, agentId, missionId, workflowId, workflowRunId, issueId, stepRunId };
}

/** The resume wake the DAG sync / reconciler sends (queueIssueAssignmentWakeup shape). */
function resumeWakeOptions(w: World, extra: {
  source?: "assignment" | "automation"; triggerDetail?: string; actor?: string;
  priorQaFindings?: Array<{ id: string; summary: string; layer: string }>;
  idempotencyKey?: string; stepRunId?: string; reason?: string; commentId?: string; dropStep?: boolean;
} = {}) {
  const stepRunId = extra.stepRunId ?? w.stepRunId;
  const context: Record<string, unknown> = {
    issueId: w.issueId, taskId: w.issueId, missionId: w.missionId,
    workflowRunId: w.workflowRunId, workflowDefinitionId: w.workflowId,
    ...(extra.dropStep ? {} : { workflowStepRunId: stepRunId, workflowStepId: "write", stepId: "write" }),
    source: "workflow.resume", wakeReason: extra.reason ?? "workflow_step_runnable",
    ...(extra.priorQaFindings ? { priorQaFindings: extra.priorQaFindings } : {}),
  };
  const payload: Record<string, unknown> = {
    issueId: w.issueId, missionId: w.missionId, mutation: "workflow_resume",
    workflowRunId: w.workflowRunId, workflowDefinitionId: w.workflowId,
    ...(extra.dropStep ? {} : { stepId: "write", workflowStepRunId: stepRunId }),
    ...(extra.priorQaFindings ? { priorQaFindings: extra.priorQaFindings } : {}),
    ...(extra.commentId ? { commentId: extra.commentId } : {}),
  };
  return {
    source: extra.source ?? "assignment",
    triggerDetail: extra.triggerDetail ?? "system",
    reason: extra.reason ?? "workflow_step_runnable",
    payload,
    contextSnapshot: context,
    requestedByActorType: "system" as const,
    requestedByActorId: extra.actor ?? "rework-wake-test",
    ...(extra.idempotencyKey ? { idempotencyKey: extra.idempotencyKey } : {}),
  };
}

/** A same-agent generation-0 run of the step, linked to the issue like the runner does. */
async function seedRunningRun(w: World, options: { generation?: number | null; stepRunId?: string | null } = {}) {
  const runId = randomUUID();
  await db.insert(heartbeatRuns).values({ id: runId, companyId: w.companyId, agentId: w.agentId,
    issueId: w.issueId, invocationSource: "assignment", triggerDetail: "system", status: "running",
    startedAt: minutesAgo(1), contextSnapshot: { issueId: w.issueId, missionId: w.missionId },
    ...(options.stepRunId !== null && options.stepRunId !== undefined ? { workflowStepRunId: options.stepRunId } : {}),
    ...(options.generation !== null && options.generation !== undefined ? { workflowExecutionGeneration: options.generation } : {}),
  });
  await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId, status: "in_progress",
    startedAt: minutesAgo(1) }).where(eq(issues.id, w.issueId));
  return runId;
}

/** The issue state after the release committed: owners cleared, run terminal. */
async function releaseIssue(w: World, runId: string, runStatus: string, issueStatus: string) {
  await db.update(heartbeatRuns).set({ status: runStatus, finishedAt: new Date() })
    .where(eq(heartbeatRuns.id, runId));
  await db.update(issues).set({ status: issueStatus, executionRunId: null, checkoutRunId: null,
    executionAgentNameKey: null, executionLockedAt: null }).where(eq(issues.id, w.issueId));
}

function enqueueDeps(target: Db = db): HeartbeatEnqueueWakeupDeps {
  const followupPromotionDeps: HeartbeatFollowupPromotionDeps = {
    deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    issueRunStartStatuses: [...ISSUE_RUN_START_STATUSES],
    enrichWakeContextSnapshot,
    resolveSessionBeforeForWakeup: async () => null,
  };
  return {
    db: target,
    deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    budgets: { getInvocationBlock: async () => null } as HeartbeatEnqueueWakeupDeps["budgets"],
    followupPromotionDeps,
    getAgent: async (agentId) => (await target.select().from(agents).where(eq(agents.id, agentId)))[0] ?? null,
    startNextQueuedRunForAgent: async () => null,
    recordQueueTransitionEvent: async () => {},
    resolveSessionBeforeForWakeup: async () => null,
    deferOperationsMissionIssueToMainExecutor: async () => null,
    connectCorrectionDelivery: (async () => { throw new Error("unexpected correction delivery"); }) as HeartbeatEnqueueWakeupDeps["connectCorrectionDelivery"],
  };
}

function promotionDeps(): HeartbeatFollowupPromotionDeps {
  return {
    deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    issueRunStartStatuses: [...ISSUE_RUN_START_STATUSES],
    enrichWakeContextSnapshot,
    resolveSessionBeforeForWakeup: async () => null,
  };
}

function queueDeps(): HeartbeatFollowupQueueDeps {
  return {
    db, deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    promotedRejectIssueStatuses: PROMOTED_REJECT_ISSUE_STATUSES,
    enrichWakeContextSnapshot: promotionDeps().enrichWakeContextSnapshot,
    isWorkflowStepResumeWake,
    getInvocationBlock: budgetService(db).getInvocationBlock,
    promote: (tx, input) => promoteFollowup(promotionDeps(), tx, input),
  };
}

const wakeRow = async (id: string) => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0] ?? null;
const stepRow = async (id: string) => (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, id)))[0] ?? null;
const issueRow = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0] ?? null;
const runRow = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0] ?? null;
const wakesForStep = (w: World, stepRunId: string = w.stepRunId) => db.select().from(agentWakeupRequests)
  .where(and(eq(agentWakeupRequests.companyId, w.companyId), eq(agentWakeupRequests.workflowStepRunId, stepRunId)));
const coalescedWakesForIssue = (w: World) => db.select().from(agentWakeupRequests)
  .where(and(eq(agentWakeupRequests.companyId, w.companyId), eq(agentWakeupRequests.issueId, w.issueId),
    eq(agentWakeupRequests.status, "coalesced")));
const runsForIssue = (w: World) => db.select().from(heartbeatRuns)
  .where(and(eq(heartbeatRuns.companyId, w.companyId), eq(heartbeatRuns.issueId, w.issueId)));
const deferredRows = async (w: World) => (await wakesForStep(w)).filter((row) => row.status === "deferred_issue_execution");
const coalescedRows = async (w: World) => (await wakesForStep(w)).filter((row) => row.status === "coalesced");

/** The mechanical-QA rework reset: pending, iteration +1, and (typed) generation +1. */
async function reworkStep(w: World, generation: number) {
  const step = await stepRow(w.stepRunId);
  if (!step) throw new Error("step row disappeared");
  await resetStepRunForRework({ db, companyId: w.companyId, stepRun: step,
    attempt: { iteration: step.iterationIndex ?? 0, verdict: "request_changes",
      failureReasons: ["fixture qa request changes"], completedAt: new Date().toISOString() },
    reason: "back_edge_qa_request_changes" });
  // The finalization-v1 reset advances the generation itself; the legacy reset does not,
  // so the typed generation is advanced here directly (the rules key on typed columns only).
  await db.update(workflowStepRuns).set({ executionGeneration: generation })
    .where(eq(workflowStepRuns.id, w.stepRunId));
}

describeDb("A: a deferred newer resume wake starts once through the normal release path", () => {
  async function runScenario(v1: boolean) {
    await setFlag(v1);
    const w = await seedWorld();
    const artifactFile = path.join(root, `${w.issueId}-content.json`);
    await mkdir(path.dirname(artifactFile), { recursive: true });
    await writeFile(artifactFile, JSON.stringify({ title: "t" }));
    let invocation = 0;
    const gates: Array<() => void> = [];
    const gateFor = () => new Promise<void>((resolve) => { gates.push(resolve); });
    adapter.mockReset().mockImplementation(async (ctx: { runId: string }) => {
      invocation++;
      const gate = gateFor(); // register before any await: invocation and gate stay in step
      await workProductService(db).createForIssue(w.issueId, w.companyId, { provider: "local_file",
        type: "document", title: "content.json", status: "active", createdByRunId: ctx.runId,
        metadata: { path: artifactFile } }).catch(() => undefined);
      await gate;
      return completed;
    });
    // The generation-0 resume wake: a real service admission, claim and execution.
    const r0 = await heartbeatService(db).wakeup(w.agentId, resumeWakeOptions(w));
    if (!r0?.id) throw new Error("first resume wake did not bind a run");
    await vi.waitFor(() => expect(invocation).toBe(1), { timeout: 10_000, interval: 50 });
    const run0 = await runRow(r0.id);
    expect(run0).toMatchObject({ status: "running", workflowStepRunId: w.stepRunId, workflowExecutionGeneration: 0 });
    const run0Context = run0!.contextSnapshot;

    // The mechanical QA reworks the step while the generation-0 run is still finishing:
    // the rejected producer's issue leaves in_progress (blocked), so the old run's release
    // cannot auto-complete it out from under the rework.
    await reworkStep(w, 1);
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, w.issueId));
    expect(await stepRow(w.stepRunId)).toMatchObject({ status: "pending", executionGeneration: 1, iterationIndex: 1 });

    try {
    // The DAG sync's resume wake for the reworked step (generation 1).
    const second = await heartbeatService(db).wakeup(w.agentId,
      resumeWakeOptions(w, { source: "automation", triggerDetail: "reconciler", actor: "wake2" }));
    expect(second, "the wake must not be consumed by the finishing run").toBeNull();

    // [S1-38 red on main] one deferred row, no coalesced row, the old run's context unchanged.
    const deferred = await deferredRows(w);
    expect(deferred, "deferred rows").toHaveLength(1);
    expect(await coalescedRows(w)).toHaveLength(0);
    expect(deferred[0]).toMatchObject({ runId: null, workflowExecutionGeneration: 1,
      requestKind: "workflow_resume", agentId: w.agentId, issueId: w.issueId });
    expect(deferred[0]!.idempotencyKey).toBeNull();
    expect((await runRow(r0.id))!.contextSnapshot).toEqual(run0Context);

    // The reconciler before the release: the deferred row keeps the rework live; no extra wake.
    await reconcileRunnableWorkflowStepWakeups(db);
    expect(await deferredRows(w)).toHaveLength(1);
    expect((await wakesForStep(w)).length).toBe(2); // the generation-0 wake + the deferred row

    // Release the generation-0 run through the normal path (success). The post-run drain
    // promotes the deferred wake; the generation-1 run is gated inside the adapter, so the
    // assertions run before it settles (a full drain would wait for the gated run).
    gates[0]!();
    await vi.waitFor(() => expect(invocation).toBe(2), { timeout: 60_000, interval: 50 });

    await reconcileRunnableWorkflowStepWakeups(db);

    // Exactly one generation-1 run started, without the five-minute reconciler.
    const runs = (await runsForIssue(w)).filter((run) => run.id !== r0.id);
    expect(runs.map((run) => run.status).sort()).toEqual(["running"]);
    const promotedWake = (await wakesForStep(w)).find((row) => row.workflowExecutionGeneration === 1);
    // The promoted wake owns the new run (queued, or claimed once the runner took it).
    expect(promotedWake).toMatchObject({ runId: runs[0]!.id });
    expect(["queued", "claimed"]).toContain(promotedWake!.status);
    const run1 = await runRow(runs[0]!.id);
    expect(run1!.wakeupRequestId).toBe(promotedWake!.id);
    expect(await stepRow(w.stepRunId)).toMatchObject({ status: "running", executionGeneration: 1 });

    // Settle the rework: the generation-1 run completes and nothing starts again.
    gates[1]!();
    await waitForHeartbeatExecutionsToDrain(db, 60_000);
    expect((await runsForIssue(w)).filter((run) => run.id !== r0.id && run.id !== runs[0]!.id)).toHaveLength(0);
    return { w, deferredId: deferred[0]!.id };
    } finally {
      // Never leave the gated adapter executions running into the next test.
      for (const gate of gates.splice(0)) gate();
      await waitForHeartbeatExecutionsToDrain(db, 60_000).catch(() => undefined);
    }
  }

  it("with finalization v1 on: one deferred row, the release starts exactly one generation-1 run and the step runs", async () => {
    await runScenario(true);
  });

  it("with finalization v1 off: the legacy release promotes the deferred wake once", async () => {
    await runScenario(false);
  });
});

describeDb("B: the ownerless window between release and promotion", () => {
  /** Seeds the S1-38 window: the generation-1 wake is deferred behind a finishing
   *  generation-0 run, then the run ends and the issue is released. Returns the world
   *  and the deferred wake row id. */
  async function seedWindow(options: { priorFindings?: boolean; missionQueue?: boolean } = {}) {
    const w = await seedWorld();
    const r0 = await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    const first = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, {
      source: "assignment", triggerDetail: "system", actor: "wake1",
      priorQaFindings: options.priorFindings === false ? undefined
        : [{ id: "finding-1", summary: "tighten the summary", layer: "content" }],
    }));
    expect(first).toBeNull();
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(1);
    if (options.missionQueue) {
      // A different in-flight run of the same mission keeps the second wake on the
      // mission queue branch even after the issue run is gone.
      await db.insert(heartbeatRuns).values({ companyId: w.companyId, agentId: w.agentId,
        issueId: null, invocationSource: "assignment", status: "running", startedAt: minutesAgo(1),
        contextSnapshot: { missionId: w.missionId } });
    }
    await releaseIssue(w, r0, "succeeded", "in_progress");
    return { w, deferredId: deferred[0]!.id };
  }

  it("direct branch: the second wake creates exactly one run, settles the row and keeps the first wake's findings", async () => {
    const { w, deferredId } = await seedWindow();
    const second = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId,
      resumeWakeOptions(w, { source: "automation", triggerDetail: "reconciler", actor: "wake2" }));
    expect(second).toMatchObject({ issueId: w.issueId, agentId: w.agentId });

    const runs = (await runsForIssue(w)).filter((run) => run.status !== "succeeded");
    expect(runs).toHaveLength(1);
    // [rule 2 / note 1] the deferred row is settled coalesced with the new run.
    expect(await wakeRow(deferredId)).toMatchObject({ status: "coalesced", runId: runs[0]!.id, finishedAt: expect.any(Date) });
    // [note 3] the new run keeps the new wake's origin and the first wake's prior findings.
    const run1 = await runRow(runs[0]!.id);
    const context = parseObject(run1!.contextSnapshot);
    expect(context.priorQaFindings).toEqual([{ id: "finding-1", summary: "tighten the summary", layer: "content" }]);
    expect(context.wakeSource).toBe("automation");
    expect(context.wakeReason).toBe("workflow_step_runnable");
    // The attempt proof is the new wake's: the run is bound to the wake-2 row.
    const newWake = (await wakesForStep(w)).find((row) => row.requestedByActorId === "wake2");
    expect(newWake).toMatchObject({ status: "queued", runId: runs[0]!.id, workflowExecutionGeneration: 1,
      idempotencyKey: null });
    expect(run1!.wakeupRequestId).toBe(newWake!.id);

    // After the issue is done, promotion sweeps start nothing and the issue stays done.
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, w.issueId));
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect((await runsForIssue(w)).filter((run) => run.status === "queued" || run.status === "running")).toHaveLength(1);
    expect(await issueRow(w.issueId)).toMatchObject({ status: "done" });
  });

  it("direct branch with an own idempotency key on the second wake: still one run and one settled row", async () => {
    const { w, deferredId } = await seedWindow();
    const key = `wake2-own-key-${randomUUID()}`;
    const second = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId,
      resumeWakeOptions(w, { source: "automation", triggerDetail: "reconciler", actor: "wake2", idempotencyKey: key }));
    expect(second).toMatchObject({ issueId: w.issueId });
    const runs = (await runsForIssue(w)).filter((run) => run.status !== "succeeded");
    expect(runs).toHaveLength(1);
    expect(await wakeRow(deferredId)).toMatchObject({ status: "coalesced", runId: runs[0]!.id });
    const newWake = (await wakesForStep(w)).find((row) => row.idempotencyKey === key);
    expect(newWake).toMatchObject({ status: "queued", runId: runs[0]!.id, workflowExecutionGeneration: 1 });
    expect((await runRow(runs[0]!.id))!.wakeupRequestId).toBe(newWake!.id);
  });

  it("mission queue branch: the queued wake settles the row completed, then promotes exactly one run with the merged context", async () => {
    const { w, deferredId } = await seedWindow({ missionQueue: true });
    const second = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId,
      resumeWakeOptions(w, { source: "automation", triggerDetail: "reconciler", actor: "wake2" }));
    expect(second).toBeNull();
    // [rule 2 / note 1] the mission queue branch settles the row completed with runId null,
    // like the superseded rows of heartbeat-queued-issue-admission.
    expect(await wakeRow(deferredId)).toMatchObject({ status: "completed", runId: null, finishedAt: expect.any(Date) });
    const queued = (await wakesForStep(w)).find((row) => row.requestedByActorId === "wake2");
    expect(queued).toMatchObject({ status: "queued", runId: null, workflowExecutionGeneration: 1 });
    const queuedContext = parseObject(parseObject(queued!.payload)[DEFERRED_WAKE_CONTEXT_KEY]);
    expect(queuedContext.priorQaFindings).toEqual([{ id: "finding-1", summary: "tighten the summary", layer: "content" }]);
    expect(queuedContext.wakeSource).toBe("automation");

    // The occupier finishes; the real queued-wake promotion starts exactly one generation-1 run.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(and(eq(heartbeatRuns.companyId, w.companyId), eq(heartbeatRuns.status, "running"),
        isNullSafeIssueNull()));
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    const promoted = await promoteQueuedViaQueue(queueDeps(), agent, queued!.id);
    expect(promoted).toMatchObject({ issueId: w.issueId, agentId: w.agentId });
    const runs = (await runsForIssue(w)).filter((run) => run.status !== "succeeded");
    expect(runs).toHaveLength(1);
    const context = parseObject((await runRow(promoted!.id))!.contextSnapshot);
    expect(context.priorQaFindings).toEqual([{ id: "finding-1", summary: "tighten the summary", layer: "content" }]);
    expect(context.wakeSource).toBe("automation");
    expect(await stepRow(w.stepRunId)).toMatchObject({ status: "running", executionGeneration: 1 });

    // After the issue is done, promotion sweeps start nothing and the issue stays done.
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, w.issueId));
    await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(await promoteQueuedViaQueue(queueDeps(), agent, queued!.id)).toBeNull();
    expect((await runsForIssue(w)).filter((run) => run.status === "queued" || run.status === "running")).toHaveLength(1);
    expect(await issueRow(w.issueId)).toMatchObject({ status: "done" });
  });
});

describeDb("Rework 1: the mission queue branch settles before merging into an existing queued wake", () => {
  /** Seeds the S1-38 window plus an EXISTING queued runId-null wake for the same issue — the
   *  rows heartbeat-retry-enqueue and queuePausedAgentWakeupRequest produce — and an in-flight
   *  run of the same mission, so the second resume wake of generation 1 takes the mission
   *  queue branch and merges into that queued row instead of inserting one. `typedQueuedRow`
   *  selects the row shape: with the step and generation 1 typed columns (a paused-queue row
   *  of a resume wake) or with no typed generation (a retry row of a parent run without a
   *  step binding). Returns the world, the deferred row id and the queued row id. */
  async function seedWindowWithQueuedWake(options: { typedQueuedRow: boolean }) {
    const w = await seedWorld();
    const r0 = await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    const first = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, {
      source: "assignment", triggerDetail: "system", actor: "wake1",
      priorQaFindings: [{ id: "finding-1", summary: "tighten the summary", layer: "content" }],
    }));
    expect(first).toBeNull();
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(1);
    const queuedSeeds = await db.insert(agentWakeupRequests).values({
      companyId: w.companyId, agentId: w.agentId, source: "automation", triggerDetail: "system",
      ...(options.typedQueuedRow
        ? { reason: "workflow_step_runnable", requestKind: "workflow_resume",
          payload: { issueId: w.issueId, missionId: w.missionId, mutation: "workflow_resume",
            workflowRunId: w.workflowRunId, workflowDefinitionId: w.workflowId, stepId: "write",
            workflowStepRunId: w.stepRunId,
            [DEFERRED_WAKE_CONTEXT_KEY]: { issueId: w.issueId, taskId: w.issueId, missionId: w.missionId,
              workflowRunId: w.workflowRunId, workflowDefinitionId: w.workflowId,
              workflowStepRunId: w.stepRunId, workflowStepId: "write", stepId: "write",
              source: "workflow.resume", wakeReason: "workflow_step_runnable" } } }
        : { reason: "process_lost_retry", requestKind: "process_lost_retry",
          payload: { issueId: w.issueId, missionId: w.missionId, retryOfRunId: r0 } }),
      status: "queued", issueId: w.issueId, missionId: w.missionId,
      ...(options.typedQueuedRow ? { workflowRunId: w.workflowRunId, workflowStepRunId: w.stepRunId,
        workflowExecutionGeneration: 1 } : {}),
      requestedByActorType: "system", requestedByActorId: "queued-row-seed",
    }).returning();
    // A different in-flight run of the same mission keeps the second wake on the
    // mission queue branch even after the issue run is gone.
    await db.insert(heartbeatRuns).values({ companyId: w.companyId, agentId: w.agentId,
      issueId: null, invocationSource: "assignment", status: "running", startedAt: minutesAgo(1),
      contextSnapshot: { missionId: w.missionId } });
    await releaseIssue(w, r0, "succeeded", "in_progress");
    return { w, deferredId: deferred[0]!.id, queuedId: queuedSeeds[0]!.id };
  }

  /** Verdict r1 P1: merging into an existing queued wake must settle the plain deferred row
   *  of generation <= G (completed, runId null) and merge its stored context below the new
   *  wake's, in BOTH ways of the mission queue branch. Exactly one run starts, and after the
   *  issue is done the promote sweeps start nothing and the issue stays done. */
  async function existingQueuedWakeScenario(options: { typedQueuedRow: boolean }) {
    const { w, deferredId, queuedId } = await seedWindowWithQueuedWake(options);
    const second = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId,
      resumeWakeOptions(w, { source: "automation", triggerDetail: "reconciler", actor: "wake2" }));
    expect(second).toBeNull();
    // [rule 2 / note 1] merging into the existing queued wake also creates the queued
    // execution the new resume wake stands for, so the deferred row is settled completed
    // with runId null — never left deferred to reopen the done issue with a second run.
    expect(await wakeRow(deferredId)).toMatchObject({ status: "completed", runId: null, finishedAt: expect.any(Date) });
    // The existing queued row itself is treated as on main (its typed columns are unchanged).
    const queued = await wakeRow(queuedId);
    expect(queued).toMatchObject({ status: "queued", runId: null, coalescedCount: 1 });
    if (options.typedQueuedRow) {
      expect(queued).toMatchObject({ workflowStepRunId: w.stepRunId, workflowExecutionGeneration: 1 });
    } else {
      expect(queued).toMatchObject({ workflowStepRunId: null, workflowExecutionGeneration: null });
    }
    // [note 3] the merged queued wake keeps the first wake's prior findings in its context.
    const queuedContext = parseObject(parseObject(queued!.payload)[DEFERRED_WAKE_CONTEXT_KEY]);
    expect(queuedContext.priorQaFindings).toEqual([{ id: "finding-1", summary: "tighten the summary", layer: "content" }]);
    expect(queuedContext.wakeSource).toBe("automation");

    // The occupier finishes; the queued-wake promotion starts exactly one run.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(and(eq(heartbeatRuns.companyId, w.companyId), eq(heartbeatRuns.status, "running"),
        isNullSafeIssueNull()));
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    const promoted = await promoteQueuedViaQueue(queueDeps(), agent, queuedId);
    expect(promoted).toMatchObject({ issueId: w.issueId, agentId: w.agentId });
    const runs = (await runsForIssue(w)).filter((run) => run.status !== "succeeded");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe(promoted!.id);
    const promotedContext = parseObject((await runRow(promoted!.id))!.contextSnapshot);
    expect(promotedContext.priorQaFindings).toEqual([{ id: "finding-1", summary: "tighten the summary", layer: "content" }]);
    if (options.typedQueuedRow) {
      expect(await stepRow(w.stepRunId)).toMatchObject({ status: "running", executionGeneration: 1 });
    }

    // After the promoted run ends and the issue is done (owners cleared, as the release
    // does), the promote sweeps start nothing and the issue stays done.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, promoted!.id));
    await db.update(issues).set({ status: "done", completedAt: new Date(), executionRunId: null,
      checkoutRunId: null, executionAgentNameKey: null, executionLockedAt: null })
      .where(eq(issues.id, w.issueId));
    const swept = await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(swept).toEqual([]);
    expect((await runsForIssue(w)).filter((run) => run.status === "queued" || run.status === "running")).toHaveLength(0);
    expect(await issueRow(w.issueId)).toMatchObject({ status: "done" });
  }

  it("queued row of the same step and generation 1: settled completed, findings kept, one run, done stays done", async () => {
    await existingQueuedWakeScenario({ typedQueuedRow: true });
  });

  it("queued row without a typed generation: the same settle, findings kept, one run, done stays done", async () => {
    await existingQueuedWakeScenario({ typedQueuedRow: false });
  });
});

describeDb("B2: promotion and the second wake race on two connections", () => {
  function sessionDb(applicationName: string) {
    const separator = temp.connectionString.includes("?") ? "&" : "?";
    return createDb(`${temp.connectionString}${separator}application_name=${encodeURIComponent(applicationName)}`);
  }

  /** Polls pg_stat_activity until `count` foreign backends are blocked on a row lock of
   *  the issues table with a `for update` query (the AGENTS lock-contention contract). */
  async function waitForIssueLockWaiters(count: number) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const rows = await db.execute(sql`
        select pid, application_name, state, wait_event_type, query from pg_stat_activity
        where pid <> pg_backend_pid() and state = 'active'
          and query ilike '%from%issues%' and query like '%for update%'`);
      const waiters = (Array.isArray(rows) ? rows : []).filter((row) => row.wait_event_type === "Lock");
      if (waiters.length >= count) return waiters;
      if (Date.now() > deadline) {
        const all = await db.execute(sql`select pid, application_name, state, wait_event_type, left(query, 80) as query from pg_stat_activity where pid <> pg_backend_pid()`);
        throw new Error(`timed out waiting for ${count} issue-lock waiters; waiters=${JSON.stringify(waiters)}; activity=${JSON.stringify(all)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function raceScenario(fireWakeFirst: boolean) {
    const w = await seedWorld();
    const r0 = await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1",
      priorQaFindings: [{ id: "finding-1", summary: "tighten the summary", layer: "content" }] }));
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(1);
    await releaseIssue(w, r0, "succeeded", "in_progress");

    const wakeDb = sessionDb("b2-wake");
    const promoteDb = sessionDb("b2-promote");
    const holderDb = sessionDb("b2-holder");
    let releaseHolder: (() => void) | null = null;
    let holder: Promise<unknown> = Promise.resolve();
    try {
    // Deterministic ordering (review 2 note 7): a helper connection holds the issue row
    // FOR UPDATE (signalled once the lock is granted) while both operations are fired and
    // block; releasing it lets them race for the row lock.
    let holderReady!: () => void;
    const holderGate = new Promise<void>((resolve) => { releaseHolder = resolve; });
    const holderReadyGate = new Promise<void>((resolve) => { holderReady = resolve; });
    holder = holderDb.transaction(async (tx) => {
      await tx.execute(sql`select id from issues where id = ${w.issueId} and company_id = ${w.companyId} for update`);
      holderReady();
      await holderGate;
    });
    await holderReadyGate;
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    const errors: unknown[] = [];
    const track = <T>(p: Promise<T>) => p.catch((err) => { errors.push(err); return null; });
    const secondWake = () => track(enqueueHeartbeatWakeup(enqueueDeps(wakeDb), w.agentId,
      resumeWakeOptions(w, { source: "automation", triggerDetail: "reconciler", actor: "wake2" })));
    const promotion = () => track(promoteStoredDeferredWakes(promoteDb, {
      deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
      issueRunStartStatuses: [...ISSUE_RUN_START_STATUSES],
      enrichWakeContextSnapshot,
      resolveSessionBeforeForWakeup: async () => null,
    }, agent, 5, isWorkflowStepResumeWake));
    const firstOp = fireWakeFirst ? secondWake() : promotion();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const secondOp = fireWakeFirst ? promotion() : secondWake();
    // Both backends are blocked on the issues row lock with `for update` SQL as evidence.
    await waitForIssueLockWaiters(2);
    releaseHolder();
    const wakeOp = fireWakeFirst ? firstOp : secondOp;
    const promoteOp = fireWakeFirst ? secondOp : firstOp;
    const wakeResult = await wakeOp as Awaited<ReturnType<typeof enqueueHeartbeatWakeup>> | null;
    const promoted = await promoteOp as Array<typeof heartbeatRuns.$inferSelect> | null;
    await holder;
    expect(errors, "race errors").toEqual([]);
    // Whichever won the issue lock, exactly one generation-1 run exists afterwards.
    const runs = (await runsForIssue(w)).filter((run) => run.id !== r0);
    expect(runs).toHaveLength(1);
    expect(wakeResult).toMatchObject({ id: runs[0]!.id });
    const settled = await wakeRow(deferred[0]!.id);
    if (settled?.status === "coalesced") {
      // The wake won: it settled the deferred row and created the run.
      expect(settled).toMatchObject({ runId: runs[0]!.id, finishedAt: expect.any(Date) });
      expect(promoted).toEqual([]);
    } else {
      // The promotion won: the deferred row became the queued run and the wake merged
      // into it exactly as today (no second run).
      expect(settled).toMatchObject({ status: "queued", runId: runs[0]!.id });
      expect(promoted).toHaveLength(1);
      expect(promoted![0]).toMatchObject({ id: runs[0]!.id });
    }
    await holderDb.$client.end({ timeout: 5 });
    } finally {
      // Never leave the holder row lock or the race pools open into the next test.
      releaseHolder?.();
      await Promise.allSettled([holder]);
      await holderDb.$client.end({ timeout: 5 }).catch(() => undefined);
      await wakeDb.$client.end({ timeout: 5 }).catch(() => undefined);
      await promoteDb.$client.end({ timeout: 5 }).catch(() => undefined);
    }
    return { w };
  }

  it("wake fired first: exactly one generation-1 run", async () => { await raceScenario(true); });
  it("promotion fired first: exactly one generation-1 run", async () => { await raceScenario(false); });
});

describeDb("B3: wake generations of the deferred rows", () => {
  it("two generation-1 wakes before the release leave one deferred row and one start", async () => {
    const w = await seedWorld();
    const r0 = await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1b" }));
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(1); // equal G absorbs as today
    expect(await coalescedRows(w)).toHaveLength(0);
    await releaseIssue(w, r0, "succeeded", "in_progress");
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    const promoted = await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(promoted).toHaveLength(1); // one start
    expect((await runsForIssue(w)).filter((run) => run.id !== r0)).toHaveLength(1);
  });

  it("a generation-2 wake while a generation-1 row waits starts a generation-2 run and settles the row", async () => {
    const w = await seedWorld();
    const r0 = await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(1);
    await releaseIssue(w, r0, "succeeded", "in_progress");
    await reworkStep(w, 2); // the step generation advances once more
    const second = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake2" }));
    expect(second).toMatchObject({ issueId: w.issueId });
    const runs = (await runsForIssue(w)).filter((run) => run.id !== r0);
    expect(runs).toHaveLength(1);
    expect(await wakeRow(deferred[0]!.id)).toMatchObject({ status: "coalesced", runId: runs[0]!.id });
    const newWake = (await wakesForStep(w)).find((row) => row.requestedByActorId === "wake2");
    expect(newWake).toMatchObject({ status: "queued", workflowExecutionGeneration: 2, runId: runs[0]!.id });
    expect((await runRow(runs[0]!.id))!.wakeupRequestId).toBe(newWake!.id);
  });

  it("a generation-2 wake while the generation-0 run still runs settles the waiting generation-1 row and defers a new row", async () => {
    const w = await seedWorld();
    await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    const waiting = await deferredRows(w);
    expect(waiting).toHaveLength(1);
    await reworkStep(w, 2);
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake2" }));
    // The waiting generation-1 row is settled (rule 1: superseded), a new generation-2 row defers.
    expect(await wakeRow(waiting[0]!.id)).toMatchObject({ status: "completed", runId: null, finishedAt: expect.any(Date) });
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(1);
    expect(deferred[0]).toMatchObject({ workflowExecutionGeneration: 2, runId: null });
    expect((await runsForIssue(w)).filter((run) => run.status === "queued" || run.status === "running")).toHaveLength(1);
  });
});

describeDb("C2: keyed deferred rows keep main's absorption rules", () => {
  it("a bounded-key resume wake with a waiting plain row of the same step and generation keeps its own row and key", async () => {
    const w = await seedWorld();
    await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    const plain = await deferredRows(w);
    expect(plain).toHaveLength(1);
    expect(plain[0]!.idempotencyKey).toBeNull();

    // A bounded execution key (the DAG remediation refire's qa-remediation-refire:<run>:<step>)
    // never merges into a stored row on main (mergeableWakeupKeyCondition is false for the
    // whole bounded family): the wake keeps its own deferred row and its key, even with a
    // plain row of the same step and the same generation waiting behind the same active run.
    const boundedKey = `qa-remediation-refire:${w.workflowRunId}:${w.stepRunId}`;
    const second = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId,
      resumeWakeOptions(w, { source: "automation", triggerDetail: "reconciler", actor: "wake2", idempotencyKey: boundedKey }));
    expect(second).toBeNull();
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(2); // the plain row + the bounded-key row
    const boundedRow = deferred.find((row) => row.idempotencyKey === boundedKey);
    expect(boundedRow).toMatchObject({ runId: null, workflowExecutionGeneration: 1,
      requestKind: "workflow_resume", agentId: w.agentId, issueId: w.issueId });
    // The plain row is untouched: it did not absorb the bounded wake.
    const plainAfter = deferred.find((row) => row.idempotencyKey === null);
    expect(plainAfter!.id).toBe(plain[0]!.id);
    expect(plainAfter!.coalescedCount).toBe(0);
    expect(await coalescedRows(w)).toHaveLength(0);
  });

  it("an unkeyed resume wake of the same generation is absorbed by a waiting workflow-step-retry row: one deferred row, one start", async () => {
    const w = await seedWorld();
    const r0 = await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    // The retry dispatcher's waiting row: a deferred wake keyed workflow-step-retry:<step>:<n>.
    // That key family is mergeable on main (it is not a bounded execution key).
    const retryKey = `workflow-step-retry:${w.stepRunId}:1`;
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "retry1", idempotencyKey: retryKey }));
    const waiting = await deferredRows(w);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.idempotencyKey).toBe(retryKey);
    expect(waiting[0]!.coalescedCount).toBe(0);

    // A later unkeyed resume wake of the SAME generation is absorbed by that row, as on main:
    // exactly one deferred row waits (not a second row that could start a second run).
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake2" }));
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(1);
    expect(deferred[0]!.id).toBe(waiting[0]!.id);
    expect(deferred[0]!.idempotencyKey).toBe(retryKey);
    expect(deferred[0]!.coalescedCount).toBe(1);
    expect(await coalescedRows(w)).toHaveLength(0);

    // One start: after the release the promote sweep starts exactly one generation-1 run,
    // and a second sweep finds nothing left to start.
    await releaseIssue(w, r0, "succeeded", "in_progress");
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    const promoted = await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(promoted).toHaveLength(1);
    expect((await runsForIssue(w)).filter((run) => run.id !== r0)).toHaveLength(1);
    expect(await stepRow(w.stepRunId)).toMatchObject({ status: "running", executionGeneration: 1 });
    const again = await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(again).toEqual([]);
  });
});

describeDb("C: today's merge behaviour is unchanged", () => {
  it("equal generation merges into the running run as today", async () => {
    const w = await seedWorld();
    await reworkStep(w, 1);
    await seedRunningRun(w, { generation: 1, stepRunId: w.stepRunId });
    const result = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    expect(result?.id).toBeTruthy(); // coalesced: the existing run is returned
    const coalesced = await coalescedRows(w);
    expect(coalesced).toHaveLength(1);
    expect(coalesced[0]).toMatchObject({ runId: result!.id, reason: "issue_execution_same_name" });
    expect(await deferredRows(w)).toHaveLength(0);
  });

  it("a run generation higher than the wake merges as today", async () => {
    const w = await seedWorld();
    await reworkStep(w, 1);
    await seedRunningRun(w, { generation: 2, stepRunId: w.stepRunId });
    const result = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    expect(result?.id).toBeTruthy();
    expect(await coalescedRows(w)).toHaveLength(1);
    expect(await deferredRows(w)).toHaveLength(0);
  });

  it("a run with a null generation (queued-run columns) merges as today", async () => {
    const w = await seedWorld();
    await reworkStep(w, 1);
    await seedRunningRun(w, {});
    const result = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    expect(result?.id).toBeTruthy();
    expect(await coalescedRows(w)).toHaveLength(1);
    expect(await deferredRows(w)).toHaveLength(0);
  });

  it("a wake without a step binding (no generation) merges as today", async () => {
    const w = await seedWorld();
    await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    const result = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: w.issueId, mutation: "create" },
      contextSnapshot: { issueId: w.issueId, missionId: w.missionId },
      requestedByActorType: "system", requestedByActorId: "assigned",
    });
    expect(result?.id).toBeTruthy();
    expect(await coalescedWakesForIssue(w)).toHaveLength(1);
  });

  it("a wake for another step than the running run names merges as today", async () => {
    const w = await seedWorld();
    const otherStepId = randomUUID();
    await db.insert(workflowStepRuns).values({ id: otherStepId, workflowRunId: w.workflowRunId,
      stepId: "other", issueId: w.issueId, status: "pending", executionGeneration: 1, startedAt: minutesAgo(1) });
    await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    const result = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId,
      resumeWakeOptions(w, { actor: "wake-other", stepRunId: otherStepId }));
    expect(result?.id).toBeTruthy();
    expect((await wakesForStep(w, otherStepId)).filter((row) => row.status === "coalesced")).toHaveLength(1);
    expect(await deferredRows(w)).toHaveLength(0);
    expect((await wakesForStep(w, otherStepId)).filter((row) => row.status === "deferred_issue_execution")).toHaveLength(0);
  });

  it("a comment wake of the same running run queues a deferred follow-up as today", async () => {
    const w = await seedWorld();
    await reworkStep(w, 1);
    await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    const result = await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId,
      resumeWakeOptions(w, { actor: "commenter", commentId: randomUUID() }));
    expect(result).toBeNull();
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(1);
    expect(await coalescedRows(w)).toHaveLength(0);
  });
});

describeDb("D: terminal old runs", () => {
  it("failed: the promote sweep starts the deferred wake exactly once and the step runs", async () => {
    const w = await seedWorld();
    const r0 = await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    expect(await deferredRows(w)).toHaveLength(1);
    await releaseIssue(w, r0, "failed", "todo");
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    const first = await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(first).toHaveLength(1);
    expect(await stepRow(w.stepRunId)).toMatchObject({ status: "running", executionGeneration: 1 });
    const again = await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(again).toEqual([]);
    expect((await runsForIssue(w)).filter((run) => run.id !== r0)).toHaveLength(1);
  });

  it("cancelled run and cancelled issue: the sweep refuses the deferred wake with a recorded reason and nothing starts", async () => {
    const w = await seedWorld();
    const r0 = await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    const deferred = await deferredRows(w);
    expect(deferred).toHaveLength(1);
    await releaseIssue(w, r0, "cancelled", "cancelled");
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    const promoted = await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(promoted).toEqual([]);
    // The existing rule that owns the step: promoteStoredDeferredWakes' terminal-issue
    // refusal (issueRunStartStatuses + allowDone), recorded on the wake row.
    expect(await wakeRow(deferred[0]!.id)).toMatchObject({ status: "failed",
      error: expect.stringContaining("Deferred wake rejected: issue terminal (status=cancelled)") });
    expect((await runsForIssue(w)).filter((run) => run.id !== r0)).toHaveLength(0);
    // The reconciler's own rule (issue status must be todo) also does not wake a cancelled issue.
    const results = await reconcileRunnableWorkflowStepWakeups(db);
    expect(results.every((row) => row.action !== "recovered")).toBe(true);
    expect((await runsForIssue(w)).filter((run) => run.id !== r0)).toHaveLength(0);
  });

  it("process lost: the orphan sweep releases the issue, then the promote sweep starts the deferred wake once", async () => {
    const w = await seedWorld();
    const r0 = await seedRunningRun(w, { generation: 0, stepRunId: w.stepRunId });
    await reworkStep(w, 1);
    await enqueueHeartbeatWakeup(enqueueDeps(), w.agentId, resumeWakeOptions(w, { actor: "wake1" }));
    expect(await deferredRows(w)).toHaveLength(1);
    // The run was lost: terminal with an old finishedAt but the issue checkout is still held.
    await db.update(heartbeatRuns).set({ status: "failed", error: "process lost",
      finishedAt: minutesAgo(10) }).where(eq(heartbeatRuns.id, r0));
    const swept = await sweepOrphanedLocks(db, { now: new Date(), graceMs: 120_000 });
    expect(swept.releasedIssues.map((row) => row.issueId)).toContain(w.issueId);
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    const promoted = await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(promoted).toHaveLength(1);
    expect(await stepRow(w.stepRunId)).toMatchObject({ status: "running", executionGeneration: 1 });
    const again = await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
    expect(again).toEqual([]);
  });
});

function isNullSafeIssueNull() {
  return sql`${heartbeatRuns.issueId} is null`;
}
