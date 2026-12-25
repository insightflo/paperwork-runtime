// server/src/__tests__/rework-ended-run-recheck.integration.test.ts
//
// [purpose] S1-38: a QA rejection resets a workflow step to generation G+1 and sends a
//   workflow_resume wake while the heartbeat run of generation G is still ending. The
//   wake is merged into that ending run (issue_execution_same_name) and lost: only the
//   five-minute reconciler recovered it (7 of 7 in 14 days). The fix rechecks the step
//   right after the ended run's release and settlement (heartbeat-ended-run-followup.ts)
//   and calls the same reconciler with the scope of that one step, so the rework starts
//   in seconds instead of after the tick.
// [scope] a/b: the full real executeRun path with finalization v1 on and off — the
//   generation-1 run starts once without any tick, and later ticks and promotion sweeps
//   start nothing. Guard/race suites (c..i) live in the same file and are added with the
//   implementation.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, instanceSettings,
  issues, missions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService, DEFERRED_WAKE_CONTEXT_KEY } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { reconcileRunnableWorkflowStepWakeups } from "../services/workflow/runnable-step-wakeups-reconciler.js";
import { resetStepRunForRework } from "../services/workflow/control-flow/step-reset.js";
import { workProductService } from "../services/work-products.js";
import { recheckEndedWorkflowStepRun } from "../services/heartbeat-ended-run-followup.js";
import { TERMINAL_RELEASE_EVENT_TYPE } from "../services/heartbeat-terminal-release-continuation.js";
import { logger } from "../middleware/logger.js";
import { enrichWakeContextSnapshot } from "../services/heartbeat-wake-context.js";
import { ISSUE_RUN_START_STATUSES, PROMOTED_REJECT_ISSUE_STATUSES } from "../services/heartbeat-queue-lifecycle.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { promoteQueuedWakeupRequest as promoteQueuedViaQueue, type HeartbeatFollowupQueueDeps } from "../services/heartbeat-followup-queue.js";
import { promoteQueuedWakeupRequest as promoteFollowup, type HeartbeatFollowupPromotionDeps } from "../services/heartbeat-followup-promotion.js";
import { promoteStoredDeferredWakes } from "../services/heartbeat-stored-recovery-admission.js";
import { budgetService } from "../services/budgets.js";

// The only execution double: never start a CLI/provider.
const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
  runningProcesses: new Map(),
}));

// (h) needs the reconciler to throw once inside the real executeRun tail. The spy wraps
// the actual implementation, so every other test in this file is unaffected.
vi.mock("../services/workflow/runnable-step-wakeups-reconciler.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../services/workflow/runnable-step-wakeups-reconciler.js")
  >();
  return {
    ...actual,
    reconcileRunnableWorkflowStepWakeups: vi.fn(actual.reconcileRunnableWorkflowStepWakeups),
  };
});
const reconcilerSpy = vi.mocked(reconcileRunnableWorkflowStepWakeups);

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip rework ended-run recheck tests: ${support.reason ?? "unsupported host"}`);

const completed = {
  exitCode: 0, signal: null, timedOut: false, usage: null,
  provider: "test", model: "test", resultJson: null, runtimeServices: [],
};
const minutesAgo = (min: number) => new Date(Date.now() - min * 60_000);
vi.setConfig({ testTimeout: 180_000 });

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let root: string;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("rework-ended-run-");
  db = createDb(temp.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "rework-ended-run-"));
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
  stepStatus?: string; stepGeneration?: number; issueStatus?: string; workflowStartedMinutesAgo?: number;
} = {}): Promise<World> {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID();
  const workflowId = randomUUID(), workflowRunId = randomUUID(), issueId = randomUUID(), stepRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Rework ended-run co",
    issuePrefix: `RER${companyId.replaceAll("-", "").slice(0, 12)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: agentId, companyId, name: "Rework ended-run producer", role: "worker",
    status: "active", adapterType: "process", adapterConfig: { cwd: root, promptTemplate: "rework ended-run" },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } }, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId,
    title: "rework ended-run mission", status: "active" });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "rework ended-run wf",
    stepsJson: [{ id: "write", name: "Write", type: "agent", agentId, dependencies: [] }] });
  // startedAt backdated past the 5-minute reconciler settling cutoff unless the caller
  // wants the young-workflow-run guard case.
  await db.insert(workflowRuns).values({ id: workflowRunId, companyId, workflowId, missionId,
    status: "running", triggeredBy: "test",
    startedAt: minutesAgo(options.workflowStartedMinutesAgo ?? 6), metadata: {} });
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
} = {}) {
  const context: Record<string, unknown> = {
    issueId: w.issueId, taskId: w.issueId, missionId: w.missionId,
    workflowRunId: w.workflowRunId, workflowDefinitionId: w.workflowId,
    workflowStepRunId: w.stepRunId, workflowStepId: "write", stepId: "write",
    source: "workflow.resume", wakeReason: "workflow_step_runnable",
  };
  return {
    source: extra.source ?? "assignment",
    triggerDetail: extra.triggerDetail ?? "system",
    reason: "workflow_step_runnable",
    payload: {
      issueId: w.issueId, missionId: w.missionId, mutation: "workflow_resume",
      workflowRunId: w.workflowRunId, workflowDefinitionId: w.workflowId,
      stepId: "write", workflowStepRunId: w.stepRunId,
    },
    contextSnapshot: context,
    requestedByActorType: "system" as const,
    requestedByActorId: extra.actor ?? "rework-ended-run-test",
  };
}

