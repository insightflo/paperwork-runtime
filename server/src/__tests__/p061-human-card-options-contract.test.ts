import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents, companies, createDb, issueWorkProducts, issues, missions, operatorDecisions,
  workflowDefinitions, workflowRuns, workflowStepRuns,
} from "@paperclipai/db";
import { createOperatorDecisionSchema } from "@paperclipai/shared/validators/operator-decision";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertFrozenWorkflowRun } from "./helpers/frozen-workflow-run.js";
import {
  buildStructuredCardDefinition,
  MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED,
} from "../services/missions/human-card-options-contract.js";
import { buildMissionOwnerHumanInputDecisionCard } from "../services/missions/mission-owner-human-input-card.js";
import { ensureDeadTargetHumanEscalation } from "../services/missions/mission-owner-dead-target-loop.js";
import {
  TERMINAL_RECOVERY_ACTION_OPTIONS,
  terminalCardStructuredOptions,
} from "../services/missions/terminal-recovery-card-options.js";
import {
  WORKFLOW_RESTART_FROM_START_OPTION_ID,
  WORKFLOW_RESTART_FROM_START_SCOPE,
} from "../services/missions/workflow-restart-option.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { cancelRunFailureEscalationCardsForResumedRun } from "../services/operator-decision-run-resume-cancel.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

function cardSpec(overrides: Record<string, unknown> = {}) {
  return {
    companyId: randomUUID(), missionId: randomUUID(), decisionEventId: randomUUID(),
    decision: "escalate" as const, ownerActionIssueId: randomUUID(), ownerActionIssueStatus: "in_progress",
    requestedByAgentId: randomUUID(), reason: "대상을 확인할 수 없어 방향 결정이 필요합니다.",
    nextAction: "선택지를 고르세요.", evidence: "https://example.com/log",
    issueTitle: "Oversight", issueIdentifier: "RES-13569", sourceIssueId: null, workflowRunId: randomUUID(),
    ...overrides,
  };
}

