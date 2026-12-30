import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, like } from "drizzle-orm";
import { expect, it } from "vitest";
import { agents, activityLog, agentWakeupRequests, companies, heartbeatRuns, instanceSettings, operatorDecisions, workflowTransitionEvents, issueComments, issues, missions, workflowDefinitions, workflowRuns, workflowStepRuns } from "@paperwork/db";
import { recordWorkflowValidationVerdict } from "../../services/workflow/validation-verdict-ledger.ts";
import { reconcileWorkflow } from "../../services/workflow/reconciler.js";
import { createTerminalReleaseManifest, writeTerminalReleaseManifest, TERMINAL_RELEASE_EVENT_TYPE, type TerminalReleaseObligationInput } from "../../services/heartbeat-terminal-release-continuation.js";
import type { HeartbeatActualDrainIdentity } from "../../services/heartbeat-actual-drain.js";
import { WORKFLOW_ATTEMPT_PROOF_KEY } from "../../services/heartbeat-finalization/workflow-attempt-proof.js";
import type { HeartbeatBudgetCaseContext } from "./heartbeat-budget-owner-cases.js";

/** [S1-7] 검증자가 공식 verdict 없이 성공 종료했을 때의 재확인(re-request) 계약 문자열(120자 이하). */
const VERDICT_REREQUEST_REQUIRED_ACTION = "submit the official workflow validation verdict via POST /api/issues/:id/workflow/verdict (no re-validation needed)";

type VerdictWorld = {
  companyId: string; validatorAgentId: string; missionId: string; workflowRunId: string;
  validatorIssueId: string; validateStepRunId: string; laterStepRunId: string;
};