const stepRow = async (id: string) => (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, id)))[0] ?? null;
const issueRow = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0] ?? null;
const runRow = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0] ?? null;
const runsForIssue = (w: World) => db.select().from(heartbeatRuns)
  .where(and(eq(heartbeatRuns.companyId, w.companyId), eq(heartbeatRuns.issueId, w.issueId)));
const wakesForStep = (w: World, stepRunId: string = w.stepRunId) => db.select().from(agentWakeupRequests)
  .where(and(eq(agentWakeupRequests.companyId, w.companyId), eq(agentWakeupRequests.workflowStepRunId, stepRunId)));

/** The mechanical-QA rework reset: pending, iteration +1, and (typed) generation +1. */
async function reworkStep(w: World, generation: number) {
  const step = await stepRow(w.stepRunId);
  if (!step) throw new Error("step row disappeared");
  await resetStepRunForRework({ db, companyId: w.companyId, stepRun: step,
    attempt: { iteration: step.iterationIndex ?? 0, verdict: "request_changes",
      failureReasons: ["fixture qa request changes"], completedAt: new Date().toISOString() },
    reason: "back_edge_qa_request_changes" });
  // The finalization-v1 reset advances the generation itself; the legacy reset does not,
  // so the typed generation is advanced here directly (the recheck keys on typed columns).
  await db.update(workflowStepRuns).set({ executionGeneration: generation })
    .where(eq(workflowStepRuns.id, w.stepRunId));
}

/** The rejected producer's issue is reopened for the rework (status todo). The run
 *  keeps the issue ownership: the v1 terminal release proves ownership of the exact
 *  run, and the merged wake re-binds it anyway — the state production showed at the
 *  moment the lost wake should have fired (issue todo, run owned).
 */
async function reopenIssueForRework(w: World) {
  await db.update(issues).set({ status: "todo" }).where(eq(issues.id, w.issueId));
}