describe("P0-61 human card evidence-backed options contract (unit)", () => {
  it("P061-T1: accepts valid agent-authored choices with action + outcomeSummary and passes validator", () => {
    const cancelOutcome = "미션을 종결하고 추가 실행·재시도를 모두 중단합니다.";
    const retryOutcome = "새 대상 URL을 입력받아 수집 단계부터 다시 시작합니다.";
    const built = buildStructuredCardDefinition([
      { label: "미션 취소", action: "cancel_mission", outcomeSummary: cancelOutcome, recommended: true, recommendationReason: "404 확인" },
      { label: "대상 URL 수정", action: "revise_input_retry", outcomeSummary: retryOutcome },
    ], { workflowRunId: randomUUID() });
    expect(built.definition.options.map((o) => o.id)).toEqual(["cancel-mission", "retry-revised-input"]);
    expect(built.definition.options[0]!.facts).toEqual([{ label: "선택 시 결과", value: cancelOutcome, status: "known" }]);
    expect(built.definition.options[1]!.facts).toEqual([{ label: "선택 시 결과", value: retryOutcome, status: "known" }]);
    expect(built.definition.approvedScope).not.toContain(WORKFLOW_RESTART_FROM_START_SCOPE);

    const card = buildMissionOwnerHumanInputDecisionCard(cardSpec({
      structuredOptions: [
        { label: "미션 취소", action: "cancel_mission", outcomeSummary: cancelOutcome, recommended: true },
        { label: "대상 URL 수정", action: "revise_input_retry", outcomeSummary: retryOutcome },
      ],
    }));
    expect(() => createOperatorDecisionSchema.parse(card)).not.toThrow();
  });

  it("P061-T2: rejects unknown action, mismatched id, missing outcomeSummary, duplicate id, or >1 recommended with 422", () => {
    const cases: unknown[] = [
      [{ label: "임의 행동", action: "invented_action", outcomeSummary: "설명" }],
      [{ id: "wrong-id", label: "미션 취소", action: "cancel_mission", outcomeSummary: "미션을 종결합니다." }],
      [{ label: "미션 취소", action: "cancel_mission" }],
      [
        { label: "미션 취소", action: "cancel_mission", outcomeSummary: "종결 1" },
        { label: "미션 다시 취소", action: "cancel_mission", outcomeSummary: "종결 2" },
      ],
      [
        { label: "미션 취소", action: "cancel_mission", outcomeSummary: "종결", recommended: true },
        { label: "URL 수정", action: "revise_input_retry", outcomeSummary: "재시도", recommended: true },
      ],
    ];
    for (const bad of cases) {
      expect(() => buildStructuredCardDefinition(bad)).toThrowError(
        expect.objectContaining({ status: 422, details: { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED } }),
      );
    }
  });

  it("P061-T3: rejects restart_from_start when workflowRunId is null or failureContext is non-restartable", () => {
    const restartChoice = [
      { label: "처음부터 재시작", action: "restart_from_start", outcomeSummary: "새 실행을 시작합니다." },
      { label: "미션 취소", action: "cancel_mission", outcomeSummary: "미션을 종결합니다." },
    ];
    expect(() => buildStructuredCardDefinition(restartChoice, { workflowRunId: null })).toThrowError(
      expect.objectContaining({ status: 422, details: { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED } }),
    );
    for (const failureContext of [
      "HTTP 404 repository not found (xikhar/papercr)",
      "ERR_INVALID_URL malformed_url",
      "HTTP 401 unauthorized missing_credentials",
      "HTTP 403 insufficient_scope permission denied",
      "cms-publish-locked-operator-required",
    ]) {
      expect(() => buildStructuredCardDefinition(restartChoice, { workflowRunId: randomUUID(), failureContext })).toThrowError(
        expect.objectContaining({ status: 422, details: { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED } }),
      );
    }
  });

  it("P061-T6: terminalCardStructuredOptions & TERMINAL_RECOVERY_ACTION_OPTIONS carry explicit actions and outcome facts", () => {
    for (const opt of TERMINAL_RECOVERY_ACTION_OPTIONS) {
      expect(opt.action).toBeTruthy();
      expect(opt.outcomeSummary).toBeTruthy();
    }
    for (const resume of [false, true]) {
      const pack = terminalCardStructuredOptions(resume, false, resume ? "collect" : null);
      for (const opt of pack.structuredOptions) {
        expect(opt.action).toBeTruthy();
        expect(opt.outcomeSummary).toBeTruthy();
      }
      const card = buildMissionOwnerHumanInputDecisionCard(cardSpec({
        workflowRunId: resume ? randomUUID() : null,
        ...pack,
      }));
      expect(() => createOperatorDecisionSchema.parse(card)).not.toThrow();
      for (const opt of card.definition.options) {
        expect(opt.facts.some((f) => f.label === "선택 시 결과" && f.status === "known" && f.value.length > 0)).toBe(true);
      }
    }
  });
});

