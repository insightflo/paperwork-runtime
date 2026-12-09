import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents, companies, createDb, issues, missions, operatorDecisions, recoveryAnalyses,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import type { OperatorDecisionDefinition } from "@paperwork/shared/types/operator-decision";
import type { RecoveryOption, RecoveryRiskClass } from "@paperwork/shared/validators/recovery-option";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { loadOperatorDecisionProjection, loadOperatorDecisionProjections } from "../services/operator-decision-view.js";
import {
  createMissionOwnerHumanInputDecisionCard, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE,
  SYMPTOM_EVIDENCE_POINTER, SYMPTOM_STATUS_FALLBACK,
} from "../services/missions/mission-owner-human-input-card.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_ID } from "../services/missions/workflow-restart-option.js";
import { revalidateRecoveryOptionRisk } from "../services/recovery/recovery-risk-table.js";

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("recovery-card-overlay-", { freshMigrations: true });
  db = createDb(temp.connectionString);
}, 180_000);
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

function makeDefinition(opts: {
  symptom?: string; recommendedRestart?: boolean; options?: OperatorDecisionDefinition["options"];
} = {}): OperatorDecisionDefinition {
  return {
    options: opts.options ?? [
      { id: "resume-this-run", label: "실패 단계부터 재개", description: "Resume failed step", facts: [], evidenceRefs: [] },
      { id: "retry-revised-input", label: "입력 보완 후 재시도", description: "Retry revised", facts: [], evidenceRefs: [] },
      { id: "cancel-mission", label: "미션 취소", description: "Cancel", facts: [], evidenceRefs: [] },
      { id: WORKFLOW_RESTART_FROM_START_OPTION_ID, label: "처음부터 재시작", description: "Restart", facts: [], evidenceRefs: [],
        ...(opts.recommendedRestart ? { recommended: true, recommendationReason: "legacy default restart" } : {}) },
    ],
    actions: [{ id: "choose", label: "선택", outcome: "submit", tone: "primary", requiresSelection: true }],
    selection: { min: 1, max: 1 },
    comment: { mode: "optional", label: "메모", placeholder: null, maxLength: 500 },
    approvedScope: ["mission-owner"], forbiddenScope: [],
    humanReview: {
      schemaVersion: "human-review-v1", decisionSubject: "미션 복구 방향 결정",
      symptom: opts.symptom ?? SYMPTOM_EVIDENCE_POINTER,
      evidence: [{ label: "이슈", href: "/issues/1", location: "Issue" }],
      interpretation: "자동 복구 한도에 도달했습니다.",
      impact: { ifApproved: "선택안 실행", ifRejected: "중단 유지", ifWrong: "추가 비용 발생" },
      unresolvedFacts: [], questions: ["어느 경로로 복구할까요?"],
      recommendedNextStep: "상세 근거를 확인해 주세요.", requiredReviewer: "운영자",
    },
  };
}