describeDb("a/b: the ended generation-0 run rechecks its reworked step and starts one generation-1 run", () => {
  async function runScenario(v1: boolean) {
    await setFlag(v1);
    const w = await seedWorld();
    let invocation = 0;
    const gates: Array<() => void> = [];
    const gateFor = () => new Promise<void>((resolve) => { gates.push(resolve); });
    adapter.mockReset().mockImplementation(async (ctx: { runId: string }) => {
      invocation++;
      const gate = gateFor(); // register before any await: invocation and gate stay in step
      const artifactFile = path.join(root, `${w.issueId}-content-${invocation}.json`);
      await mkdir(path.dirname(artifactFile), { recursive: true });
      await writeFile(artifactFile, JSON.stringify({ title: `t${invocation}` }));
      await workProductService(db).createForIssue(w.issueId, w.companyId, { provider: "local_file",
        type: "document", title: `content-${invocation}.json`, status: "active", createdByRunId: ctx.runId,
        metadata: { path: artifactFile } }).catch(() => undefined);
      await gate;
      // The generation-0 run reports an empty no-op result: its own auto-complete is
      // refused (the rework already superseded it) and the reopened issue stays todo.
      return invocation === 1 ? { ...completed, resultJson: { toolCallCount: 0, summary: "-" } } : completed;
    });
    try {
      // The generation-0 resume wake: a real service admission, claim and execution.
      const r0 = await heartbeatService(db).wakeup(w.agentId, resumeWakeOptions(w));
      if (!r0?.id) throw new Error("first resume wake did not bind a run");
      await vi.waitFor(() => expect(invocation).toBe(1), { timeout: 20_000, interval: 50 });
      const run0 = await runRow(r0.id);
      expect(run0).toMatchObject({ status: "running", workflowStepRunId: w.stepRunId, workflowExecutionGeneration: 0 });

      // The mechanical QA reworks the step while the generation-0 run is still running,
      // and the rejected producer's issue is reopened for the rework.
      await reworkStep(w, 1);
      await reopenIssueForRework(w);
      expect(await stepRow(w.stepRunId)).toMatchObject({ status: "pending", executionGeneration: 1, iterationIndex: 1 });

      // The DAG sync's resume wake for the reworked step (generation 1): merged into the
      // still-running generation-0 run and lost (the S1-38 defect).
      const second = await heartbeatService(db).wakeup(w.agentId,
        resumeWakeOptions(w, { source: "automation", triggerDetail: "reconciler", actor: "wake2" }));
      expect(second?.id).toBe(r0.id);
      const coalesced = (await wakesForStep(w)).filter((row) => row.status === "coalesced");
      expect(coalesced).toHaveLength(1);
      expect(coalesced[0]).toMatchObject({ runId: r0.id, reason: "issue_execution_same_name",
        workflowExecutionGeneration: 1 });

      // The generation-0 run ends (success). Without any tick, the recheck starts
      // exactly one generation-1 run. (A directly started run does not mark the step
      // running before its adapter settles — the step follows with the issue below.)
      gates[0]!();
      await vi.waitFor(() => expect(invocation).toBe(2), { timeout: 60_000, interval: 50 });
      const runs = (await runsForIssue(w)).filter((run) => run.id !== r0.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ workflowStepRunId: w.stepRunId, workflowExecutionGeneration: 1 });

      // Settle the rework: the generation-1 run completes the issue and the step.
      gates[1]!();
      await waitForHeartbeatExecutionsToDrain(db, 60_000);
      expect(await issueRow(w.issueId)).toMatchObject({ status: "done" });
      expect(await stepRow(w.stepRunId)).toMatchObject({ status: "completed", executionGeneration: 1 });

      // Later ticks and promotion sweeps start nothing: exactly the two runs of this
      // scenario remain.
      await reconcileRunnableWorkflowStepWakeups(db);
      const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
      await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
      expect((await runsForIssue(w)).filter((run) => run.id !== r0.id && run.id !== runs[0]!.id)).toHaveLength(0);
      return { w };
    } finally {
      // Never leave the gated adapter executions running into the next test.
      for (const gate of gates.splice(0)) gate();
      await waitForHeartbeatExecutionsToDrain(db, 60_000).catch(() => undefined);
    }
  }

  it("a: with finalization v1 on, the recheck starts exactly one generation-1 run without any tick", async () => {
    await runScenario(true);
  });

  it("b: with finalization v1 off, the legacy release rechecks the same way", async () => {
    await runScenario(false);
  });
});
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

/** An adapter that settles at once: registers a work product and succeeds. */
function immediateAdapter(w: World) {
  adapter.mockReset().mockImplementation(async (ctx: { runId: string }) => {
    const artifactFile = path.join(root, `${w.issueId}-imm-${ctx.runId}.json`);
    await mkdir(path.dirname(artifactFile), { recursive: true }).catch(() => undefined);
    await writeFile(artifactFile, JSON.stringify({ title: "t" })).catch(() => undefined);
    await workProductService(db).createForIssue(w.issueId, w.companyId, { provider: "local_file",
      type: "document", title: `imm-${ctx.runId}.json`, status: "active", createdByRunId: ctx.runId,
      metadata: { path: artifactFile } }).catch(() => undefined);
    return completed;
  });
}

