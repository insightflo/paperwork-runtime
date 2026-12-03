import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, companies, createDb, heartbeatRuns, issueComments, issues, missions,
  operatorDecisionContinuations, operatorDecisions, workflowDefinitions, workflowRuns,
  workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents, type Db,
} from "@paperclipai/db";
import { missionOwnerDecisionSubmitSchema } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertFrozenMissionRecoveryEvidence } from "./helpers/frozen-workflow-run.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import { readOwnerHumanRequest } from "../services/missions/owner-human-request-read.js";
import { MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED } from "../services/missions/human-card-options-contract.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { ensureTerminalHumanInputDecisionCard } from "../services/missions/terminal-mission-human-operator-alert.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const validStructuredOptions = [
  { id: "cancel-mission", label: "미션 취소", action: "cancel_mission", outcomeSummary: "추가 실행을 중단하고 미션을 종결합니다.", recommended: true, recommendationReason: "영구 404 확인" },
  { id: "retry-revised-input", label: "입력 수정 후 재시도", action: "revise_input_retry", outcomeSummary: "새 URL을 입력받아 다시 실행합니다." },
];
const humanReview = {
  schemaVersion: "human-review-v1" as const, decisionSubject: "복구 경로 선택",
  evidence: [{ label: "실패 실행", href: "/issues/failed", location: "이슈 상세" }],
  interpretation: "실패 원인을 확인하고 복구 방향을 결정해야 합니다.",
  impact: { ifApproved: "선택 경로 실행", ifRejected: "대기 유지", ifWrong: "재실패 가능" },
  unresolvedFacts: [], questions: ["어떤 경로로 진행할까요?"],
  recommendedNextStep: "선택지를 고르세요.", requiredReviewer: "Human Operator",
};

describe("P061B-B1 missionOwnerDecisionSubmitSchema structuredOptions validation", () => {
  it("accepts structuredOptions on request_input/escalate and rejects on non-human decisions", () => {
    for (const decision of ["request_input", "escalate"] as const) {
      expect(missionOwnerDecisionSubmitSchema.safeParse({ decision, structuredOptions: validStructuredOptions }).success).toBe(true);
    }
    for (const bad of [
      { decision: "retry_source_issue", structuredOptions: validStructuredOptions },
      { decision: "replan_mission", structuredOptions: validStructuredOptions },
      { decision: "no_action_waiting", structuredOptions: validStructuredOptions },
      { decision: "cancel_human_card", recoveryTarget: { kind: "human_card", operatorDecisionId: randomUUID() }, structuredOptions: validStructuredOptions },
    ]) {
      const parsed = missionOwnerDecisionSubmitSchema.safeParse(bad);
      expect(parsed.success).toBe(false);
      if (!parsed.success) expect(parsed.error.issues.some((i) => i.path.includes("structuredOptions"))).toBe(true);
    }
  });
});

