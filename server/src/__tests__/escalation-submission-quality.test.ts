import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, issues, missions,
  operatorDecisions, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import type { OwnerHumanStructuredOption } from "@paperwork/shared/validators/owner-human-request";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertFrozenMissionRecoveryEvidence } from "./helpers/frozen-workflow-run.js";
import { logger } from "../middleware/logger.js";
import {
  assessEscalationSubmissionQuality,
  isGenericEmptyEscalationText,
} from "../services/missions/escalation-submission-quality.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import { readOwnerHumanRequest } from "../services/missions/owner-human-request-read.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const mvanhornStructuredOptions: OwnerHumanStructuredOption[] = [
  {
    id: "replan-mission", action: "replan_mission",
    label: "근접 후보 github.com/mvanhorn/last30days-skill 대상으로 재계획",
    outcomeSummary: "실존 확인된 mvanhorn/last30days-skill 저장소를 기준으로 수집·분석 계획을 재수립합니다.",
    description: "mvanhorn 계정 공개 저장소 탐색에서 확인된 유일한 근접 후보입니다.",
    evidenceRefs: [{ label: "근접 후보 저장소", href: "https://github.com/mvanhorn/last30days-skill" }],
  },
  {
    id: "retry-revised-input", action: "revise_input_retry",
    label: "운영자가 올바른 GitHub URL 직접 입력 후 재실행",
    outcomeSummary: "운영자가 지정한 새 대상 URL로 수집 단계부터 다시 실행합니다.",
    description: "다른 비공개·외부 저장소 URL이 의도된 경우 직접 입력받습니다.",
    evidenceRefs: [{ label: "실패한 원본 URL(404)", href: "https://github.com/mvanhorn/la" }],
  },
];

describe("ESC-1b escalation submission quality pure assessment", () => {
  it("flags blank, punctuation-only, and Korean/English bare boilerplate in linear time", () => {
    for (const stub of [
      undefined, null, "", "   ", "...", "???", "?!",
      "확인해 주세요", "확인해주세요!", "\"올바른 값을 주세요.\"", "올바른 URL을 입력해 주세요",
      "알려 주세요", "조치해 주세요", "승인해주세요", "검토해 주세요", "도움이 필요합니다",
      "Please check!", "PLEASE PROVIDE A VALID VALUE", "please provide the correct url.",
      "need input", "stuck", "blocked...", "N/A", "tbd", "TODO",
    ]) {
      expect(isGenericEmptyEscalationText(stub), `expected generic: ${String(stub)}`).toBe(true);
    }
    const start = performance.now();
    expect(isGenericEmptyEscalationText(`${"!".repeat(25_000)}확인해 주세요${"?".repeat(25_000)}`)).toBe(true);
    expect(performance.now() - start).toBeLessThan(100);

    for (const concrete of [
      "A", "B", "가",
      "API 키 승인이 필요합니다",
      "외부 계정 권한 확인",
      "github.com/mvanhorn/la 404 — 근접 후보 mvanhorn/last30days-skill 확인",
      "need API key",
    ]) {
      expect(isGenericEmptyEscalationText(concrete), `expected concrete: ${concrete}`).toBe(false);
    }
  });

  it("rejects generic-only pleas and grades enrichment warnings vs complete structured submissions", () => {
    const rejected = assessEscalationSubmissionQuality({
      decision: "escalate", reason: "올바른 값을 주세요", nextAction: "확인해 주세요",
    });
    expect(rejected).toMatchObject({
      status: "rejected_generic_only", isGenericOnly: true,
      hasConcreteStructuredOptions: false, hasRecommendation: false, warnings: ["generic_only_escalation"],
    });
    expect(rejected.guidance).toContain("structuredOptions");

    for (const conciseReason of ["A", "API 키 승인이 필요합니다"]) {
      expect(assessEscalationSubmissionQuality({ decision: "request_input", reason: conciseReason })).toMatchObject({
        status: "needs_enrichment", isGenericOnly: false,
        warnings: ["missing_structured_options", "missing_alternatives_summary"],
      });
    }

    const bareConcrete = assessEscalationSubmissionQuality({
      decision: "request_input", reason: "외부 결제 시크릿 등록이 필요합니다", nextAction: "운영자가 시크릿을 등록해 주세요",
      evidence: JSON.stringify({ schemaVersion: 1, exhausted: true, cause: "missing_external_input" }),
    });
    expect(bareConcrete).toMatchObject({
      status: "needs_enrichment", isGenericOnly: false, hasConcreteStructuredOptions: false,
      hasAlternativesSummary: false, warnings: ["missing_structured_options", "missing_alternatives_summary"],
    });
    expect(bareConcrete.guidance).toBeTruthy();

    const withExhaustionNote = assessEscalationSubmissionQuality({
      decision: "escalate", reason: "외부 결제 게이트웨이 전용 키 누락 — 우회 및 대체 경로 불가 확인", nextAction: "운영자 시크릿 설정",
    });
    expect(withExhaustionNote).toMatchObject({
      status: "needs_enrichment", hasAlternativesSummary: true, warnings: ["missing_structured_options"],
    });

    const missingRec = assessEscalationSubmissionQuality({
      decision: "escalate", reason: "github.com/mvanhorn/la 404 확인", structuredOptions: mvanhornStructuredOptions,
    });
    expect(missingRec).toMatchObject({
      status: "needs_enrichment", hasConcreteStructuredOptions: true,
      hasRecommendation: false, hasAlternativesSummary: true, warnings: ["missing_recommendation"],
    });

    const complete = assessEscalationSubmissionQuality({
      decision: "escalate", reason: "github.com/mvanhorn/la 404 — 근접 후보 mvanhorn/last30days-skill 탐색 완료",
      structuredOptions: mvanhornStructuredOptions, recommendedOptionId: "replan-mission",
      recommendationReason: "mvanhorn 계정 공개 저장소 중 유일하게 일치하는 실존 후보입니다.",
    });
    expect(complete).toEqual({
      status: "complete", isGenericOnly: false, hasConcreteStructuredOptions: true,
      hasRecommendation: true, hasAlternativesSummary: true, warnings: [], guidance: null,
    });
  });
});