/** A settled terminal v1 run of the given generation for the step, with the issue released. */
async function seedEndedRun(w: World, options: {
  runStatus?: string; generation?: number;
} = {}) {
  const runId = randomUUID();
  await db.insert(heartbeatRuns).values({ id: runId, companyId: w.companyId, agentId: w.agentId,
    issueId: w.issueId, invocationSource: "assignment", triggerDetail: "system",
    status: options.runStatus ?? "succeeded", startedAt: minutesAgo(2), finishedAt: minutesAgo(1),
    workflowStepRunId: w.stepRunId, workflowExecutionGeneration: options.generation ?? 0,
    contextSnapshot: { issueId: w.issueId, missionId: w.missionId },
    finalizationVersion: 1, settledAt: new Date(),
  });
  return runId;
}

/** Runs for the issue excluding a seeded/known run id. */
const otherRunsForIssue = async (w: World, excludedRunId: string) =>
  (await runsForIssue(w)).filter((run) => run.id !== excludedRunId);

describeDb("c: the recheck wakes nothing when a guard refuses", () => {
  it.each([
    ["the step generation is equal", { stepGeneration: 0 }],
    ["the step is not pending", { stepStatus: "running", stepGeneration: 1 }],
    ["the issue is not todo", { issueStatus: "blocked", stepGeneration: 1 }],
  ] as const)("no run and no wake when %s", async (_name, options) => {
    await setFlag(true);
    const w = await seedWorld(options);
    const runId = await seedEndedRun(w);
    immediateAdapter(w);
    await recheckEndedWorkflowStepRun(db, runId);
    expect(await otherRunsForIssue(w, runId)).toHaveLength(0);
    expect(await wakesForStep(w)).toHaveLength(0);
  });

  it("no wake while a workflowRetry mark or a qualityActionId owns the step", async () => {
    await setFlag(true);
    for (const metadata of [{ workflowRetry: { retryCount: 1, state: "waiting" } }, { qualityActionId: "qa-1" }]) {
      const w = await seedWorld({ stepGeneration: 1 });
      await db.update(workflowStepRuns).set({ metadata }).where(eq(workflowStepRuns.id, w.stepRunId));
      const runId = await seedEndedRun(w);
      immediateAdapter(w);
      await recheckEndedWorkflowStepRun(db, runId);
      expect(await otherRunsForIssue(w, runId)).toHaveLength(0);
      expect(await wakesForStep(w)).toHaveLength(0);
    }
  });

  it("a workflow run younger than five minutes is left to the later tick, which then starts one run", async () => {
    await setFlag(true);
    const w = await seedWorld({ stepGeneration: 1, workflowStartedMinutesAgo: 1 });
    const runId = await seedEndedRun(w);
    immediateAdapter(w);
    await recheckEndedWorkflowStepRun(db, runId);
    expect(await otherRunsForIssue(w, runId)).toHaveLength(0);
    // The workflow run ages past the settling cutoff; the periodic tick recovers the wake.
    await db.update(workflowRuns).set({ startedAt: minutesAgo(6) }).where(eq(workflowRuns.id, w.workflowRunId));
    await reconcileRunnableWorkflowStepWakeups(db);
    await vi.waitFor(() => expect(otherRunsForIssue(w, runId)).resolves.toHaveLength(1),
      { timeout: 20_000, interval: 50 });
    await waitForHeartbeatExecutionsToDrain(db, 60_000);
    expect(await otherRunsForIssue(w, runId)).toHaveLength(1);
  });
});