describeDb("P061B-B2..B5 owner recovery API structuredOptions & P0-61 G3 hardenings", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("p061b-stage-b-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });
  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(operatorDecisionContinuations);
    await db.delete(operatorDecisions);
    await db.delete(workflowTransitionEvents);
    await db.delete(workflowTerminalDecisions);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issueComments);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  async function seedWorld(opts: { bindSourceOriginRun?: boolean; stepErrorSummary?: string } = {}) {
    const companyId = randomUUID(), ownerAgentId = randomUUID(), missionId = randomUUID();
    const sourceIssueId = randomUUID(), ownerActionIssueId = randomUUID(), hbRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "P061B-B", issuePrefix: `PB${companyId.slice(0, 5).toUpperCase()}` });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "Stage B", status: "active" });
    const recovery = await insertFrozenMissionRecoveryEvidence(db, {
      companyId, missionId, stepsJson: [{ id: "collect", name: "Collect", dependencies: [] }],
    });
    if (opts.stepErrorSummary !== undefined) {
      await db.insert(workflowStepRuns).values({
        workflowRunId: recovery.run.id, stepId: "collect", status: "failed",
        lastDispatchErrorSummary: opts.stepErrorSummary, lastDispatchErrorAt: new Date("2026-12-01T00:00:00Z"),
      });
    }
    await db.insert(issues).values([
      { id: sourceIssueId, companyId, missionId, title: "Source", status: "blocked", originKind: "workflow_execution", originRunId: opts.bindSourceOriginRun === false ? null : recovery.run.id, assigneeAgentId: ownerAgentId },
      { id: ownerActionIssueId, companyId, missionId, title: "[Unblock] Source", status: "in_progress", originKind: "mission_main_executor_unblock", originId: sourceIssueId, assigneeAgentId: ownerAgentId },
    ]);
    await db.insert(heartbeatRuns).values({ id: hbRunId, companyId, agentId: ownerAgentId, issueId: ownerActionIssueId, status: "running" });
    await db.update(issues).set({ checkoutRunId: hbRunId }).where(eq(issues.id, ownerActionIssueId));
    return { companyId, ownerAgentId, missionId, sourceIssueId, ownerActionIssueId, hbRunId, recovery };
  }

  const submitAsOwner = (w: Awaited<ReturnType<typeof seedWorld>>, data: Parameters<typeof submitMissionOwnerDecision>[0]["data"]) =>
    submitMissionOwnerDecision({
      db, issueId: w.ownerActionIssueId,
      actor: { actorType: "agent", actorId: w.ownerAgentId, agentId: w.ownerAgentId, runId: w.hbRunId }, data,
    });

  it("P061B-B2: submits structuredOptions, replays idempotently, and round-trips resubmit + 선택 시 결과 facts", async () => {
    const w = await seedWorld();
    const payload = {
      decision: "request_input" as const,
      humanRequest: { schemaVersion: 1 as const, requestKey: "p061b-api-happy", expectedCurrentLifetimeId: null },
      reason: "수집 대상이 영구 404여서 확인이 필요합니다", nextAction: "아래 선택지에서 방향을 골라 주세요",
      evidence: w.recovery.evidence, structuredOptions: validStructuredOptions,
    };
    const first = await submitAsOwner(w, payload);
    const replay = await submitAsOwner(w, payload);
    expect(first.operatorDecisionId).toBeTruthy();
    expect(replay.operatorDecisionId).toBe(first.operatorDecisionId);
    expect(replay.lifetimeId).toBe(first.lifetimeId);
    const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, first.operatorDecisionId!));
    const options = (card!.definition as { options: Array<{ id: string; recommended?: boolean; facts?: Array<{ label: string; value: string }> }> }).options;
    expect(options.map((o) => o.id)).toEqual(["cancel-mission", "retry-revised-input"]);
    expect(options[0]?.recommended).toBe(true);
    expect(options[0]?.facts).toContainEqual({ label: "선택 시 결과", value: "추가 실행을 중단하고 미션을 종결합니다.", status: "known" });
    const view = await readOwnerHumanRequest({
      db, companyId: w.companyId, issueId: w.ownerActionIssueId,
      actor: { actorType: "agent", actorId: w.ownerAgentId, agentId: w.ownerAgentId, runId: w.hbRunId },
    });
    expect(view.resubmit?.structuredOptions).toEqual(validStructuredOptions);
  });

  it("P061B-B3: rejects invalid structuredOptions with atomic 422 rollback (0 events, pointers, or cards)", async () => {
    const cases: Array<{ name: string; bindRun?: boolean; stepErr?: string; structuredOptions: typeof validStructuredOptions }> = [
      { name: "unknown action", structuredOptions: [{ label: "미확인", action: "unknown_action", outcomeSummary: "불가" }, validStructuredOptions[1]!] },
      { name: "id/action mismatch", structuredOptions: [{ id: "cancel-mission", label: "불일치", action: "revise_input_retry", outcomeSummary: "충돌" }, validStructuredOptions[1]!] },
      { name: "restart_from_start against DB COLLECT_HTTP_404", stepErr: "COLLECT_HTTP_404 target missing", structuredOptions: [{ label: "재시작", action: "restart_from_start", outcomeSummary: "처음부터 재시작" }, validStructuredOptions[0]!] },
      { name: "resume_run with null workflowRunId", bindRun: false, structuredOptions: [{ label: "재개", action: "resume_run", outcomeSummary: "이어서 진행" }, validStructuredOptions[0]!] },
      { name: ">1 recommended=true", structuredOptions: [{ ...validStructuredOptions[0]!, recommended: true }, { ...validStructuredOptions[1]!, recommended: true, recommendationReason: "중복 추천" }] },
    ];
    for (const c of cases) {
      const w = await seedWorld({ bindSourceOriginRun: c.bindRun, stepErrorSummary: c.stepErr });
      await expect(submitAsOwner(w, {
        decision: "request_input",
        humanRequest: { schemaVersion: 1, requestKey: `bad-${c.name}`, expectedCurrentLifetimeId: null },
        reason: "일반적인 실행 중단 안내 문구입니다", nextAction: "조치 방향을 선택해 주세요",
        evidence: w.recovery.evidence, structuredOptions: c.structuredOptions,
      })).rejects.toMatchObject({ status: 422, details: { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED } });
      expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId))).toHaveLength(0);
      expect(await db.select().from(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.companyId, w.companyId),
        inArray(workflowTransitionEvents.eventType, ["mission_owner_decision", "owner_human_lifetime_v1", "owner_human_current_v1"]),
      ))).toHaveLength(0);
    }
  });

  it("P061B-B4: G3 #1 orders non-null failed step errors with NULLS LAST so null lastDispatchErrorAt never hides 404", async () => {
    const w = await seedWorld();
    const runWithNullTs = randomUUID();
    const runWithNullErr = randomUUID();
    await db.insert(workflowRuns).values([
      { id: runWithNullTs, workflowId: w.recovery.definition.id, companyId: w.companyId, missionId: w.missionId, triggeredBy: "test", status: "failed" },
      { id: runWithNullErr, workflowId: w.recovery.definition.id, companyId: w.companyId, missionId: w.missionId, triggeredBy: "test", status: "failed" },
    ]);
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runWithNullTs, stepId: "s-null-ts", status: "failed", lastDispatchErrorAt: null, completedAt: new Date("2026-12-01T00:10:00Z"), lastDispatchErrorSummary: "HTTP 503 temporary" },
      { workflowRunId: runWithNullTs, stepId: "s-404", status: "failed", lastDispatchErrorAt: new Date("2026-12-01T00:05:00Z"), completedAt: new Date("2026-12-01T00:05:00Z"), lastDispatchErrorSummary: "COLLECT_HTTP_404" },
      { workflowRunId: runWithNullErr, stepId: "s-null-err", status: "failed", lastDispatchErrorAt: new Date("2026-12-01T00:20:00Z"), completedAt: new Date("2026-12-01T00:20:00Z"), lastDispatchErrorSummary: null },
      { workflowRunId: runWithNullErr, stepId: "s-404-older", status: "failed", lastDispatchErrorAt: null, completedAt: new Date("2026-12-01T00:01:00Z"), lastDispatchErrorSummary: "COLLECT_HTTP_404" },
    ]);
    const write = operatorDecisionWriteService(db);
    for (const [idx, runId] of [runWithNullTs, runWithNullErr].entries()) {
      const created = await write.create(w.companyId, {
        schemaVersion: 1, requestKey: `g3-1-${idx}`, priority: "high", interactionType: "single_select",
        title: "실패 복구", description: "경로 선택", sourceType: "workflow_validation", sourceId: randomUUID(),
        sourceContext: { missionId: w.missionId, workflowId: w.recovery.definition.id, workflowRunId: runId, artifactRefs: [], targetSnapshot: { workflowRunId: runId, workflowRunStatus: "failed" } },
        definition: {
          options: [
            { id: "restart-workflow-from-start", label: "재시작", description: null, facts: [], evidenceRefs: [] },
            { id: "cancel-mission", label: "취소", description: null, facts: [], evidenceRefs: [] },
          ],
          actions: [{ id: "choose", label: "선택", outcome: "submit", tone: "primary", requiresSelection: true }],
          selection: { min: 1, max: 1 }, comment: { mode: "optional", label: "메모", placeholder: null, maxLength: 100 },
          approvedScope: ["internal"], forbiddenScope: ["external"], humanReview,
        },
        issueId: null, continuationMode: "none",
      }, { type: "user", id: "board" });
      const optionIds = (created.decision.definition as { options: Array<{ id: string }> }).options.map((o) => o.id);
      expect(optionIds).toEqual(["cancel-mission"]);
      await write.cancel(created.decision.id, { type: "user", id: "board" }, "next case");
    }
  });

  it("P061B-B5: G3 #2 omits resume-this-run on dead_target_404/invalid_url without 422 and keeps it on 503", async () => {
    for (const tc of [
      { key: "404", reason: "COLLECT_HTTP_404 repository not found", expectResume: false },
      { key: "invalid-url", reason: "ERR_INVALID_URL malformed_url", expectResume: false },
      { key: "503", reason: "upstream HTTP 503 temporary outage", expectResume: true },
    ]) {
      const w = await seedWorld();
      const [report] = await db.insert(workflowTransitionEvents).values({
        companyId: w.companyId, missionId: w.missionId, workflowRunId: w.recovery.run.id, issueId: w.ownerActionIssueId,
        eventType: "terminal_mission_human_operator_report", layer: "workflow_validation", fromStatus: "failed", toStatus: "blocked",
        decision: "escalate", reason: "terminal_mission_no_continuation", reasonCode: "terminal_mission_human_operator_report",
        correlationId: w.ownerActionIssueId, idempotencyKey: `term-${tc.key}-${randomUUID()}`,
        payload: { ownerActionIssueId: w.ownerActionIssueId, workflowRunId: w.recovery.run.id, failedRuns: [{ id: w.recovery.run.id, status: "failed", errorCode: tc.key }], status: "reported" },
      }).returning({ id: workflowTransitionEvents.id });
      const res = await ensureTerminalHumanInputDecisionCard(db, {
        companyId: w.companyId, missionId: w.missionId, decisionEventId: report!.id,
        issue: { id: w.ownerActionIssueId, status: "in_progress", title: "[Unblock] Source", identifier: "T1", originId: w.sourceIssueId },
        ownerAgentId: w.ownerAgentId, reason: tc.reason, nextAction: "choose recovery", evidence: "failed-runs=failed",
        workflowRunId: w.recovery.run.id, resumeAvailable: true, restartAvailable: false, resumeStartStepId: "collect",
        collectTargetNotice: null,
      });
      expect(res).toEqual({ ensured: true, reason: "card-created" });
      const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));
      const ids = (card!.definition as { options: Array<{ id: string }> }).options.map((o) => o.id);
      expect(ids.includes("resume-this-run")).toBe(tc.expectResume);
      expect(await db.select().from(activityLog).where(and(
        eq(activityLog.companyId, w.companyId), eq(activityLog.action, "mission.owner.human_input_card_failed"),
      ))).toHaveLength(0);
    }
  });
});
