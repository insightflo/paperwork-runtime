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
  issues, missions, workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { reconcileRunnableWorkflowStepWakeups } from "../services/workflow/runnable-step-wakeups-reconciler.js";
import { resetStepRunForRework } from "../services/workflow/control-flow/step-reset.js";
import { workProductService } from "../services/work-products.js";

// The only execution double: never start a CLI/provider.
const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
  runningProcesses: new Map(),
}));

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

/** The rejected producer's issue is reopened for the rework (status todo, no owner) —
 *  the state production showed at the moment the lost wake should have fired. */
async function reopenIssueForRework(w: World) {
  await db.update(issues).set({ status: "todo", executionRunId: null, checkoutRunId: null,
    executionAgentNameKey: null, executionLockedAt: null }).where(eq(issues.id, w.issueId));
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

      // Later ticks start nothing: exactly the two runs of this scenario remain.
      await reconcileRunnableWorkflowStepWakeups(db);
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