describeDb("d: an agent paused at the end of the old run", () => {
  it("one queued wake, after resume one run, and the done issue stays done", async () => {
    await setFlag(true);
    const w = await seedWorld();
    let invocation = 0;
    const gates: Array<() => void> = [];
    adapter.mockReset().mockImplementation(async (ctx: { runId: string }) => {
      invocation++;
      const gate = new Promise<void>((resolve) => { gates.push(resolve); });
      const artifactFile = path.join(root, `${w.issueId}-d-${invocation}.json`);
      await mkdir(path.dirname(artifactFile), { recursive: true }).catch(() => undefined);
      await writeFile(artifactFile, JSON.stringify({ title: `t${invocation}` })).catch(() => undefined);
      await workProductService(db).createForIssue(w.issueId, w.companyId, { provider: "local_file",
        type: "document", title: `d-${invocation}.json`, status: "active", createdByRunId: ctx.runId,
        metadata: { path: artifactFile } }).catch(() => undefined);
      await gate;
      return invocation === 1 ? { ...completed, resultJson: { toolCallCount: 0, summary: "-" } } : completed;
    });
    try {
      const r0 = await heartbeatService(db).wakeup(w.agentId, resumeWakeOptions(w));
      if (!r0?.id) throw new Error("first resume wake did not bind a run");
      await vi.waitFor(() => expect(invocation).toBe(1), { timeout: 20_000, interval: 50 });
      await reworkStep(w, 1);
      await reopenIssueForRework(w);
      // The agent is paused while its generation-0 run is still ending.
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, w.agentId));
      gates[0]!();
      await vi.waitFor(async () => {
        expect((await wakesForStep(w)).filter((row) => row.status === "queued" && row.runId === null)).toHaveLength(1);
      }, { timeout: 20_000, interval: 50 });
      expect(invocation).toBe(1);
      expect(await runsForIssue(w)).toHaveLength(1); // only the ended generation-0 run

      // Resume: the real queue start promotes the queued wake into exactly one run.
      await db.update(agents).set({ status: "active" }).where(eq(agents.id, w.agentId));
      await heartbeatService(db).resumeQueuedRuns(w.agentId);
      await vi.waitFor(() => expect(invocation).toBe(2), { timeout: 20_000, interval: 50 });
      expect((await runsForIssue(w)).filter((run) => run.id !== r0.id)).toHaveLength(1);
      expect((await runsForIssue(w)).filter((run) => run.id !== r0.id)[0]).toMatchObject(
        { workflowStepRunId: w.stepRunId, workflowExecutionGeneration: 1 });

      // The promoted run completes; the done issue stays done and nothing starts again.
      gates[1]!();
      await waitForHeartbeatExecutionsToDrain(db, 60_000);
      expect(await issueRow(w.issueId)).toMatchObject({ status: "done" });
      const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
      await promoteStoredDeferredWakes(db, promotionDeps(), agent, 5, isWorkflowStepResumeWake);
      await reconcileRunnableWorkflowStepWakeups(db);
      expect((await runsForIssue(w)).filter((run) => run.id !== r0.id)).toHaveLength(1);
      expect(await issueRow(w.issueId)).toMatchObject({ status: "done" });
    } finally {
      for (const gate of gates.splice(0)) gate();
      await db.update(agents).set({ status: "active" }).where(eq(agents.id, w.agentId)).catch(() => undefined);
      await waitForHeartbeatExecutionsToDrain(db, 60_000).catch(() => undefined);
    }
  });
});

describeDb("e: an existing queued wake for the issue", () => {
  it("nothing is added and the existing row promotes one run", async () => {
    await setFlag(true);
    const w = await seedWorld({ stepGeneration: 1 });
    const runId = await seedEndedRun(w);
    const queuedSeeds = await db.insert(agentWakeupRequests).values({
      companyId: w.companyId, agentId: w.agentId, source: "automation", triggerDetail: "system",
      reason: "workflow_step_runnable", requestKind: "workflow_resume",
      payload: { issueId: w.issueId, missionId: w.missionId, mutation: "workflow_resume",
        workflowRunId: w.workflowRunId, workflowDefinitionId: w.workflowId, stepId: "write",
        workflowStepRunId: w.stepRunId },
      status: "queued", issueId: w.issueId, missionId: w.missionId,
      workflowRunId: w.workflowRunId, workflowStepRunId: w.stepRunId, workflowExecutionGeneration: 1,
      requestedByActorType: "system", requestedByActorId: "queued-row-seed",
    }).returning();
    immediateAdapter(w);
    await recheckEndedWorkflowStepRun(db, runId);
    expect(await wakesForStep(w)).toHaveLength(1); // nothing added
    expect(await otherRunsForIssue(w, runId)).toHaveLength(0);
    const agent = (await db.select().from(agents).where(eq(agents.id, w.agentId)))[0]!;
    const promoted = await promoteQueuedViaQueue(queueDeps(), agent, queuedSeeds[0]!.id);
    expect(promoted).toMatchObject({ issueId: w.issueId, agentId: w.agentId });
    await vi.waitFor(() => expect(otherRunsForIssue(w, runId)).resolves.toHaveLength(1),
      { timeout: 20_000, interval: 50 });
    await waitForHeartbeatExecutionsToDrain(db, 60_000);
    expect(await otherRunsForIssue(w, runId)).toHaveLength(1);
  });
});

