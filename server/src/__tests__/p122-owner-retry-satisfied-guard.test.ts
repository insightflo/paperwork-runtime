import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentWakeupRequests, agents, companies, createDb, heartbeatRuns,
  issueComments, issues, missions, operatorDecisions, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { missionService } from "../services/missions.js";
import { issueService } from "../services/issues.js";
import { loadLatestMissionOwnerDecision, recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { resolveOwnerRetryKey } from "../services/missions/mission-owner-retry-identity.js";
import { OWNER_DECISION_NOT_APPLIED_EVENT } from "../services/missions/mission-owner-dead-target-loop.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;

type Base = { companyId: string; ownerAgentId: string; workerAgentId: string; missionId: string };
const T0 = new Date("2026-12-06T09:00:00.000Z");
const mins = (offset: number) => new Date(T0.getTime() + offset * 60_000);

async function seedBase(db: ReturnType<typeof createDb>, name: string): Promise<Base> {
  const companyId = randomUUID(), ownerAgentId = randomUUID(), workerAgentId = randomUUID(), missionId = randomUUID();
  await db.insert(companies).values({ id: companyId, name, status: "active", issuePrefix: randomUUID().slice(0, 6).toUpperCase() });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: workerAgentId, companyId, name: "Worker", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${name} mission`, status: "active" });
  await missionService(db).runMainExecutorSupervision({ missionId, staleAfterMinutes: 1, now: mins(0) });
  return { companyId, ownerAgentId, workerAgentId, missionId };
}

async function seedOwnerRetry(
  db: ReturnType<typeof createDb>,
  base: Base,
  sourceStatus: string,
  decisionAt: Date,
  opts: { completedAt?: Date | null; reason?: string } = {},
) {
  const source = await issueService(db).create(base.companyId, {
    assigneeAgentId: base.workerAgentId, missionId: base.missionId, originKind: "workflow_execution",
    status: sourceStatus, title: "Source task",
  });
  if (opts.completedAt !== undefined) {
    await db.update(issues).set({ completedAt: opts.completedAt }).where(eq(issues.id, source.id));
  }
  const ownerAction = await issueService(db).create(base.companyId, {
    assigneeAgentId: base.ownerAgentId, missionId: base.missionId, originKind: "mission_main_executor_unblock",
    originId: source.id, status: "done", title: `[Unblock] ${source.identifier ?? source.id}`,
  });
  const decision = await recordRetryAt(db, base, ownerAction.id, source.id, decisionAt, opts.reason ?? "retry source");
  return { source, ownerAction, decision };
}

async function recordRetryAt(
  db: ReturnType<typeof createDb>,
  base: Base,
  ownerActionIssueId: string,
  sourceIssueId: string,
  at: Date,
  reason: string,
) {
  const wakeId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: wakeId, companyId: base.companyId, agentId: base.ownerAgentId, source: "test",
    status: "completed", issueId: ownerActionIssueId, missionId: base.missionId, reason: "test",
    requestKind: "workflow_resume", requestedAt: at,
  });
  const [ownerRun] = await db.insert(heartbeatRuns).values({
    companyId: base.companyId, agentId: base.ownerAgentId, issueId: ownerActionIssueId,
    status: "succeeded", wakeupRequestId: wakeId, startedAt: at, finishedAt: at, createdAt: at,
  }).returning({ id: heartbeatRuns.id });
  const rec = await recordMissionOwnerDecision({
    db, issue: { id: ownerActionIssueId, companyId: base.companyId, missionId: base.missionId },
    submission: { decision: "retry_source_issue", sourceIssueRef: sourceIssueId, reason },
    sourceIssueId, heartbeatRunId: ownerRun.id,
  });
  await db.update(workflowTransitionEvents).set({ createdAt: at }).where(eq(workflowTransitionEvents.id, rec.eventId));
  return (await loadLatestMissionOwnerDecision({ db, companyId: base.companyId, ownerActionIssueId }))!;
}

async function runTicks(db: ReturnType<typeof createDb>, missionId: string, count: number, startMin = 30) {
  const onWakeup = vi.fn(async () => ({ status: "dispatched" as const }));
  const svc = missionService(db, { onOwnerDecisionRetrySourceIssueApplied: onWakeup });
  const results = [];
  for (let i = 0; i < count; i++) {
    results.push(await svc.runMainExecutorSupervision({
      missionId, staleAfterMinutes: 1, now: mins(startMin + i),
      applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false,
    }));
  }
  return { results, onWakeup };
}

async function counts(db: ReturnType<typeof createDb>, companyId: string) {
  const [notApplied, cards] = await Promise.all([
    db.select({ id: workflowTransitionEvents.id, reasonCode: workflowTransitionEvents.reasonCode })
      .from(workflowTransitionEvents)
      .where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.eventType, OWNER_DECISION_NOT_APPLIED_EVENT))),
    db.select({ id: operatorDecisions.id }).from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.sourceType, "mission_owner_human_input"))),
  ]);
  return { notApplied, cards };
}

describeEP("P1-22 owner retry_source_issue already-satisfied guard", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("p122-retry-satisfied-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    for (const tbl of [operatorDecisions, activityLog, issueComments, workflowTransitionEvents, heartbeatRuns, agentWakeupRequests, issues, missions, workflowStepRuns, workflowRuns, workflowDefinitions, agents, companies]) {
      await db.delete(tbl);
    }
  });

  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  it("S1: suppresses false dead-target escalation on in-flight overlap (bc4aa63d repro)", async () => {
    const base = await seedBase(db, "S1 Handback Overlap");
    const { source } = await seedOwnerRetry(db, base, "done", mins(10), { completedAt: mins(20) });
    const wfId = randomUUID(), runId = randomUUID();
    const qaIssue = await issueService(db).create(base.companyId, { assigneeAgentId: base.workerAgentId, missionId: base.missionId, originKind: "workflow_execution", status: "todo", title: "QA step" });
    await db.insert(workflowDefinitions).values({ id: wfId, companyId: base.companyId, name: "wf", stepsJson: [{ id: "prod", name: "Prod", dependencies: [] }, { id: "qa", name: "QA", dependencies: ["prod"] }] });
    await db.insert(workflowRuns).values({ id: runId, workflowId: wfId, companyId: base.companyId, missionId: base.missionId, status: "running", triggeredBy: "test", createdAt: mins(0) });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "prod", status: "completed", issueId: source.id, startedAt: mins(5), completedAt: mins(8) },
      { workflowRunId: runId, stepId: "qa", status: "pending", issueId: qaIssue.id },
    ]);
    await db.insert(heartbeatRuns).values({
      companyId: base.companyId, agentId: base.workerAgentId, issueId: source.id, status: "succeeded",
      exitCode: 0, startedAt: mins(5), createdAt: mins(5), finishedAt: mins(20),
    });

    const { results, onWakeup } = await runTicks(db, base.missionId, 5);
    expect(onWakeup).not.toHaveBeenCalled();
    for (const r of results) {
      const f = r.findings.join("\n");
      expect(f).toContain("owner_action_retry_already_satisfied");
      expect(f).toContain("reason=post_decision_succeeded_run");
      expect(f).not.toContain("owner_action_retry_dead_target_breaker");
    }
    const c = await counts(db, base.companyId);
    expect(c.notApplied).toHaveLength(0);
    expect(c.cards).toHaveLength(0);
  });

  it("S2: suppresses dead-target after supervision-applied retry succeeds to done", async () => {
    const base = await seedBase(db, "S2 Applied Retry");
    const { source } = await seedOwnerRetry(db, base, "blocked", mins(10));
    const onWakeup = vi.fn(async () => ({ status: "dispatched" as const }));
    const svc = missionService(db, { onOwnerDecisionRetrySourceIssueApplied: onWakeup });
    await svc.runMainExecutorSupervision({ missionId: base.missionId, staleAfterMinutes: 1, now: mins(11), applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: true });
    expect(onWakeup).toHaveBeenCalledTimes(1);

    await db.insert(heartbeatRuns).values({ companyId: base.companyId, agentId: base.workerAgentId, issueId: source.id, status: "succeeded", startedAt: mins(12), createdAt: mins(12), finishedAt: mins(15) });
    await db.update(issues).set({ status: "done", completedAt: mins(15) }).where(eq(issues.id, source.id));

    const { results, onWakeup: followWakeup } = await runTicks(db, base.missionId, 4, 20);
    expect(followWakeup).not.toHaveBeenCalled();
    expect(results.every((r) => r.findings.join("\n").includes("reason=post_decision_succeeded_run"))).toBe(true);
    const c = await counts(db, base.companyId);
    expect(c.notApplied).toHaveLength(0);
    expect(c.cards).toHaveLength(0);
  });

  it("S3: satisfies via dispatched_retry_source_done when wakeup dispatched and source completed after decision", async () => {
    const base = await seedBase(db, "S3 Dispatched Wakeup");
    const { source, ownerAction, decision } = await seedOwnerRetry(db, base, "done", mins(10), { completedAt: mins(18) });
    const retryKey = await resolveOwnerRetryKey({ db, companyId: base.companyId, missionId: base.missionId, ownerActionIssueId: ownerAction.id, sourceIssueId: source.id, decision });
    await db.insert(workflowTransitionEvents).values({
      companyId: base.companyId, missionId: base.missionId, issueId: ownerAction.id,
      eventType: "mission_owner_retry_wakeup", layer: "mission_owner_recovery",
      decision: "retry_source_issue", toStatus: "dispatched", idempotencyKey: retryKey, createdAt: mins(12),
    });

    const { results } = await runTicks(db, base.missionId, 4);
    expect(results.every((r) => r.findings.join("\n").includes("reason=dispatched_retry_source_done"))).toBe(true);
    const c = await counts(db, base.companyId);
    expect(c.notApplied).toHaveLength(0);
    expect(c.cards).toHaveLength(0);
  });

  it("S4: satisfies via post_decision_completed_step when workflow step completed after decision", async () => {
    const base = await seedBase(db, "S4 Completed Step");
    const { source } = await seedOwnerRetry(db, base, "done", mins(10), { completedAt: mins(18) });
    const s2Issue = await issueService(db).create(base.companyId, { assigneeAgentId: base.workerAgentId, missionId: base.missionId, originKind: "workflow_execution", status: "in_progress", title: "Step 2" });
    const wfId = randomUUID(), runId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: wfId, companyId: base.companyId, name: "wf", stepsJson: [{ id: "s1", name: "S1", dependencies: [] }, { id: "s2", name: "S2", dependencies: ["s1"] }] });
    await db.insert(workflowRuns).values({ id: runId, workflowId: wfId, companyId: base.companyId, missionId: base.missionId, status: "running", triggeredBy: "test", createdAt: mins(0) });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "s1", status: "completed", issueId: source.id, startedAt: mins(12), completedAt: mins(18) },
      { workflowRunId: runId, stepId: "s2", status: "running", issueId: s2Issue.id, startedAt: mins(18) },
    ]);

    const { results } = await runTicks(db, base.missionId, 4);
    expect(results.every((r) => r.findings.join("\n").includes("reason=post_decision_completed_step"))).toBe(true);
    const c = await counts(db, base.companyId);
    expect(c.notApplied).toHaveLength(0);
    expect(c.cards).toHaveLength(0);
  });

  it("D1: escalates genuine dead target with only pre-decision done and pre-decision run", async () => {
    const base = await seedBase(db, "D1 Pre-Decision Done");
    const { source } = await seedOwnerRetry(db, base, "done", mins(20), { completedAt: mins(10) });
    await db.insert(heartbeatRuns).values({ companyId: base.companyId, agentId: base.workerAgentId, issueId: source.id, status: "succeeded", startedAt: mins(5), createdAt: mins(5), finishedAt: mins(10) });

    const { results } = await runTicks(db, base.missionId, 4);
    expect(results[3]!.findings.join("\n")).toContain("owner_action_retry_dead_target_breaker");
    const c = await counts(db, base.companyId);
    expect(c.notApplied).toHaveLength(3);
    expect(c.notApplied.every((r) => r.reasonCode === "source_terminal")).toBe(true);
    expect(c.cards).toHaveLength(1);
  });

  it("D2: never satisfies cancelled source even with dispatch marker and prior succeeded run", async () => {
    const base = await seedBase(db, "D2 Cancelled Source");
    const { source, ownerAction, decision } = await seedOwnerRetry(db, base, "cancelled", mins(10));
    const retryKey = await resolveOwnerRetryKey({ db, companyId: base.companyId, missionId: base.missionId, ownerActionIssueId: ownerAction.id, sourceIssueId: source.id, decision });
    await db.insert(workflowTransitionEvents).values({
      companyId: base.companyId, missionId: base.missionId, issueId: ownerAction.id,
      eventType: "mission_owner_retry_wakeup", layer: "mission_owner_recovery",
      decision: "retry_source_issue", toStatus: "dispatched", idempotencyKey: retryKey, createdAt: mins(11),
    });
    await db.insert(heartbeatRuns).values({ companyId: base.companyId, agentId: base.workerAgentId, issueId: source.id, status: "succeeded", startedAt: mins(12), createdAt: mins(12), finishedAt: mins(15) });

    const { results } = await runTicks(db, base.missionId, 4);
    expect(results[3]!.findings.join("\n")).toContain("owner_action_retry_dead_target_breaker");
    const c = await counts(db, base.companyId);
    expect(c.notApplied).toHaveLength(3);
    expect(c.cards).toHaveLength(1);
  });

  it("S5: satisfied for post-decision succeeded exit-143 run with a completed step (S1-14)", async () => {
    const base = await seedBase(db, "S5 Exit 143 Satisfied");
    const { source } = await seedOwnerRetry(db, base, "done", mins(10), { completedAt: mins(20) });
    const wfId = randomUUID(), runId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: wfId, companyId: base.companyId, name: "wf", stepsJson: [{ id: "s1", name: "S1", dependencies: [] }] });
    await db.insert(workflowRuns).values({ id: runId, workflowId: wfId, companyId: base.companyId, missionId: base.missionId, status: "running", triggeredBy: "test", createdAt: mins(0) });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "s1", status: "completed", issueId: source.id, startedAt: mins(12), completedAt: mins(18) },
    ]);
    await db.insert(heartbeatRuns).values({
      companyId: base.companyId, agentId: base.workerAgentId, issueId: source.id, status: "succeeded",
      exitCode: 143, startedAt: mins(12), createdAt: mins(12), finishedAt: mins(20),
    });

    const { results, onWakeup } = await runTicks(db, base.missionId, 5);
    expect(onWakeup).not.toHaveBeenCalled();
    for (const r of results) {
      const f = r.findings.join("\n");
      expect(f).toContain("owner_action_retry_already_satisfied");
      expect(f).toContain("reason=post_decision_succeeded_run");
      expect(f).not.toContain("owner_action_retry_dead_target_breaker");
    }
    const c = await counts(db, base.companyId);
    expect(c.notApplied).toHaveLength(0);
    expect(c.cards).toHaveLength(0);
  });

  it("D5: post-decision failed run and succeeded-with-errorCode run stay not satisfied", async () => {
    const baseA = await seedBase(db, "D5a Failed Post-Decision Run");
    const { source: srcA } = await seedOwnerRetry(db, baseA, "done", mins(10), { completedAt: mins(8) });
    await db.insert(heartbeatRuns).values({ companyId: baseA.companyId, agentId: baseA.workerAgentId, issueId: srcA.id, status: "failed", startedAt: mins(12), createdAt: mins(12), finishedAt: mins(16) });
    const resA = await runTicks(db, baseA.missionId, 4);
    expect(resA.results[3]!.findings.join("\n")).toContain("owner_action_retry_dead_target_breaker");
    const cA = await counts(db, baseA.companyId);
    expect(cA.notApplied).toHaveLength(3);
    expect(cA.notApplied.every((r) => r.reasonCode === "source_terminal")).toBe(true);
    expect(cA.cards).toHaveLength(1);

    const baseB = await seedBase(db, "D5b Succeeded With Errorcode");
    const { source: srcB } = await seedOwnerRetry(db, baseB, "done", mins(10), { completedAt: mins(8) });
    await db.insert(heartbeatRuns).values({ companyId: baseB.companyId, agentId: baseB.workerAgentId, issueId: srcB.id, status: "succeeded", exitCode: 1, errorCode: "tool_exit_nonzero", startedAt: mins(12), createdAt: mins(12), finishedAt: mins(16) });
    const resB = await runTicks(db, baseB.missionId, 4);
    expect(resB.results[3]!.findings.join("\n")).toContain("owner_action_retry_dead_target_breaker");
    const cB = await counts(db, baseB.companyId);
    expect(cB.notApplied).toHaveLength(3);
    expect(cB.cards).toHaveLength(1);
  });

  it("D6: pre-decision succeeded exit-143 run with no later completion stays not satisfied", async () => {
    const base = await seedBase(db, "D6 Pre-Decision Exit 143");
    const { source } = await seedOwnerRetry(db, base, "done", mins(20), { completedAt: mins(10) });
    await db.insert(heartbeatRuns).values({ companyId: base.companyId, agentId: base.workerAgentId, issueId: source.id, status: "succeeded", exitCode: 143, startedAt: mins(5), createdAt: mins(5), finishedAt: mins(10) });

    const { results } = await runTicks(db, base.missionId, 4);
    expect(results[3]!.findings.join("\n")).toContain("owner_action_retry_dead_target_breaker");
    const c = await counts(db, base.companyId);
    expect(c.notApplied).toHaveLength(3);
    expect(c.cards).toHaveLength(1);
  });

  it("D3: fail-closes on post-decision non-clean run (a) and half-applied not_requested wakeup (b)", async () => {
    const baseA = await seedBase(db, "D3a Failed Post-Decision Run");
    const { source: srcA, ownerAction: actA, decision: decA } = await seedOwnerRetry(db, baseA, "done", mins(10), { completedAt: mins(18) });
    const keyA = await resolveOwnerRetryKey({ db, companyId: baseA.companyId, missionId: baseA.missionId, ownerActionIssueId: actA.id, sourceIssueId: srcA.id, decision: decA });
    await db.insert(workflowTransitionEvents).values({
      companyId: baseA.companyId, missionId: baseA.missionId, issueId: actA.id,
      eventType: "mission_owner_retry_wakeup", layer: "mission_owner_recovery",
      decision: "retry_source_issue", toStatus: "dispatched", idempotencyKey: keyA, createdAt: mins(11),
    });
    await db.insert(heartbeatRuns).values({ companyId: baseA.companyId, agentId: baseA.workerAgentId, issueId: srcA.id, status: "succeeded", exitCode: 1, errorCode: "tool_exit_nonzero", startedAt: mins(12), createdAt: mins(12), finishedAt: mins(16) });
    const resA = await runTicks(db, baseA.missionId, 4);
    expect(resA.results[3]!.findings.join("\n")).toContain("owner_action_retry_dead_target_breaker");
    expect((await counts(db, baseA.companyId)).cards).toHaveLength(1);

    const baseB = await seedBase(db, "D3b Half-Applied Not Requested");
    const { source: srcB, ownerAction: actB, decision: decB } = await seedOwnerRetry(db, baseB, "done", mins(10), { completedAt: mins(18) });
    const keyB = await resolveOwnerRetryKey({ db, companyId: baseB.companyId, missionId: baseB.missionId, ownerActionIssueId: actB.id, sourceIssueId: srcB.id, decision: decB });
    await db.insert(workflowTransitionEvents).values([
      { companyId: baseB.companyId, missionId: baseB.missionId, issueId: actB.id, eventType: "mission_owner_retry_apply", layer: "mission_owner_recovery", decision: "retry_source_issue", toStatus: "todo", idempotencyKey: `${keyB}:apply`, createdAt: mins(11) },
      { companyId: baseB.companyId, missionId: baseB.missionId, issueId: actB.id, eventType: "mission_owner_retry_wakeup", layer: "mission_owner_recovery", decision: "retry_source_issue", toStatus: "not_requested", idempotencyKey: keyB, createdAt: mins(11) },
    ]);
    const resB = await runTicks(db, baseB.missionId, 4);
    expect(resB.results[3]!.findings.join("\n")).toContain("owner_action_retry_dead_target_breaker");
    expect((await counts(db, baseB.companyId)).cards).toHaveLength(1);
  });

  it("D4: fresh decision2 after decision1 succeeded does not inherit decision1 satisfaction", async () => {
    const base = await seedBase(db, "D4 Fresh Decision2");
    const { source, ownerAction } = await seedOwnerRetry(db, base, "done", mins(10), { completedAt: mins(15), reason: "first retry" });
    await db.insert(heartbeatRuns).values({ companyId: base.companyId, agentId: base.workerAgentId, issueId: source.id, status: "succeeded", startedAt: mins(12), createdAt: mins(12), finishedAt: mins(15) });

    const first = await runTicks(db, base.missionId, 1, 16);
    expect(first.results[0]!.findings.join("\n")).toContain("owner_action_retry_already_satisfied");
    expect((await counts(db, base.companyId)).notApplied).toHaveLength(0);

    await recordRetryAt(db, base, ownerAction.id, source.id, mins(20), "second retry after run1");
    const second = await runTicks(db, base.missionId, 4, 25);
    expect(second.results[3]!.findings.join("\n")).toContain("owner_action_retry_dead_target_breaker");
    const c = await counts(db, base.companyId);
    expect(c.notApplied).toHaveLength(3);
    expect(c.cards).toHaveLength(1);
  });
});