describeDb("P0-61 human card DB integration (dead-target, chokepoint, P0-53 auto-cancel)", () => {
  let pg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("p061-human-card-");
    db = createDb(pg.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await pg?.cleanup();
  });

  async function seedWorld(stepError: string) {
    const companyId = randomUUID(), ownerAgentId = randomUUID(), missionId = randomUUID();
    const workflowId = randomUUID(), workflowRunId = randomUUID(), oversightIssueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "P061 Co", issuePrefix: randomUUID().slice(0, 6).toUpperCase() });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "xikhar/papercr", status: "active" });
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Collect", stepsJson: [] });
    await insertFrozenWorkflowRun(db, { id: workflowRunId, workflowId, companyId, missionId, status: "failed", completedAt: new Date() });
    await db.insert(issues).values({
      id: oversightIssueId, companyId, missionId, title: "[OVERSIGHT] RES-13569",
      status: "in_progress", originKind: "mission_main_executor_oversight", assigneeAgentId: ownerAgentId,
    });
    await db.insert(workflowStepRuns).values({
      workflowRunId, stepId: "collect", status: "failed", issueId: null, lastDispatchErrorSummary: stepError,
    });
    return { companyId, ownerAgentId, missionId, workflowRunId, oversightIssueId };
  }

  it.each([
    'COLLECT_HTTP_404: {"targetStatus":404,"url":"https://github.com/xikhar/papercr"}',
    "404 Not Found: repository not found for https://github.com/xikhar/papercr",
  ])("P061-T4: RES-13569 404 (%s) emits cancel-recommended options, omits restart + scope, and preserves workflowRunId", async (stepError) => {
    const w = await seedWorld(stepError);
    const res = await ensureDeadTargetHumanEscalation(db, {
      companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
      loopKey: "tool_recovery_target_missing",
      anchors: [{ id: w.oversightIssueId, status: "in_progress", title: "[OVERSIGHT] RES-13569", identifier: "RES-13569" }],
      ownerActionIssueId: w.oversightIssueId, sourceIssueId: null,
      reason: "Tool recovery repeated no_op(target_missing) 3 times.", evidence: "repeats=3",
    });
    expect(res).toEqual({ ensured: true, reason: "card-created" });
    const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));
    expect(card!.sourceContext.workflowRunId).toBe(w.workflowRunId);
    expect(card!.definition.options.map((o) => o.id)).toEqual(["cancel-mission", "retry-revised-input", "replan-mission"]);
    expect(card!.definition.options.find((o) => o.recommended)?.id).toBe("cancel-mission");
    expect(card!.definition.approvedScope).not.toContain(WORKFLOW_RESTART_FROM_START_SCOPE);
    expect(JSON.stringify(card!.definition.options)).not.toContain("처음부터 새 실행 시작");
    for (const opt of card!.definition.options) {
      expect(opt.facts.some((f) => f.label === "선택 시 결과" && f.status === "known")).toBe(true);
    }
  });

  it.each([
    ["invalid_url", "ssrf_scheme_blocked: ERR_INVALID_URL", ["retry-revised-input", "cancel-mission", "replan-mission"]],
    ["auth_missing", "HTTP 401 unauthorized missing_credentials", ["retry-revised-input", "reassign-owner", "cancel-mission"]],
    ["missing_grant", "HTTP 403 forbidden insufficient_scope", ["retry-revised-input", "reassign-owner", "cancel-mission"]],
  ] as const)("P061-T5: %s emits context-specific retry-revised-input recommended options without restart", async (_cls, stepError, expectedIds) => {
    const w = await seedWorld(stepError);
    await ensureDeadTargetHumanEscalation(db, {
      companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
      loopKey: "tool_recovery_target_missing",
      anchors: [{ id: w.oversightIssueId, status: "in_progress", title: "[OVERSIGHT]", identifier: "RES-13570" }],
      ownerActionIssueId: w.oversightIssueId, sourceIssueId: null, reason: "step failed", evidence: "repeats=3",
    });
    const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));
    expect(card!.definition.options.map((o) => o.id)).toEqual([...expectedIds]);
    expect(card!.definition.options.find((o) => o.recommended)?.id).toBe("retry-revised-input");
    expect(card!.definition.options.some((o) => o.id === WORKFLOW_RESTART_FROM_START_OPTION_ID)).toBe(false);
    expect(card!.definition.approvedScope).not.toContain(WORKFLOW_RESTART_FROM_START_SCOPE);
  });

  it("P061-T7: operator-decision-create strips restart + scope on 404 step error and preserves P0-41 artifact/zero-option/dedup", async () => {
    const w = await seedWorld('{"targetStatus":404,"url":"https://github.com/xikhar/papercr"}');
    const svc = operatorDecisionWriteService(db);
    const humanReview = {
      schemaVersion: "human-review-v1" as const, decisionSubject: "Test",
      evidence: [{ label: "Step log", href: "/issues/failed", location: "step collect" }],
      interpretation: "Test", impact: { ifApproved: "a", ifRejected: "b", ifWrong: "c" },
      unresolvedFacts: [], questions: ["Proceed?"], recommendedNextStep: "next", requiredReviewer: "human-operator",
    };
    const baseInput = (requestKey: string, options: { id: string; label: string }[]) => ({
      schemaVersion: 1 as const, requestKey, priority: "high" as const, interactionType: "single_select" as const,
      title: "Direct create", description: "Direct create test", sourceType: "workflow_validation", sourceId: randomUUID(),
      sourceContext: {
        missionId: w.missionId, workflowId: null, workflowRunId: w.workflowRunId, artifactRefs: [],
        targetSnapshot: { workflowRunId: w.workflowRunId }, rootCause: "collect_404",
      },
      issueId: w.oversightIssueId, continuationMode: "issue_current_assignee" as const,
      definition: {
        options: options.map((o) => ({ ...o, description: null, facts: [], evidenceRefs: [] })),
        actions: [{ id: "submit", label: "제출", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true }],
        selection: { min: 1, max: 1 }, comment: { mode: "optional" as const, label: "사유", placeholder: null, maxLength: 500 },
        approvedScope: ["operator_decision.resolve", WORKFLOW_RESTART_FROM_START_SCOPE], forbiddenScope: [], humanReview,
      },
    });

    const created = await svc.create(w.companyId, baseInput(`p061-chokepoint:${randomUUID()}`, [
      { id: WORKFLOW_RESTART_FROM_START_OPTION_ID, label: "처음부터 새 실행 시작" },
      { id: "cancel-mission", label: "미션 취소" },
    ]), { type: "agent", id: w.ownerAgentId });
    expect(created.decision.definition.options.map((o) => o.id)).toEqual(["cancel-mission"]);
    expect(created.decision.definition.approvedScope).toEqual(["operator_decision.resolve"]);

    const dedup = await svc.create(w.companyId, baseInput(`p061-dedup:${randomUUID()}`, [
      { id: WORKFLOW_RESTART_FROM_START_OPTION_ID, label: "처음부터 새 실행 시작" },
      { id: "cancel-mission", label: "미션 취소" },
    ]), { type: "agent", id: w.ownerAgentId });
    expect(dedup).toMatchObject({ replayed: true, deduplicated: true, decision: { id: created.decision.id } });

    await svc.cancel(created.decision.id, { type: "user", id: "board" }, "clear pending");
    await db.insert(issueWorkProducts).values({ companyId: w.companyId, issueId: w.oversightIssueId, type: "artifact", provider: "local_file", title: "out.json", status: "active" });
    const soleRestart = await svc.create(w.companyId, baseInput(`p061-sole:${randomUUID()}`, [
      { id: WORKFLOW_RESTART_FROM_START_OPTION_ID, label: "재시작" },
    ]), { type: "agent", id: w.ownerAgentId });
    expect(soleRestart.decision.definition.options.map((o) => o.id)).toEqual([WORKFLOW_RESTART_FROM_START_OPTION_ID]);
  });

  it("P061-T8: auto-cancels 404 dead-target card via P0-53 when its workflowRunId is resumed", async () => {
    const w = await seedWorld("HTTP 404 repository not found");
    await ensureDeadTargetHumanEscalation(db, {
      companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
      loopKey: "tool_recovery_target_missing",
      anchors: [{ id: w.oversightIssueId, status: "in_progress", title: "[OVERSIGHT]", identifier: "RES-13569" }],
      ownerActionIssueId: w.oversightIssueId, sourceIssueId: null, reason: "404", evidence: "repeats=3",
    });
    const cancelRes = await db.transaction((tx) =>
      cancelRunFailureEscalationCardsForResumedRun(tx, {
        companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId,
        trigger: "checkpoint_rerun", now: new Date(),
      }),
    );
    expect(cancelRes.cancelled).toBe(1);
    const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));
    expect(card!.status).toBe("cancelled");
  });
});