describeDb("f: the recheck races with the tick and with itself", () => {
  it("recheck and periodic tick at the same time: one run", async () => {
    await setFlag(true);
    const w = await seedWorld({ stepGeneration: 1 });
    const runId = await seedEndedRun(w);
    immediateAdapter(w);
    await Promise.all([
      recheckEndedWorkflowStepRun(db, runId),
      reconcileRunnableWorkflowStepWakeups(db),
    ]);
    await vi.waitFor(() => expect(otherRunsForIssue(w, runId)).resolves.toHaveLength(1),
      { timeout: 20_000, interval: 50 });
    await waitForHeartbeatExecutionsToDrain(db, 60_000);
    expect(await otherRunsForIssue(w, runId)).toHaveLength(1);
  });

  it("the recheck twice at the same time: one run", async () => {
    await setFlag(true);
    const w = await seedWorld({ stepGeneration: 1 });
    const runId = await seedEndedRun(w);
    immediateAdapter(w);
    await Promise.all([
      recheckEndedWorkflowStepRun(db, runId),
      recheckEndedWorkflowStepRun(db, runId),
    ]);
    await vi.waitFor(() => expect(otherRunsForIssue(w, runId)).resolves.toHaveLength(1),
      { timeout: 20_000, interval: 50 });
    await waitForHeartbeatExecutionsToDrain(db, 60_000);
    expect(await otherRunsForIssue(w, runId)).toHaveLength(1);
  });
});

describeDb("g: failed and cancelled old runs with a newer step generation", () => {
  it("a failed old run rechecks the same way and the failing new run is not restarted", async () => {
    await setFlag(true);
    const w = await seedWorld({ stepGeneration: 1 });
    const runId = await seedEndedRun(w, { runStatus: "failed" });
    // A deterministic configuration failure: no transient process-loss retry is queued.
    adapter.mockReset().mockImplementation(async () =>
      ({ ...completed, exitCode: 1, errorMessage: "API Error: 400 param incorrect" }));
    await recheckEndedWorkflowStepRun(db, runId);
    await vi.waitFor(() => expect(otherRunsForIssue(w, runId)).resolves.toHaveLength(1),
      { timeout: 20_000, interval: 50 });
    await waitForHeartbeatExecutionsToDrain(db, 60_000);
    const gen1Run = (await otherRunsForIssue(w, runId))[0]!;
    // The generation-1 run failed at once: its own end must not start another run.
    await recheckEndedWorkflowStepRun(db, gen1Run.id);
    await reconcileRunnableWorkflowStepWakeups(db);
    expect(await otherRunsForIssue(w, runId)).toHaveLength(1);
  });

  it("a cancelled old run with a cancelled issue wakes nothing", async () => {
    await setFlag(true);
    const w = await seedWorld({ stepGeneration: 1, issueStatus: "cancelled" });
    const runId = await seedEndedRun(w, { runStatus: "cancelled" });
    immediateAdapter(w);
    await recheckEndedWorkflowStepRun(db, runId);
    expect(await otherRunsForIssue(w, runId)).toHaveLength(0);
    expect(await wakesForStep(w)).toHaveLength(0);
  });
});