describeDb("ESC-1b live PostgreSQL submission quality gate & lossless 719937e0 card projection", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("esc-1b-quality-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function seedMission719937e0() {
    const companyId = randomUUID(), ownerAgentId = randomUUID(), missionId = randomUUID();
    const sourceIssueId = randomUUID(), ownerActionIssueId = randomUUID(), hbRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "ESC-1b Co", issuePrefix: `ES${companyId.slice(0, 5).toUpperCase()}` });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Research Director", role: "operator", status: "active", adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "Analyze github.com/mvanhorn/la", status: "active" });
    const recovery = await insertFrozenMissionRecoveryEvidence(db, {
      companyId, missionId, stepsJson: [{ id: "collect", name: "Collect repo", dependencies: [] }],
    });
    await db.insert(workflowStepRuns).values({
      workflowRunId: recovery.run.id, stepId: "collect", status: "failed",
      lastDispatchErrorSummary: 'COLLECT_HTTP_404: {"targetStatus":404,"url":"https://github.com/mvanhorn/la"}',
      lastDispatchErrorAt: new Date("2026-12-08T00:00:00Z"),
    });
    await db.insert(issues).values([
      { id: sourceIssueId, companyId, missionId, title: "Collect mvanhorn/la", status: "blocked", originKind: "workflow_execution", originRunId: recovery.run.id, assigneeAgentId: ownerAgentId },
      { id: ownerActionIssueId, companyId, missionId, title: "[Unblock] Collect mvanhorn/la", status: "in_progress", originKind: "mission_main_executor_unblock", originId: sourceIssueId, assigneeAgentId: ownerAgentId },
    ]);
    await db.insert(heartbeatRuns).values({ id: hbRunId, companyId, agentId: ownerAgentId, issueId: ownerActionIssueId, status: "running" });
    await db.update(issues).set({ checkoutRunId: hbRunId }).where(eq(issues.id, ownerActionIssueId));
    return {
      companyId, ownerAgentId, missionId, ownerActionIssueId, hbRunId, evidence: recovery.evidence,
      actor: { actorType: "agent" as const, actorId: ownerAgentId, agentId: ownerAgentId, runId: hbRunId },
    };
  }

  it("rejects bare generic '올바른 값을 주세요' / '확인해 주세요' with HTTP 422 and zero persisted card/event rows", async () => {
    const w = await seedMission719937e0();
    for (const [idx, bareReason] of ["올바른 값을 주세요", "확인해 주세요"].entries()) {
      await expect(submitMissionOwnerDecision({
        db, issueId: w.ownerActionIssueId, actor: w.actor,
        data: {
          decision: "escalate",
          humanRequest: { schemaVersion: 1, requestKey: `bare-generic-${idx}`, expectedCurrentLifetimeId: null },
          reason: bareReason, nextAction: "please check", evidence: w.evidence,
        },
      })).rejects.toMatchObject({
        status: 422,
        details: expect.objectContaining({
          code: "human_card_generic_escalation_rejected",
          qualityWarnings: ["generic_only_escalation"],
          guidance: expect.stringContaining("structuredOptions"),
        }),
      });
    }
    await expect(submitMissionOwnerDecision({
      db, issueId: w.ownerActionIssueId, actor: w.actor,
      data: { decision: "escalate", reason: "   ", evidence: w.evidence },
    })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ code: "human_card_reason_required", qualityWarnings: ["generic_only_escalation"] }),
    });
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId))).toHaveLength(0);
    expect(await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, w.companyId),
      inArray(workflowTransitionEvents.eventType, ["mission_owner_decision", "owner_human_lifetime_v1", "owner_human_current_v1"]),
    ))).toHaveLength(0);
  });

  it("accepts concrete needs_enrichment ask with structured warning log, and projects 719937e0 structuredOptions losslessly", async () => {
    const wWarn = await seedMission719937e0();
    const warnSpy = vi.spyOn(logger, "warn");
    try {
      const enriched = await submitMissionOwnerDecision({
        db, issueId: wWarn.ownerActionIssueId, actor: wWarn.actor,
        data: { decision: "request_input", reason: "외부 API 키 발급 승인이 필요합니다", evidence: wWarn.evidence },
      });
      expect(enriched.submissionQuality).toMatchObject({
        status: "needs_enrichment",
        warnings: ["missing_structured_options", "missing_alternatives_summary"],
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ code: "owner_human_card_quality_warning", missionId: wWarn.missionId }),
        "owner human card accepted with quality warnings",
      );
    } finally {
      warnSpy.mockRestore();
    }

    const w = await seedMission719937e0();
    const recommendationReason = "mvanhorn 공개 저장소 조회 결과 mvanhorn/la는 잘린 오타이며 mvanhorn/last30days-skill이 유일한 실존 근접 후보입니다.";
    const payload = {
      decision: "escalate" as const,
      humanRequest: { schemaVersion: 1 as const, requestKey: "esc-1b-719937e0-complete", expectedCurrentLifetimeId: null },
      reason: "github.com/mvanhorn/la 수집 시 HTTP 404 발생 — 근접 후보 github.com/mvanhorn/last30days-skill 탐색 완료",
      nextAction: "근접 후보 저장소로 재계획할지 새 URL을 직접 입력할지 선택해 주세요.",
      evidence: w.evidence,
      structuredOptions: mvanhornStructuredOptions,
      recommendedOptionId: "replan-mission",
      recommendationReason,
    };
    const submitted = await submitMissionOwnerDecision({ db, issueId: w.ownerActionIssueId, actor: w.actor, data: payload });
    expect(submitted.submissionQuality).toEqual({ status: "complete", warnings: [], guidance: null });
    expect(submitted.operatorDecisionId).toBeTruthy();

    const replay = await submitMissionOwnerDecision({ db, issueId: w.ownerActionIssueId, actor: w.actor, data: payload });
    expect(replay).toEqual(submitted);

    const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, submitted.operatorDecisionId!));
    expect(card?.status).toBe("pending");
    const projectedOptions = card!.definition.options;
    expect(projectedOptions.map((o) => ({ id: o.id, label: o.label, recommended: o.recommended, recommendationReason: o.recommendationReason, evidenceRefs: o.evidenceRefs, facts: o.facts }))).toEqual([
      {
        id: "replan-mission",
        label: mvanhornStructuredOptions[0]!.label,
        recommended: true,
        recommendationReason,
        evidenceRefs: mvanhornStructuredOptions[0]!.evidenceRefs,
        facts: [{ label: "선택 시 결과", value: mvanhornStructuredOptions[0]!.outcomeSummary, status: "known" }],
      },
      {
        id: "retry-revised-input",
        label: mvanhornStructuredOptions[1]!.label,
        recommended: undefined,
        recommendationReason: undefined,
        evidenceRefs: mvanhornStructuredOptions[1]!.evidenceRefs,
        facts: [{ label: "선택 시 결과", value: mvanhornStructuredOptions[1]!.outcomeSummary, status: "known" }],
      },
    ]);

    const current = await readOwnerHumanRequest({ db, companyId: w.companyId, issueId: w.ownerActionIssueId, actor: w.actor });
    expect(current.resubmit?.structuredOptions?.map((o) => o.action)).toEqual(["replan_mission", "revise_input_retry"]);
  });
});
