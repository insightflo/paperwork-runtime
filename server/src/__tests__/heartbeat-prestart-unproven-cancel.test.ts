/**
 * Pre-start unproven workflow cancel (never started, startedAt === null): the issue keeps its
 * pre-run status, only the run's locks are cleared, and no auto-block / oversight comment is posted.
 * Real embedded PostgreSQL; pre-start cases go through the real claim refusal -> cancel -> release
 * path (resumeQueuedRuns); only the adapter registry is doubled (never executed).
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agentWakeupRequests, agents, companies, createDb, heartbeatRuns, instanceSettings, issueComments, issues,
  workflowDefinitions, workflowRuns, workflowStepRuns } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";
import { insertWorkflowWakeRequest } from "../services/heartbeat-workflow-wake.js";
import {
  isPrestartUnprovenWorkflowCancel,
  releasePrestartUnprovenCancelIssue,
  UNPROVEN_WORKFLOW_ATTEMPT_CODE,
} from "../services/heartbeat-prestart-cancel-release.js";

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: vi.fn() })),
  runningProcesses: new Map(),
}));

const support = await getEmbeddedPostgresTestSupport();
const describePg = support.supported ? describe : describe.skip;

describePg("pre-start unproven workflow cancel release (real PG)", () => {
  let db!: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("prestart-cancel-");
    db = createDb(temp.connectionString);
    await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

  async function seed(opts: { previous: string | null; started?: boolean; error?: string }) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Prestart", issuePrefix: companyId.slice(0, 8) });
    const [agent] = await db.insert(agents).values({ companyId, name: "Writer", status: "paused",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {} }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "cancelled",
      startedAt: opts.started ? new Date(Date.now() - 1000) : null, finishedAt: new Date(),
      error: opts.error ?? UNPROVEN_WORKFLOW_ATTEMPT_CODE, errorCode: "cancelled" }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Pre-start", status: "in_progress",
      assigneeAgentId: agent.id, executionRunId: run.id, checkoutRunId: run.id,
      executionAgentNameKey: "writer", executionLockedAt: new Date() }).returning();
    if (opts.previous) {
      await db.insert(activityLog).values({ companyId, actorType: "system", actorId: "heartbeat",
        action: "issue.execution_started", entityType: "issue", entityId: issue.id, agentId: agent.id,
        runId: run.id, details: { previousStatus: opts.previous, nextStatus: "in_progress" } });
    }
    return { companyId, agent, run, issue };
  }

  /** Queued noncanonical workflow wake at retryCount=2: the real claim rejects it as unproven pre-start. */
  async function seedQueuedUnproven(previous: string | null) {
    const companyId = randomUUID(), workflowId = randomUUID(), workflowRunId = randomUUID(), stepRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Prestart Q", issuePrefix: companyId.slice(0, 8) });
    const [agent] = await db.insert(agents).values({ companyId, name: "Writer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } }).returning();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Resume",
      stepsJson: [{ id: "write", name: "Write", type: "agent", agentId: agent.id, dependencies: [] }] });
    await db.insert(workflowRuns).values({ id: workflowRunId, companyId, workflowId, status: "running", triggeredBy: "test" });
    const [issue] = await db.insert(issues).values({ companyId, title: "Pre-start", status: "todo", assigneeAgentId: agent.id,
      originKind: "workflow_execution", originRunId: workflowRunId }).returning();
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: "write", issueId: issue.id, status: "running",
      startedAt: new Date(Date.now() - 1000), retryCount: 2, executionGeneration: 7, iterationIndex: 0 });
    const [wake] = await insertWorkflowWakeRequest(db, { companyId, agentId: agent.id, issueId: issue.id, workflowRunId,
      workflowStepRunId: stepRunId, workflowExecutionGeneration: 7, source: "automation", triggerDetail: null, reason: null,
      requestKind: null, requestedByActorType: "system", requestedByActorId: "workflow:other", idempotencyKey: null, status: "queued",
      payload: { issueId: issue.id, mutation: "workflow_resume", workflowRunId, workflowStepRunId: stepRunId } });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, issueId: issue.id, status: "queued",
      wakeupRequestId: wake!.id }).returning();
    // Same state startLinkedIssue leaves behind: in_progress + both locks + issue.execution_started(previousStatus).
    await db.update(issues).set({ status: "in_progress", executionRunId: run.id, checkoutRunId: run.id,
      executionAgentNameKey: "writer", executionLockedAt: new Date() }).where(eq(issues.id, issue.id));
    if (previous) await db.insert(activityLog).values({ companyId, actorType: "system", actorId: "heartbeat",
      action: "issue.execution_started", entityType: "issue", entityId: issue.id, agentId: agent.id, runId: run.id,
      details: { previousStatus: previous, nextStatus: "in_progress" } });
    return { agent, run, issue };
  }
  async function cancelViaClaimRefusal(f: Awaited<ReturnType<typeof seedQueuedUnproven>>) {
    await db.update(agentWakeupRequests).set({ runId: f.run.id }).where(eq(agentWakeupRequests.id, f.run.wakeupRequestId!));
    await heartbeatService(db).resumeQueuedRuns(f.agent.id);
    const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(cancelled).toMatchObject({ status: "cancelled", startedAt: null, error: UNPROVEN_WORKFLOW_ATTEMPT_CODE });
  }

  const readIssue = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
  const comments = (id: string) => db.select().from(issueComments).where(eq(issueComments.issueId, id));
  const audits = (id: string, action: string) => db.select().from(activityLog)
    .where(and(eq(activityLog.entityId, id), eq(activityLog.action, action)));

  it.each(["todo", "blocked", "done"])("(a-c) restores %s verbatim, clears locks, one audit row, no comments", async (previous) => {
    const f = await seedQueuedUnproven(previous);
    await cancelViaClaimRefusal(f);
    const after = await readIssue(f.issue.id);
    expect(after).toMatchObject({ status: previous, executionRunId: null, checkoutRunId: null,
      executionAgentNameKey: null, executionLockedAt: null });
    expect(await comments(f.issue.id)).toHaveLength(0);
    expect(await audits(f.issue.id, "issue.run_failure_auto_blocked")).toHaveLength(0);
    const released = await audits(f.issue.id, "issue.prestart_cancel_lock_released");
    expect(released).toHaveLength(1);
    expect(released[0]!.details).toMatchObject({ previousStatus: "in_progress", nextStatus: previous, restoredFromActivityLog: true });
  });

  it("(d) without an execution_started row clears locks and never synthesizes todo", async () => {
    const f = await seedQueuedUnproven(null);
    await cancelViaClaimRefusal(f);
    expect(await readIssue(f.issue.id)).toMatchObject({ status: "in_progress", executionRunId: null, checkoutRunId: null });
    expect(await comments(f.issue.id)).toHaveLength(0);
    const [row] = await audits(f.issue.id, "issue.prestart_cancel_lock_released");
    expect(row!.details).toMatchObject({ nextStatus: "in_progress", restoredFromActivityLog: false });
  });

  it("(d2) ignores an invalid recorded previousStatus", async () => {
    const f = await seedQueuedUnproven("not_a_status");
    await cancelViaClaimRefusal(f);
    expect(await readIssue(f.issue.id)).toMatchObject({ status: "in_progress", executionRunId: null });
  });

  it("(e) leaves a newer run's lock untouched and double release audits once", async () => {
    const f = await seed({ previous: "todo" });
    const [newer] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agent.id, status: "running",
      startedAt: new Date() }).returning();
    await db.update(issues).set({ executionRunId: newer.id, checkoutRunId: newer.id }).where(eq(issues.id, f.issue.id));
    const stale = await db.transaction((tx) => releasePrestartUnprovenCancelIssue(tx, { issue: f.issue, run: f.run }));
    expect(stale).toEqual({ released: false, restoredStatus: null });
    expect(await readIssue(f.issue.id)).toMatchObject({ status: "in_progress", executionRunId: newer.id, checkoutRunId: newer.id });
    expect(await audits(f.issue.id, "issue.prestart_cancel_lock_released")).toHaveLength(0);

    await db.update(issues).set({ executionRunId: f.run.id, checkoutRunId: f.run.id }).where(eq(issues.id, f.issue.id));
    const first = await db.transaction((tx) => releasePrestartUnprovenCancelIssue(tx, { issue: f.issue, run: f.run }));
    const second = await db.transaction((tx) => releasePrestartUnprovenCancelIssue(tx, { issue: f.issue, run: f.run }));
    expect(first).toEqual({ released: true, restoredStatus: "todo" });
    expect(second).toEqual({ released: false, restoredStatus: null });
    expect(await audits(f.issue.id, "issue.prestart_cancel_lock_released")).toHaveLength(1);
    expect((await readIssue(f.issue.id)).status).toBe("todo");
  });

  it("(f) startedAt undefined is not pre-start proof, and a started mid-flight cancel still auto-blocks", async () => {
    const shape = { status: "cancelled", error: UNPROVEN_WORKFLOW_ATTEMPT_CODE };
    expect(isPrestartUnprovenWorkflowCancel({ ...shape, startedAt: undefined })).toBe(false);
    expect(isPrestartUnprovenWorkflowCancel({ ...shape, startedAt: new Date() })).toBe(false);
    expect(isPrestartUnprovenWorkflowCancel({ ...shape, startedAt: null })).toBe(true);

    const f = await seed({ previous: "todo", started: true });
    await db.update(heartbeatRuns).set({ status: "running", finishedAt: null, error: null, errorCode: null }).where(eq(heartbeatRuns.id, f.run.id));
    await heartbeatService(db).cancelRun(f.run.id);
    expect(await readIssue(f.issue.id)).toMatchObject({ status: "blocked", executionRunId: null, checkoutRunId: null });
    const posted = await comments(f.issue.id);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toContain("## Issue blocked after linked run failure");
    expect(await audits(f.issue.id, "issue.prestart_cancel_lock_released")).toHaveLength(0);
  });
});