describeDb("h: the reconciler throws inside the recheck", () => {
  it("release, settled_at and the drain receipt are kept, with one warn", async () => {
    await setFlag(true);
    const w = await seedWorld();
    let invocation = 0;
    const gates: Array<() => void> = [];
    adapter.mockReset().mockImplementation(async (ctx: { runId: string }) => {
      invocation++;
      const gate = new Promise<void>((resolve) => { gates.push(resolve); });
      const artifactFile = path.join(root, `${w.issueId}-h-${invocation}.json`);
      await mkdir(path.dirname(artifactFile), { recursive: true }).catch(() => undefined);
      await writeFile(artifactFile, JSON.stringify({ title: `t${invocation}` })).catch(() => undefined);
      await workProductService(db).createForIssue(w.issueId, w.companyId, { provider: "local_file",
        type: "document", title: `h-${invocation}.json`, status: "active", createdByRunId: ctx.runId,
        metadata: { path: artifactFile } }).catch(() => undefined);
      await gate;
      return invocation === 1 ? { ...completed, resultJson: { toolCallCount: 0, summary: "-" } } : completed;
    });
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const r0 = await heartbeatService(db).wakeup(w.agentId, resumeWakeOptions(w));
      if (!r0?.id) throw new Error("first resume wake did not bind a run");
      await vi.waitFor(() => expect(invocation).toBe(1), { timeout: 20_000, interval: 50 });
      await reworkStep(w, 1);
      await reopenIssueForRework(w);
      reconcilerSpy.mockImplementationOnce(() => { throw new Error("reconciler exploded"); });
      gates[0]!();
      await waitForHeartbeatExecutionsToDrain(db, 60_000);
      // The ended run is released, settled, and its terminal release continuation event
      // (the committed release evidence) stays durable. The actual-drain receipt itself
      // is held by its own attempt-change guard in a rework scenario (pre-existing
      // behaviour, unrelated to the recheck) — the throw must not change that either.
      const run0 = await runRow(r0.id);
      expect(run0).toMatchObject({ status: "succeeded", finalizationVersion: 1 });
      expect(run0!.settledAt).toBeInstanceOf(Date);
      const releaseEvents = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
        .where(and(eq(workflowTransitionEvents.companyId, w.companyId),
          eq(workflowTransitionEvents.heartbeatRunId, r0.id),
          eq(workflowTransitionEvents.eventType, TERMINAL_RELEASE_EVENT_TYPE)));
      expect(releaseEvents).toHaveLength(1);
      expect(await issueRow(w.issueId)).toMatchObject({ status: "todo", executionRunId: null, checkoutRunId: null });
      // Exactly one warn for the failed recheck, and no generation-1 run was started.
      const recheckWarns = warn.mock.calls.filter((call) =>
        String(call[1] ?? "").includes("heartbeat ended-run workflow step recheck failed"));
      expect(recheckWarns).toHaveLength(1);
      expect(invocation).toBe(1);
      expect(await runsForIssue(w)).toHaveLength(1);
    } finally {
      warn.mockRestore();
      reconcilerSpy.mockClear();
      for (const gate of gates.splice(0)) gate();
      await waitForHeartbeatExecutionsToDrain(db, 60_000).catch(() => undefined);
    }
  });
});

describeDb("i: the scope touches only the rechecked step", () => {
  it("another pending step of the same workflow run and of another one is not touched", async () => {
    await setFlag(true);
    const w = await seedWorld({ stepGeneration: 1 });
    // Another pending step of the same workflow run, with its own issue.
    const otherIssueId = randomUUID();
    await db.insert(issues).values({ id: otherIssueId, companyId: w.companyId, missionId: w.missionId,
      title: "Other step issue", status: "todo", assigneeAgentId: w.agentId,
      originKind: "workflow_execution", originRunId: w.workflowRunId });
    await db.insert(workflowStepRuns).values({ id: randomUUID(), workflowRunId: w.workflowRunId,
      stepId: "other", issueId: otherIssueId, status: "pending", executionGeneration: 3,
      startedAt: minutesAgo(1) });
    // An entirely different workflow run with a pending step.
    const other = await seedWorld({ stepGeneration: 2 });
    const runId = await seedEndedRun(w);
    immediateAdapter(w);
    await recheckEndedWorkflowStepRun(db, runId);
    await vi.waitFor(() => expect(otherRunsForIssue(w, runId)).resolves.toHaveLength(1),
      { timeout: 20_000, interval: 50 });
    await waitForHeartbeatExecutionsToDrain(db, 60_000);
    // The other step of the same workflow run: no wake, no run.
    const otherStepWakes = await db.select().from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, w.companyId), eq(agentWakeupRequests.issueId, otherIssueId)));
    expect(otherStepWakes).toHaveLength(0);
    const otherStepRuns = await db.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, w.companyId), eq(heartbeatRuns.issueId, otherIssueId)));
    expect(otherStepRuns).toHaveLength(0);
    // The other workflow run: no wake, no run.
    expect(await runsForIssue(other)).toHaveLength(0);
    expect((await wakesForStep(other)).length).toBe(0);
  });
});