function makeRegisteredOption(actionType: string, risk: RecoveryRiskClass, summary: string, why: string): RecoveryOption {
  const opt: RecoveryOption = {
    optionId: `opt-${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    cause: { summary, fingerprint: `fp:${actionType}`, evidenceRefs: ["step:generate-image"] },
    previousAttempts: [], action: { type: actionType, args: {} }, preconditions: [],
    expectedOutcome: "실패 단계만 안전하게 재실행됩니다.", risk, executor: risk === "low" ? "system" : "operator",
    needsHuman: true, whyThisResolvesCause: why, cost: { runs: 1, tokens: 1000, externalCalls: 1 },
  };
  expect(revalidateRecoveryOptionRisk(opt).status).toBe("valid");
  return opt;
}

async function seedMissionWorld() {
  const [company] = await db.insert(companies).values({
    name: `Overlay Co ${randomUUID()}`, issuePrefix: `OV${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`,
  }).returning();
  const [agent] = await db.insert(agents).values({ companyId: company!.id, name: "owner", status: "idle" }).returning();
  const [mission] = await db.insert(missions).values({
    companyId: company!.id, ownerAgentId: agent!.id, title: "Overlay Mission", status: "active",
  }).returning();
  const [workflow] = await db.insert(workflowDefinitions).values({
    companyId: company!.id, missionId: mission!.id, name: "Overlay WF", stepsJson: [{ id: "generate-image", type: "tool" }],
  }).returning();
  const [runA, runB] = await db.insert(workflowRuns).values([
    { workflowId: workflow!.id, companyId: company!.id, missionId: mission!.id, status: "failed", triggeredBy: "test" },
    { workflowId: workflow!.id, companyId: company!.id, missionId: mission!.id, status: "failed", triggeredBy: "test" },
  ]).returning();
  const [issue] = await db.insert(issues).values({
    companyId: company!.id, missionId: mission!.id, title: "Owner action", status: "blocked", assigneeAgentId: agent!.id,
  }).returning();
  return { company: company!, agent: agent!, mission: mission!, runA: runA!, runB: runB!, issue: issue! };
}

describe("CARD-1c read-time recovery_analyses & legacy escalation overlay", () => {
  it("maps registered RECOVERY_RISK_TABLE actions, guards non-UUID workflowRunId & cancel_mission, and keeps DB immutable", async () => {
    const [w, w2, w3] = [await seedMissionWorld(), await seedMissionWorld(), await seedMissionWorld()];
    const [card, nonUuidRunCard, cancelOnlyCard] = await db.insert(operatorDecisions).values([
      {
        companyId: w.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "immutable-hash-runB",
        status: "pending", priority: "high", interactionType: "single_select",
        title: "미션 확인 필요", description: SYMPTOM_EVIDENCE_POINTER,
        sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: randomUUID(),
        sourceContext: { missionId: w.mission.id, workflowRunId: w.runB.id, decisionKind: "escalate" },
        definition: makeDefinition({ recommendedRestart: true }),
        issueId: w.issue.id, requestedByAgentId: w.agent.id,
      },
      {
        companyId: w2.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "hash-non-uuid",
        status: "pending", priority: "high", interactionType: "single_select",
        title: "비표준 실행 ID 카드", description: SYMPTOM_EVIDENCE_POINTER,
        sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: randomUUID(),
        sourceContext: { missionId: w2.mission.id, workflowRunId: "legacy-non-uuid-run-id", decisionKind: "escalate" },
        definition: makeDefinition(), issueId: w2.issue.id, requestedByAgentId: w2.agent.id,
      },
      {
        companyId: w3.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "hash-cancel-only",
        status: "pending", priority: "high", interactionType: "single_select",
        title: "취소 옵션만 있는 카드", description: "Concrete description",
        sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: randomUUID(),
        sourceContext: { missionId: w3.mission.id, workflowRunId: w3.runB.id, decisionKind: "escalate" },
        definition: makeDefinition({
          symptom: "Concrete symptom",
          options: [{ id: "cancel-mission", label: "미션 취소", description: "Cancel", facts: [], evidenceRefs: [] }],
        }),
        issueId: w3.issue.id, requestedByAgentId: w3.agent.id,
      },
    ]).returning();

    // Older runA live analysis + runB shadow=true analysis MUST NOT overlay runB or non-UUID run card.
    await db.insert(recoveryAnalyses).values([
      {
        companyId: w.company.id, missionId: w.mission.id, workflowRunId: w.runA.id,
        fingerprint: "fp-runA", status: "completed", shadow: false, model: "test", durationMs: 10,
        options: [makeRegisteredOption("modify_execution_input", "high", "Old runA failure", "Old runA reason")],
      },
      {
        companyId: w.company.id, missionId: w.mission.id, workflowRunId: w.runB.id,
        fingerprint: "fp-runB-shadow", status: "completed", shadow: true, model: "test", durationMs: 10,
        options: [makeRegisteredOption("retry_source_issue", "low", "Shadow only", "Shadow reason")],
      },
      {
        companyId: w2.company.id, missionId: w2.mission.id, workflowRunId: w2.runA.id,
        fingerprint: "fp-w2-runA", status: "completed", shadow: false, model: "test", durationMs: 10,
        options: [makeRegisteredOption("retry_source_issue", "low", "W2 runA", "Should stay blocked")],
      },
    ]);
    const before = await loadOperatorDecisionProjections(db, [card!, nonUuidRunCard!]);
    expect(before[0]!.view.definition.options.some((o) => o.id === "retry-revised-input" && o.recommended)).toBe(false);
    expect(before[1]!.view.definition.options.some((o) => o.recommended)).toBe(false);

    // Matching runB live analysis with low-risk retry_source_issue + high-risk cancel_mission promotes resume-this-run only.
    await db.insert(recoveryAnalyses).values([
      {
        companyId: w.company.id, missionId: w.mission.id, workflowRunId: w.runB.id,
        fingerprint: "fp-runB-live|ko-v1", status: "completed", shadow: false, model: "test", durationMs: 12,
        options: [
          makeRegisteredOption("cancel_mission", "high", "Destructive fallback", "Cancel"),
          makeRegisteredOption("retry_source_issue", "low", "generate-image HTTP 502 일시 장애", "완료 단계를 보존하고 실패 단계만 재개하세요."),
        ],
      },
      {
        companyId: w3.company.id, missionId: w3.mission.id, workflowRunId: w3.runB.id,
        fingerprint: "fp-w3-live|ko-v1", status: "completed", shadow: false, model: "test", durationMs: 12,
        options: [makeRegisteredOption("cancel_mission", "high", "High-risk only fallback", "Cancel")],
      },
    ]);
    const [w4, w5] = [await seedMissionWorld(), await seedMissionWorld()];
    await db.insert(recoveryAnalyses).values([
      { companyId: w4.company.id, missionId: w4.mission.id, workflowRunId: w4.runB.id, fingerprint: "fp-w4|ko-v1", status: "completed", shadow: false, model: "test", durationMs: 10, options: [makeRegisteredOption("retry_source_issue", "low", "HTTP 502 malformed guard", "Resume")] },
      { companyId: w5.company.id, missionId: w5.mission.id, workflowRunId: w5.runB.id, fingerprint: "fp-w5|ko-v1", status: "completed", shadow: false, model: "test", durationMs: 10, options: [makeRegisteredOption("retry_source_issue", "low", "Run-scoped only", "Should not leak to run-less card")] },
    ]);
    const malformedDef = makeDefinition({ recommendedRestart: true });
    delete (malformedDef.humanReview as unknown as Record<string, unknown>).interpretation;
    const [malformedCard, runlessCard] = await db.insert(operatorDecisions).values([
      { companyId: w4.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "hash-malformed", status: "pending", priority: "high", interactionType: "single_select", title: "레거시 카드", description: SYMPTOM_EVIDENCE_POINTER, sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: randomUUID(), sourceContext: { missionId: w4.mission.id, workflowRunId: w4.runB.id, decisionKind: "escalate" }, definition: malformedDef, issueId: w4.issue.id, requestedByAgentId: w4.agent.id },
      { companyId: w5.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "hash-runless", status: "pending", priority: "high", interactionType: "single_select", title: "런ID 없는 카드", description: "Concrete", sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: randomUUID(), sourceContext: { missionId: w5.mission.id, decisionKind: "escalate" }, definition: makeDefinition({ symptom: "Concrete" }), issueId: w5.issue.id, requestedByAgentId: w5.agent.id },
    ]).returning();
    const [afterCard, afterNonUuid, afterCancelOnly, afterMalformed, afterRunless] = await loadOperatorDecisionProjections(
      db, [card!, nonUuidRunCard!, cancelOnlyCard!, malformedCard!, runlessCard!],
    );
    const recOpts = afterCard!.view.definition.options.filter((o) => o.recommended === true);
    expect(recOpts).toHaveLength(1);
    expect(recOpts[0]?.id).toBe("resume-this-run");
    expect(recOpts[0]?.recommendationReason).toContain("실패 단계만 재개");
    expect(afterCard!.view.definition.humanReview?.symptom).toContain("HTTP 502");
    expect(afterNonUuid!.view.definition.options.some((o) => o.recommended)).toBe(false);
    expect(afterCancelOnly!.view.definition.options.some((o) => o.recommended)).toBe(false);
    expect(afterMalformed!.view.definition.humanReview?.interpretation).toContain("HTTP 502");
    expect(afterRunless!.view.definition.options.some((o) => o.recommended)).toBe(false);

    const [stored] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, card!.id));
    expect(stored?.requestHash).toBe("immutable-hash-runB");
    expect(stored?.description).toBe(SYMPTOM_EVIDENCE_POINTER);
  });

  it("repairs stripped A1 pending escalation cards from payload.reason while leaving choice, request_input and resolved cards untouched", async () => {
    const [w, wReq, wChoice] = [await seedMissionWorld(), await seedMissionWorld(), await seedMissionWorld()];
    // Production contract: workflowTransitionEvents.reason is fixed marker 'owner_recovery_api'; diagnosis lives in payload.reason.
    const [evEsc] = await db.insert(workflowTransitionEvents).values([{
      companyId: w.company.id, missionId: w.mission.id, workflowRunId: w.runA.id,
      eventType: "mission_owner_decision", layer: "mission_owner", decision: "escalate",
      reason: "owner_recovery_api",
      payload: { decision: "escalate", reason: "generate-image failed with HTTP 502 Bad Gateway after 3 retries" },
    }]).returning();
    await db.insert(workflowStepRuns).values([
      { workflowRunId: wReq.runA.id, stepId: "generate-image", status: "failed", lastDispatchErrorSummary: "HTTP 502 Bad Gateway" },
      { workflowRunId: wChoice.runA.id, stepId: "generate-image", status: "failed", lastDispatchErrorSummary: "HTTP 502 Bad Gateway" },
    ]);
    const [pendingEsc, pendingReq, pendingChoice, resolvedCard] = await db.insert(operatorDecisions).values([
      {
        companyId: w.company.id, requestKey: `moi1:${evEsc!.id}`, requestHash: "hash-pending",
        status: "pending", priority: "high", interactionType: "single_select",
        title: "미션 확인 필요", description: SYMPTOM_STATUS_FALLBACK,
        sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: evEsc!.id,
        sourceContext: { missionId: w.mission.id, workflowRunId: w.runA.id, decisionKind: "escalate" },
        definition: makeDefinition({ symptom: SYMPTOM_STATUS_FALLBACK, recommendedRestart: true }),
        issueId: w.issue.id, requestedByAgentId: w.agent.id,
      },
      {
        companyId: wReq.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "hash-req-input",
        status: "pending", priority: "high", interactionType: "single_select",
        title: "확인 필요: 방향 승인", description: "원본 요청 설명",
        sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: randomUUID(),
        sourceContext: { missionId: wReq.mission.id, workflowRunId: wReq.runA.id, decisionKind: "request_input" },
        definition: makeDefinition({ symptom: SYMPTOM_EVIDENCE_POINTER }),
        issueId: wReq.issue.id, requestedByAgentId: wReq.agent.id,
      },
      {
        companyId: wChoice.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "hash-choice",
        status: "pending", priority: "high", interactionType: "single_select",
        title: "선택 요청: 발행 채널", description: "채널을 고르세요",
        sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: randomUUID(),
        sourceContext: { missionId: wChoice.mission.id, workflowRunId: wChoice.runA.id, decisionKind: "choice" },
        definition: makeDefinition({ symptom: SYMPTOM_EVIDENCE_POINTER }),
        issueId: wChoice.issue.id, requestedByAgentId: wChoice.agent.id,
      },
      {
        companyId: w.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "hash-resolved",
        status: "resolved", priority: "high", interactionType: "single_select",
        title: "종료된 과거 카드", description: SYMPTOM_STATUS_FALLBACK,
        sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: evEsc!.id,
        sourceContext: { missionId: w.mission.id, workflowRunId: w.runA.id, decisionKind: "escalate" },
        definition: makeDefinition({ symptom: SYMPTOM_STATUS_FALLBACK }),
        issueId: w.issue.id, requestedByAgentId: w.agent.id,
        result: { actionId: "choose", outcome: "submit", selectedOptionIds: ["resume-this-run"], comment: null },
        resolvedByUserId: "u-1", resolvedAt: new Date(),
      },
    ]).returning();

    const [pEsc, pReq, pChoice, rView] = await loadOperatorDecisionProjections(
      db, [pendingEsc!, pendingReq!, pendingChoice!, resolvedCard!],
    );
    expect(pEsc!.view.title).toContain("HTTP 502");
    expect(pEsc!.view.description).toContain("generate-image");
    expect(pEsc!.view.definition.humanReview?.recommendedNextStep).toBe("상세 근거를 확인해 주세요.");
    const recOpts = pEsc!.view.definition.options.filter((o) => o.recommended === true);
    expect(recOpts).toHaveLength(1);
    expect(recOpts[0]?.id).toBe("resume-this-run");
    // Event-less request_input, choice, and historical resolved cards stay untouched.
    expect(pReq!.view.title).toBe("확인 필요: 방향 승인");
    expect(pReq!.view.definition.options.some((o) => o.recommended)).toBe(false);
    expect(pChoice!.view.title).toBe("선택 요청: 발행 채널");
    expect(pChoice!.view.definition.options.some((o) => o.recommended)).toBe(false);
    expect(rView!.view.title).toBe("종료된 과거 카드");
    expect(rView!.view.description).toBe(SYMPTOM_STATUS_FALLBACK);
  });

  it("triggers live recovery_analyses directly from unnested supersedeAndCreate after root commit", async () => {
    const w = await seedMissionWorld();
    await db.insert(workflowStepRuns).values({
      workflowRunId: w.runB.id, stepId: "generate-image", status: "failed",
      lastDispatchErrorSummary: "HTTP 502 Bad Gateway",
    });
    // Seed fallback moi1 pending card directly via SQL so 0 recovery_analyses exist before supersedeAndCreate.
    await db.insert(operatorDecisions).values({
      companyId: w.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "hash-fallback-seed",
      status: "pending", priority: "high", interactionType: "single_select",
      title: "미션 확인 필요", description: SYMPTOM_STATUS_FALLBACK,
      sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: randomUUID(),
      sourceContext: { missionId: w.mission.id, workflowRunId: w.runB.id },
      definition: makeDefinition({ symptom: SYMPTOM_STATUS_FALLBACK }),
      issueId: w.issue.id, requestedByAgentId: w.agent.id,
    });
    expect(await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, w.mission.id))).toHaveLength(0);
    // Direct unnested call (NO outer runWithRecoveryPostCommitScope!) exercises supersedeAndCreate's own scope.
    const created = await createMissionOwnerHumanInputDecisionCard(db, {
      companyId: w.company.id, missionId: w.mission.id, decisionEventId: randomUUID(),
      decision: "escalate", ownerActionIssueId: w.issue.id, ownerActionIssueStatus: "blocked",
      requestedByAgentId: w.agent.id, actorType: "agent", allowSupersedeFallback: true,
      workflowRunId: w.runB.id, reason: "이미지 생성 API HTTP 502 오류가 3회 반복되어 중단되었습니다.",
    });
    expect(created.decision.status).toBe("pending");
    let rows: (typeof recoveryAnalyses.$inferSelect)[] = [];
    for (let i = 0; i < 40; i += 1) {
      rows = await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, w.mission.id));
      if (rows.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.some((r) => r.shadow === false && r.workflowRunId === w.runB.id)).toBe(true);
    const [row] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, created.decision.id));
    expect((await loadOperatorDecisionProjection(db, row!)).view.id).toBe(created.decision.id);
  });
});