/** 2단계(검증+후속) 워크플로우와 [QA] 검증자 이슈를 실제 형태로 시드한다. */
async function seedVerdictWorld(ctx: HeartbeatBudgetCaseContext, options: {
  workflowStatus?: string;
} = {}): Promise<VerdictWorld> {
  const db = ctx.getDb();
  const companyId = randomUUID(), validatorAgentId = randomUUID(), missionId = randomUUID();
  const workflowId = randomUUID(), workflowRunId = randomUUID(), validatorIssueId = randomUUID();
  const validateStepRunId = randomUUID(), laterStepRunId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: "Paperclip", issuePrefix: `QA${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: validatorAgentId, companyId, name: "Report Validator", role: "qa", status: "active",
    adapterType: "codex_local", adapterConfig: { promptTemplate: "Validate the delegated artifact." },
    runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: validatorAgentId, title: "Research mission", status: "active" });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "qa-ledger-workflow", stepsJson: [
    { id: "validate-ai-news-note", name: "Validate note", agentId: validatorAgentId, dependencies: [] },
    { id: "send-telegram", name: "Send Telegram", agentId: validatorAgentId, dependencies: ["validate-ai-news-note"] },
  ] });
  await db.insert(workflowRuns).values({
    id: workflowRunId, workflowId, companyId, missionId, triggeredBy: "board",
    status: options.workflowStatus ?? "running", startedAt: new Date("2026-07-05T03:38:00.000Z"),
  });
  await db.insert(issues).values({
    id: validatorIssueId, companyId, missionId, identifier: `PAP-QA-${companyId.slice(0, 8)}`, title: "[QA] Validate note",
    status: "todo", assigneeAgentId: validatorAgentId, originKind: "workflow_execution",
    originId: workflowRunId, originRunId: workflowRunId, startedAt: new Date("2026-07-05T03:38:00.000Z"),
  });
  await db.insert(workflowStepRuns).values([
    { id: validateStepRunId, workflowRunId, stepId: "validate-ai-news-note", issueId: validatorIssueId,
      status: "running", startedAt: new Date("2026-07-05T03:38:00.000Z"), metadata: {} },
    { id: laterStepRunId, workflowRunId, stepId: "send-telegram", status: "pending", metadata: {} },
  ]);
  return { companyId, validatorAgentId, missionId, workflowRunId, validatorIssueId, validateStepRunId, laterStepRunId };
}

const verdictWakes = (ctx: HeartbeatBudgetCaseContext, w: VerdictWorld) =>
  ctx.getDb().select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, w.companyId),
    like(agentWakeupRequests.idempotencyKey, `workflow-verdict-rerequest:${w.validatorIssueId}:%`),
  ));
const stepRow = (ctx: HeartbeatBudgetCaseContext, stepRunId: string) =>
  ctx.getDb().select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId)).then(rows => rows[0] ?? null);
const workflowRow = (ctx: HeartbeatBudgetCaseContext, w: VerdictWorld) =>
  ctx.getDb().select().from(workflowRuns).where(eq(workflowRuns.id, w.workflowRunId)).then(rows => rows[0] ?? null);
const rerequestActivities = (ctx: HeartbeatBudgetCaseContext, w: VerdictWorld) =>
  ctx.getDb().select().from(activityLog).where(and(
    eq(activityLog.companyId, w.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, w.validatorIssueId),
    eq(activityLog.action, "issue.workflow_validation_verdict_rerequested"),
  ));
const continuationFor = (ctx: HeartbeatBudgetCaseContext, w: VerdictWorld, runId: string) =>
  ctx.getDb().select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, w.companyId), eq(workflowTransitionEvents.heartbeatRunId, runId),
    eq(workflowTransitionEvents.eventType, TERMINAL_RELEASE_EVENT_TYPE),
  )).then(rows => rows[0] ?? null);

/** 자동 시작된 후속 run(재요청 run·후속 스텝 run)이 모두 종결될 때까지 유계 대기 — 실행기 노이즈·테스트 간 간섭 방지. */
async function waitForRunQuiescence(ctx: HeartbeatBudgetCaseContext, companyId: string) {
  await pollFor(() => ctx.getDb().select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, ["queued", "running"]),
  )), rows => rows.length === 0, `run quiescence for company ${companyId}`);
}

async function pollFor<T>(probe: () => Promise<T>, predicate: (value: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const value = await probe();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** 실행 중인 최신 run(이 이슈 소속)을 찾아 그 run 으로 공식 verdict 를 제출한다. */
async function submitVerdictFromCurrentRun(ctx: HeartbeatBudgetCaseContext, w: VerdictWorld, verdict: "pass" | "insufficient_evidence") {
  const db = ctx.getDb();
  const [currentRun] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, w.companyId), eq(heartbeatRuns.agentId, w.validatorAgentId), eq(heartbeatRuns.issueId, w.validatorIssueId),
  )).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
  const [issueRow] = await db.select().from(issues).where(eq(issues.id, w.validatorIssueId));
  await recordWorkflowValidationVerdict({
    db, issue: issueRow!, verdict, source: "workflow_api", heartbeatRunId: currentRun!.id,
    ...(verdict === "insufficient_evidence" ? { sourceText: "Registered source dataset is missing; cannot judge accuracy claims." } : {}),
  });
}

/** 첫 run 은 verdict 없이 성공, 이후 run 은 (지연 후) verdict 제출·선택적 done 표시 후 성공. */
function mockVerdictRuns(ctx: HeartbeatBudgetCaseContext, w: VerdictWorld, opts: { later: "pass" | "none"; markDone?: boolean; delayMs?: number }) {
  let invocations = 0;
  ctx.executeSpy.mockImplementation(async () => {
    invocations += 1;
    if (invocations === 1) return ctx.successfulAdapterResult();
    if (opts.delayMs) await new Promise(resolve => setTimeout(resolve, opts.delayMs));
    if (opts.later === "pass" && invocations === 2) await submitVerdictFromCurrentRun(ctx, w, "pass");
    if (opts.markDone && invocations === 2) {
      await ctx.getDb().update(issues).set({ status: "done", completedAt: new Date(), updatedAt: new Date() })
        .where(eq(issues.id, w.validatorIssueId));
    }
    return ctx.successfulAdapterResult();
  });
}

/** 비종말(non-terminal, 플러시) 종료 재현: finalization v1 플래그를 끄고 켠다. */
async function setFinalizationFlag(ctx: HeartbeatBudgetCaseContext, enabled: boolean) {
  await ctx.getDb().delete(instanceSettings);
  await ctx.getDb().insert(instanceSettings).values({ singletonKey: "default", experimental: {
    enableHeartbeatFinalizationV1: enabled, enableRunTerminalBoundaryV1: enabled } } as never);
}

/** [g] 용 공통: 재확인 행을 지워 rerequested 완화를 끈다(차단 행 완화 경계 케이스 전처리). */
async function deleteRerequestRow(ctx: HeartbeatBudgetCaseContext, w: VerdictWorld) {
  await ctx.getDb().delete(activityLog).where(and(
    eq(activityLog.entityId, w.validatorIssueId), eq(activityLog.action, "issue.workflow_validation_verdict_rerequested"),
  ));
}

/** [f]/[g] 용: 재확인이 적용된 직후의 내구 상태(v1 run + completed wake + manifest + 영수증)를 직접 시드한다. */
async function seedTerminalVerdictWorld(ctx: HeartbeatBudgetCaseContext): Promise<{ w: VerdictWorld; runId: string; continuationId: string }> {
  const db = ctx.getDb();
  const w = await seedVerdictWorld(ctx);
  const runId = randomUUID(), wakeupRequestId = randomUUID(), now = new Date();
  await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId: w.companyId, agentId: w.validatorAgentId, source: "workflow",
    reason: "workflow_step_runnable", status: "completed", missionId: w.missionId, issueId: w.validatorIssueId,
    workflowRunId: w.workflowRunId, workflowStepRunId: w.validateStepRunId, workflowExecutionGeneration: 0, runId,
    payload: { [WORKFLOW_ATTEMPT_PROOF_KEY]: { schemaVersion: 1, companyId: w.companyId, agentId: w.validatorAgentId,
      issueId: w.validatorIssueId, missionId: w.missionId, workflowRunId: w.workflowRunId, stepRunId: w.validateStepRunId,
      executionGeneration: 0, retryCount: 0, iterationIndex: 0, wakeupRequestId, parentHeartbeatRunId: null } } });
  await db.insert(heartbeatRuns).values({ id: runId, companyId: w.companyId, agentId: w.validatorAgentId, issueId: w.validatorIssueId,
    wakeupRequestId, invocationSource: "on_demand", status: "succeeded", finalizationVersion: 1, executionScopeKind: "workflow_step",
    workflowStepRunId: w.validateStepRunId, workflowExecutionGeneration: 0, executionEpoch: 0, executionToken: randomUUID(), executorOwnerId: "default",
    executorOwnerLeaseEpoch: 1, executorOwnerLeaseToken: randomUUID(), executorOwnerReleasedAt: now, terminalOutcome: "succeeded",
    terminalDecisionSource: "adapter_success", processPid: null, startedAt: now, finishedAt: now, settledAt: now,
    resultJson: { retained: runId }, retryOfRunId: null, processLossRetryCount: 0 });
  await db.update(workflowStepRuns).set({ status: "completed", completedAt: now,
    dispatchOwnerHeartbeatRunId: runId, dispatchOwnerWakeupRequestId: wakeupRequestId })
    .where(eq(workflowStepRuns.id, w.validateStepRunId));
  await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, w.validatorIssueId));
  await db.insert(activityLog).values({ companyId: w.companyId, actorType: "system", actorId: "heartbeat",
    action: "issue.workflow_validation_verdict_rerequested", entityType: "issue", entityId: w.validatorIssueId,
    agentId: w.validatorAgentId, runId, details: { previousStatus: "in_progress", nextStatus: "in_progress",
      reason: "workflow_validation_verdict_missing", workflowRunId: w.workflowRunId, workflowStepRunId: w.validateStepRunId,
      stepId: "validate-ai-news-note", generation: 0, attempt: 1, budget: 1 } });
  const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  const identity: HeartbeatActualDrainIdentity = { companyId: w.companyId, missionId: w.missionId,
    workflowRunId: w.workflowRunId, dispatchAuthorityVersion: 0, workflowStepRunId: w.validateStepRunId, stepId: "validate-ai-news-note",
    issueId: w.validatorIssueId, heartbeatRunId: runId, wakeupRequestId, executionGeneration: 0, retryCount: 0, iterationIndex: 0,
    executionScopeKind: "workflow_step", executionEpoch: 0, executionToken: run!.executionToken!, executorOwnerId: "default",
    ownerLeaseEpoch: 1, ownerLeaseToken: run!.executorOwnerLeaseToken!, retryOfRunId: null, processLossRetryCount: 0,
    ancestry: { rootHeartbeatRunId: runId, rootWakeupRequestId: wakeupRequestId } };
  const obligations: TerminalReleaseObligationInput[] = [
    { stage: "issue_promotion", action: { kind: "promote_issue_wakes", companyId: w.companyId, issueId: w.validatorIssueId } },
    { stage: "workflow_evidence_sync", action: { kind: "sync_issue", companyId: w.companyId, issueId: w.validatorIssueId } },
    { stage: "workflow_evidence_sync", action: { kind: "missing_evidence", companyId: w.companyId, issueId: w.validatorIssueId,
      agentId: w.validatorAgentId, missionId: w.missionId, attempt: 1, requiredAction: VERDICT_REREQUEST_REQUIRED_ACTION } },
    { stage: "issue_promotion", action: { kind: "promote_agent_queue", companyId: w.companyId, agentId: w.validatorAgentId } },
    { stage: "workflow_evidence_sync", action: { kind: "reevaluate_source" } },
  ];
  const manifest = createTerminalReleaseManifest(identity, w.validatorAgentId, obligations);
  const written = await db.transaction(tx => writeTerminalReleaseManifest(tx, manifest));
  await db.insert(workflowTransitionEvents).values({ companyId: w.companyId, missionId: w.missionId,
    workflowRunId: w.workflowRunId, workflowStepRunId: w.validateStepRunId, issueId: w.validatorIssueId, wakeupRequestId,
    heartbeatRunId: runId, dispatchOwnerHeartbeatRunId: runId, executorOwnerId: "default", executionGeneration: 0,
    eventType: "heartbeat_actual_drained_v1", layer: "heartbeat", reason: "actual_adapter_settled_and_cleaned", reasonCode: "actual_drain_observed",
    idempotencyKey: `heartbeat-actual-drained:v1:${runId}:${manifest.source.identityDigest}`,
    payload: { schemaVersion: "workflow.heartbeat-actual-drain.v1", identity, actual: { outcome: "fulfilled", observedAt: new Date().toISOString() },
      cleanup: { runtimeServicesRelease: { called: true, succeeded: true }, heartbeatSettlement: { called: true, succeeded: true },
        resources: { workspaceOperationsSettled: true, runtimeServicesStopped: true, missionRuntimeIdle: true } } } });
  return { w, runId, continuationId: written.eventId };
}

/** 검증자 run 을 실제 웨이크 경로로 시작한다(actual-drain 종료 재현). */
async function wakeValidatorRun(ctx: HeartbeatBudgetCaseContext, heartbeat: ReturnType<ReturnType<HeartbeatBudgetCaseContext["heartbeatService"]>>, w: VerdictWorld) {
  const wakeContext = { issueId: w.validatorIssueId, missionId: w.missionId, workflowRunId: w.workflowRunId, workflowStepRunId: w.validateStepRunId };
  return heartbeat.wakeup(w.validatorAgentId, { source: "assignment", triggerDetail: "system",
    reason: "workflow_step_runnable", payload: wakeContext, contextSnapshot: wakeContext });
}

export function registerHeartbeatVerdictLedgerCases({ getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus }: HeartbeatBudgetCaseContext) {
  it("re-requests the official verdict once on the first miss instead of blocking (non-terminal flush exit)", async () => {
    const db = getDb();
    const ctx = { getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus };
    await setFinalizationFlag(ctx, false);
    try {
      const w = await seedVerdictWorld(ctx);
      mockVerdictRuns(ctx, w, { later: "pass", delayMs: 300 });
      const heartbeat = heartbeatService(db);
      const run = await heartbeat.invoke(
        w.validatorAgentId, "assignment",
        { taskKey: `issue:${w.validatorIssueId}`, issueId: w.validatorIssueId, missionId: w.missionId },
        "system", { actorType: "system", actorId: "test-suite" },
      );
      expect((await waitForRunTerminal(heartbeat, run!.id)).status).toBe("succeeded");

      // [a·flush] 첫 미제출: 차단 대신 재확인 — 이슈 in_progress, 검증 step running, 후속 step pending.
      const issue = await waitForIssueStatus(db, w.validatorIssueId, (row) => row.status === "in_progress" && row.executionRunId === null);
      expect(issue.completedAt).toBeNull();
      expect(issue.checkoutRunId).toBeNull();
      expect(await stepRow(ctx, w.validateStepRunId)).toMatchObject({ status: "running", executionGeneration: 0, retryCount: 0, iterationIndex: 0 });
      expect(await stepRow(ctx, w.laterStepRunId)).toMatchObject({ status: "pending" });
      expect((await workflowRow(ctx, w))?.status).toBe("running");
      const wakes = await pollFor(() => verdictWakes(ctx, w), rows => rows.length === 1, "verdict re-request wake");
      expect(wakes[0]).toMatchObject({
        agentId: w.validatorAgentId, issueId: w.validatorIssueId, missionId: w.missionId,
        reason: "missing_evidence_redispatch",
        idempotencyKey: `workflow-verdict-rerequest:${w.validatorIssueId}:${w.validateStepRunId}:0`,
      });
      const activities = await rerequestActivities(ctx, w);
      expect(activities).toHaveLength(1);
      expect(activities[0]).toMatchObject({ runId: run!.id, entityId: w.validatorIssueId });
      expect(activities[0]!.details).toMatchObject({ workflowStepRunId: w.validateStepRunId, stepId: "validate-ai-news-note", generation: 0, attempt: 1, budget: 1 });
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, w.validatorIssueId));
      expect(comments.some((comment) => comment.body.includes(`POST /api/issues/${w.validatorIssueId}/workflow/verdict`))).toBe(true);
      expect(comments.some((comment) => comment.body.includes("workflow_validation_verdict_missing"))).toBe(false);
      expect(await continuationFor(ctx, w, run!.id)).toBeNull();  // 비종말 레인: manifest 없음

      // [b·flush] 재요청 run 의 pass: step completed, 후속 step dispatch, run not failed.
      const rerun = await waitForRunTerminal(heartbeat, wakes[0]!.runId!);
      expect(rerun.status).toBe("succeeded");
      await waitForIssueStatus(db, w.validatorIssueId, (row) => row.status === "done" && row.executionRunId === null);
      await pollFor(() => stepRow(ctx, w.laterStepRunId), row => row?.status === "running" || row?.status === "completed", "next step dispatch");
      expect(await stepRow(ctx, w.validateStepRunId)).toMatchObject({ status: "completed" });
      expect((await workflowRow(ctx, w))?.status).not.toBe("failed");
      expect(await verdictWakes(ctx, w)).toHaveLength(1);
      await waitForRunQuiescence(ctx, w.companyId);
    } finally {
      await setFinalizationFlag(ctx, true);
    }
  }, 60_000);

  it("blocks workflow validator done with the insufficient_evidence reason when the latest verdict abstains", async () => {
    const db = getDb();
    const ctx = { getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus };
    const w = await seedVerdictWorld(ctx);
    let submitted = false;
    executeSpy.mockImplementation(async () => {
      if (!submitted) {
        submitted = true;
        await submitVerdictFromCurrentRun(ctx, w, "insufficient_evidence");
        await db.update(issues).set({ status: "done", completedAt: new Date(), updatedAt: new Date() })
          .where(eq(issues.id, w.validatorIssueId));
      }
      return successfulAdapterResult();
    });

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(
      w.validatorAgentId, "assignment",
      { taskKey: `issue:${w.validatorIssueId}`, issueId: w.validatorIssueId, missionId: w.missionId },
      "system", { actorType: "system", actorId: "test-suite" },
    );

    const finalized = await waitForRunTerminal(heartbeat, run!.id);
    expect(finalized.status).toBe("succeeded");

    const updatedIssue = await waitForIssueStatus(
      db, w.validatorIssueId,
      (issue) => issue.status === "blocked" && issue.executionRunId === null,
    );
    expect(updatedIssue).toEqual(expect.objectContaining({ status: "blocked", checkoutRunId: null, executionRunId: null }));

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, w.validatorIssueId));
    expect(comments.some((comment) => comment.body.includes("workflow_validation_insufficient_evidence"))).toBe(true);
    expect(comments.some((comment) => comment.body.includes("Registered source dataset is missing"))).toBe(true);
    expect(comments.some((comment) => comment.body.includes("workflow_validation_verdict_missing"))).toBe(false);

    const events = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.issueId, w.validatorIssueId),
      eq(workflowTransitionEvents.eventType, "workflow_validation_verdict"),
    ));
    expect(events).toHaveLength(1);
    expect(events[0]?.verdict).toBe("insufficient_evidence");

    const activities = await db.select().from(activityLog).where(eq(activityLog.runId, run!.id));
    expect(activities).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "issue.workflow_validation_insufficient_evidence_blocked", entityId: w.validatorIssueId }),
    ]));
    expect(activities.some((activity) => activity.action === "issue.workflow_validation_verdict_missing_auto_blocked")).toBe(false);
  });

  it("re-requests once on the terminal release drain exit and accepts the late pass [a·drain, b, h]", async () => {
    const db = getDb();
    const ctx = { getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus };
    const w = await seedVerdictWorld(ctx);
    mockVerdictRuns(ctx, w, { later: "pass", delayMs: 300 });
    const heartbeat = heartbeatService(db);
    const run = await wakeValidatorRun(ctx, heartbeat, w);
    expect((await waitForRunTerminal(heartbeat, run!.id)).status).toBe("succeeded");
    const continuation = await pollFor(() => continuationFor(ctx, w, run!.id), row => !!row, "terminal release manifest");
    await heartbeat.recoverTerminalReleaseContinuation(continuation.id);

    // [a·drain] 첫 미제출: 이슈 in_progress, 검증 step running, 후속 step pending, run running, 웨이크 정확히 1개.
    const issue = await waitForIssueStatus(db, w.validatorIssueId, (row) => row.status === "in_progress" && row.executionRunId === null);
    expect(issue.completedAt).toBeNull();
    expect(await stepRow(ctx, w.validateStepRunId)).toMatchObject({ status: "running" });
    expect(await stepRow(ctx, w.laterStepRunId)).toMatchObject({ status: "pending" });
    expect((await workflowRow(ctx, w))?.status).toBe("running");
    const wakes = await pollFor(() => verdictWakes(ctx, w), rows => rows.length === 1, "verdict re-request wake");
    expect(wakes[0]!.idempotencyKey).toBe(`workflow-verdict-rerequest:${w.validatorIssueId}:${w.validateStepRunId}:0`);
    expect(await rerequestActivities(ctx, w)).toHaveLength(1);

    // [b·drain] 재요청 run 의 pass: step completed, 후속 step dispatch, run not failed.
    const rerun = await waitForRunTerminal(heartbeat, wakes[0]!.runId!);
    expect(rerun.status).toBe("succeeded");
    await waitForIssueStatus(db, w.validatorIssueId, (row) => row.status === "done" && row.executionRunId === null);
    await pollFor(() => stepRow(ctx, w.laterStepRunId), row => row?.status === "running" || row?.status === "completed", "next step dispatch");
    expect(await stepRow(ctx, w.validateStepRunId)).toMatchObject({ status: "completed" });
    expect((await workflowRow(ctx, w))?.status).not.toBe("failed");
    // [h] pass 이후 재드레인: 이미 통과한 이슈/step 을 되돌리지 않고 완결한다.
    const redrain = await heartbeat.recoverTerminalReleaseContinuation(continuation.id);
    expect(redrain).toMatchObject({ kind: "complete" });
    expect((await db.select().from(issues).where(eq(issues.id, w.validatorIssueId)))[0]!.status).toBe("done");
    expect(await stepRow(ctx, w.validateStepRunId)).toMatchObject({ status: "completed" });
    expect(await verdictWakes(ctx, w)).toHaveLength(1);
    await waitForRunQuiescence(ctx, w.companyId);
  }, 60_000);

  it("blocks and fails the step on the second miss with no third wake [c]", async () => {
    const db = getDb();
    const ctx = { getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus };
    await setFinalizationFlag(ctx, false);
    try {
      const w = await seedVerdictWorld(ctx);
      mockVerdictRuns(ctx, w, { later: "none", delayMs: 150 });
      const heartbeat = heartbeatService(db);
      const run = await heartbeat.invoke(
        w.validatorAgentId, "assignment",
        { taskKey: `issue:${w.validatorIssueId}`, issueId: w.validatorIssueId, missionId: w.missionId },
        "system", { actorType: "system", actorId: "test-suite" },
      );
      expect((await waitForRunTerminal(heartbeat, run!.id)).status).toBe("succeeded");
      const wakes = await pollFor(() => verdictWakes(ctx, w), rows => rows.length === 1, "first re-request wake");
      const second = await waitForRunTerminal(heartbeat, wakes[0]!.runId!);
      expect(second.status).toBe("succeeded");
      await waitForIssueStatus(db, w.validatorIssueId, (row) => row.status === "blocked" && row.executionRunId === null);
      await pollFor(() => stepRow(ctx, w.validateStepRunId), row => row?.status === "failed", "validator step failed");
      const blocks = await db.select().from(activityLog).where(and(
        eq(activityLog.entityId, w.validatorIssueId), eq(activityLog.action, "issue.workflow_validation_verdict_missing_auto_blocked"),
      ));
      expect(blocks).toHaveLength(1);
      expect(blocks[0]!.runId).toBe(second.id);
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, w.validatorIssueId));
      expect(comments.some((comment) => comment.body.includes("workflow_validation_verdict_missing"))).toBe(true);
      expect(await verdictWakes(ctx, w)).toHaveLength(1);
      expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId))).toHaveLength(0);
    } finally {
      await setFinalizationFlag(ctx, true);
    }
  }, 60_000);

  it("gives a new execution generation of the same issue its own single re-request [d]", async () => {
    const db = getDb();
    const ctx = { getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus };
    await setFinalizationFlag(ctx, false);
    try {
      const w = await seedVerdictWorld(ctx);
      mockVerdictRuns(ctx, w, { later: "pass", delayMs: 200 });
      const heartbeat = heartbeatService(db);
      const first = await heartbeat.invoke(
        w.validatorAgentId, "assignment",
        { taskKey: `issue:${w.validatorIssueId}`, issueId: w.validatorIssueId, missionId: w.missionId },
        "system", { actorType: "system", actorId: "test-suite" },
      );
      expect((await waitForRunTerminal(heartbeat, first!.id)).status).toBe("succeeded");
      const firstWakes = await pollFor(() => verdictWakes(ctx, w), rows => rows.length === 1, "generation-0 wake");
      await waitForRunTerminal(heartbeat, firstWakes[0]!.runId!);
      await waitForIssueStatus(db, w.validatorIssueId, (row) => row.status === "done" && row.executionRunId === null);
      await waitForRunQuiescence(ctx, w.companyId);
      // 재작업(rework)으로 같은 step 이 새 세대로 재시도된 형태: 세대 1, 이슈 재개.
      await db.update(workflowStepRuns).set({ executionGeneration: 1, status: "running", completedAt: null })
        .where(eq(workflowStepRuns.id, w.validateStepRunId));
      await db.update(issues).set({ status: "todo", completedAt: null, updatedAt: new Date() })
        .where(eq(issues.id, w.validatorIssueId));
      let laterInvocations = 0;
      ctx.executeSpy.mockImplementation(async () => {
        laterInvocations += 1;
        if (laterInvocations >= 2) await new Promise(resolve => setTimeout(resolve, 300));
        return ctx.successfulAdapterResult();
      });
      const second = await heartbeat.invoke(
        w.validatorAgentId, "assignment",
        { taskKey: `issue:${w.validatorIssueId}`, issueId: w.validatorIssueId, missionId: w.missionId },
        "system", { actorType: "system", actorId: "test-suite" },
      );
      expect((await waitForRunTerminal(heartbeat, second!.id)).status).toBe("succeeded");
      await waitForIssueStatus(db, w.validatorIssueId, (row) => row.status === "in_progress" && row.executionRunId === null);
      const wakes = await pollFor(() => verdictWakes(ctx, w), rows => rows.length === 2, "generation-1 wake");
      expect(wakes.map((wake) => wake.idempotencyKey).sort()).toEqual([
        `workflow-verdict-rerequest:${w.validatorIssueId}:${w.validateStepRunId}:0`,
        `workflow-verdict-rerequest:${w.validatorIssueId}:${w.validateStepRunId}:1`,
      ]);
      const activities = await rerequestActivities(ctx, w);
      expect(activities).toHaveLength(2);
      expect(activities.map((row) => (row.details as { generation: number }).generation).sort()).toEqual([0, 1]);
      await waitForRunQuiescence(ctx, w.companyId);
    } finally {
      await setFinalizationFlag(ctx, true);
    }
  }, 60_000);

  it("keeps today's block when the workflow run is terminal or the agent cannot be woken [e, f]", async () => {
    const db = getDb();
    const ctx = { getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus };
    const scenarios: Array<[string, Parameters<typeof seedVerdictWorld>[1], ((w: VerdictWorld) => Promise<void>) | null]> = [
      ["terminal workflow run", { workflowStatus: "completed" }, null],
      ["paused agent", {}, async (w) => {
        await db.update(agents).set({ status: "paused" }).where(eq(agents.id, w.validatorAgentId));
      }],
      ["pending_approval agent", {}, async (w) => {
        await db.update(agents).set({ status: "pending_approval" }).where(eq(agents.id, w.validatorAgentId));
      }],
      ["budget-blocked company", {}, async (w) => {
        await db.update(companies).set({ status: "paused", pauseReason: "budget" }).where(eq(companies.id, w.companyId));
      }],
    ];
    for (const [name, seed, midRun] of scenarios) {
      const w = await seedVerdictWorld(ctx, seed);
      ctx.executeSpy.mockImplementation(async () => {
        if (midRun) await midRun(w);  // 실행 중(릴리스 전) 상태 변화를 반영
        return ctx.successfulAdapterResult();
      });
      const heartbeat = heartbeatService(db);
      const run = await heartbeat.invoke(
        w.validatorAgentId, "assignment",
        { taskKey: `issue:${w.validatorIssueId}`, issueId: w.validatorIssueId, missionId: w.missionId },
        "system", { actorType: "system", actorId: "test-suite" },
      );
      expect((await waitForRunTerminal(heartbeat, run!.id)).status).toBe("succeeded");
      await waitForIssueStatus(db, w.validatorIssueId, (row) => row.status === "blocked" && row.executionRunId === null);
      expect(await rerequestActivities(ctx, w), name).toHaveLength(0);
      expect(await verdictWakes(ctx, w), name).toHaveLength(0);
      const blocks = await db.select().from(activityLog).where(and(
        eq(activityLog.entityId, w.validatorIssueId), eq(activityLog.action, "issue.workflow_validation_verdict_missing_auto_blocked"),
      ));
      expect(blocks, name).toHaveLength(1);
      const waiting = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, w.companyId), eq(agentWakeupRequests.issueId, w.validatorIssueId),
        eq(agentWakeupRequests.status, "queued"),
      ));
      expect(waiting, name).toHaveLength(0);  // 대기 중인 run 을 남기지 않는다
    }
  }, 120_000);

  it("falls back to today's block when the drain wake ends up skipped [f]", async () => {
    const db = getDb();
    const ctx = { getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus };
    ctx.executeSpy.mockImplementation(async () => ctx.successfulAdapterResult());
    const t = await seedTerminalVerdictWorld(ctx);
    expect((await rerequestActivities(ctx, t.w))).toHaveLength(1);
    // 커밋 이후(드레인 전) 에이전트가 종료 상태가 되면 웨이크는 skipped 로 남고 폴백 차단이 적용된다.
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, t.w.validatorAgentId));
    const heartbeat = heartbeatService(db);
    const drained = await heartbeat.recoverTerminalReleaseContinuation(t.continuationId);
    expect(drained).toMatchObject({ kind: "held" });
    const issue = await waitForIssueStatus(db, t.w.validatorIssueId, (row) => row.status === "blocked" && row.executionRunId === null);
    expect(issue).toEqual(expect.objectContaining({ status: "blocked" }));
    const wakes = await verdictWakes(ctx, t.w);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.status).toBe("skipped");
    const blocks = await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, t.w.validatorIssueId), eq(activityLog.action, "issue.workflow_validation_verdict_missing_auto_blocked"),
    ));
    expect(blocks).toHaveLength(1);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, t.w.validatorIssueId));
    expect(comments.some((comment) => comment.body.includes("workflow_validation_verdict_missing"))).toBe(true);
  }, 60_000);

  it("refuses foreign or stale drain sources without the matching rerequest row [g]", async () => {
    const db = getDb();
    const ctx = { getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus };
    ctx.executeSpy.mockImplementation(async () => ctx.successfulAdapterResult());
    const cases: Array<[string, (t: { w: VerdictWorld; runId: string }) => Promise<void>]> = [
      ["no rerequest activity row", async (t) => {
        await db.delete(activityLog).where(and(
          eq(activityLog.entityId, t.w.validatorIssueId), eq(activityLog.action, "issue.workflow_validation_verdict_rerequested"),
        ));
      }],
      ["step retryCount advanced", async (t) => {
        await db.update(workflowStepRuns).set({ retryCount: 1 }).where(eq(workflowStepRuns.id, t.w.validateStepRunId));
      }],
      ["rerequest row from another run", async (t) => {
        const otherRunId = randomUUID();
        await ctx.getDb().insert(heartbeatRuns).values({ id: otherRunId, companyId: t.w.companyId, agentId: t.w.validatorAgentId,
          issueId: t.w.validatorIssueId, invocationSource: "on_demand", status: "succeeded", processPid: null });
        await ctx.getDb().update(activityLog).set({ runId: otherRunId }).where(and(
          eq(activityLog.entityId, t.w.validatorIssueId), eq(activityLog.action, "issue.workflow_validation_verdict_rerequested"),
        ));
      }],
      // [S1-7 rework 1] structured 차단 행 완화는 원본 run·step run 에 정확히 묶인 행만 인정한다.
      ["missing-verdict block row from another run", async (t) => {
        await deleteRerequestRow(ctx, t.w);
        await db.update(workflowStepRuns).set({ status: "running", completedAt: null })
          .where(eq(workflowStepRuns.id, t.w.validateStepRunId));
        const otherRunId = randomUUID();
        await ctx.getDb().insert(heartbeatRuns).values({ id: otherRunId, companyId: t.w.companyId, agentId: t.w.validatorAgentId,
          issueId: t.w.validatorIssueId, invocationSource: "on_demand", status: "succeeded", processPid: null });
        await ctx.getDb().insert(activityLog).values({ companyId: t.w.companyId, actorType: "system", actorId: "heartbeat",
          action: "issue.workflow_validation_verdict_missing_auto_blocked", entityType: "issue", entityId: t.w.validatorIssueId,
          agentId: t.w.validatorAgentId, runId: otherRunId,
          details: { previousStatus: "in_progress", nextStatus: "blocked", reason: "workflow_validation_verdict_missing",
            workflowRunId: t.w.workflowRunId, workflowStepRunId: t.w.validateStepRunId, stepId: "validate-ai-news-note" } });
      }],
      ["missing-verdict block row for another step run", async (t) => {
        await deleteRerequestRow(ctx, t.w);
        await db.update(workflowStepRuns).set({ status: "running", completedAt: null })
          .where(eq(workflowStepRuns.id, t.w.validateStepRunId));
        await ctx.getDb().insert(activityLog).values({ companyId: t.w.companyId, actorType: "system", actorId: "heartbeat",
          action: "issue.workflow_validation_verdict_missing_auto_blocked", entityType: "issue", entityId: t.w.validatorIssueId,
          agentId: t.w.validatorAgentId, runId: t.runId,
          details: { previousStatus: "in_progress", nextStatus: "blocked", reason: "workflow_validation_verdict_missing",
            workflowRunId: t.w.workflowRunId, workflowStepRunId: randomUUID(), stepId: "send-telegram" } });
      }],
    ];
    for (const [name, mutate] of cases) {
      const t = await seedTerminalVerdictWorld(ctx);
      await mutate(t);
      const heartbeat = heartbeatService(db);
      const drained = await heartbeat.recoverTerminalReleaseContinuation(t.continuationId);
      expect(drained, name).toMatchObject({ kind: "held" });
      expect(await verdictWakes(ctx, t.w), name).toHaveLength(0);
    }
  }, 120_000);

  it("blocks on the second miss through the drain exit whether the issue was done or in_progress [i]", async () => {
    const db = getDb();
    const ctx = { getDb, heartbeatService, executeSpy, successfulAdapterResult, waitForRunTerminal, waitForIssueStatus };
    for (const markDone of [true, false]) {
      const w = await seedVerdictWorld(ctx);
      mockVerdictRuns(ctx, w, { later: "none", markDone, delayMs: 150 });
      const heartbeat = heartbeatService(db);
      const run = await wakeValidatorRun(ctx, heartbeat, w);
      expect((await waitForRunTerminal(heartbeat, run!.id)).status).toBe("succeeded");
      const wakes = await pollFor(() => verdictWakes(ctx, w), rows => rows.length === 1, "re-request wake");
      const second = await waitForRunTerminal(heartbeat, wakes[0]!.runId!);
      expect(second.status).toBe("succeeded");
      await waitForIssueStatus(db, w.validatorIssueId, (row) => row.status === "blocked" && row.executionRunId === null);
      const blocks = await db.select().from(activityLog).where(and(
        eq(activityLog.entityId, w.validatorIssueId), eq(activityLog.action, "issue.workflow_validation_verdict_missing_auto_blocked"),
      ));
      expect(blocks, `markDone=${markDone}`).toHaveLength(1);
      expect(blocks[0]!.runId, `markDone=${markDone}`).toBe(second.id);
      expect(await verdictWakes(ctx, w), `markDone=${markDone}`).toHaveLength(1);  // 세 번째 웨이크 없음
      expect((await rerequestActivities(ctx, w)).filter(row => row.runId === second.id), `markDone=${markDone}`).toHaveLength(0);
      // [S1-7 rework 1·P1] 두 번째 미제출 run 이 structured 차단 행을 남긴 뒤에도 그 드레인이
      //   sync_issue 까지 도달해야 한다 — 검증 step 은 failed 로 마감되고 워크플로우 run 은
      //   오늘의 차단과 같은 경로(reconciler stuck 정리)로 종말에 도달한다. running 에 남지 않는다.
      await pollFor(() => stepRow(ctx, w.validateStepRunId), row => row?.status === "failed",
        `validator step failed after the second miss (markDone=${markDone})`);
      await reconcileWorkflow(db);
      expect((await stepRow(ctx, w.laterStepRunId))?.status, `markDone=${markDone}`).toBe("skipped");
      expect((await workflowRow(ctx, w))?.status, `markDone=${markDone}`).toBe("failed");
    }
  }, 120_000);
}
