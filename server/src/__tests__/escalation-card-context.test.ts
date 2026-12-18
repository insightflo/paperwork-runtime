import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { OperatorDecisionOption } from "@paperwork/shared/types/operator-decision";
import { validateAndHashOperatorDecisionCreate } from "../services/operator-decision-result.js";
import { buildFailureContextCardOptions } from "../services/missions/human-card-options-contract.js";
import {
  buildMissionOwnerHumanInputDecisionCard,
  buildPreContextualMissionOwnerHumanInputDecisionCard,
  SYMPTOM_EVIDENCE_POINTER,
  type MissionOwnerHumanInputCardSpec,
} from "../services/missions/mission-owner-human-input-card.js";
import { buildLegacyMissionOwnerHumanInputDecisionCardVariants } from "../services/missions/mission-owner-human-input-card-precompact.js";
import {
  applyContextualRecommendation,
  buildContextualFallbackOptions,
  contextualizeEscalationFailure,
} from "../services/missions/escalation-card-context.js";

function baseSpec(overrides: Partial<MissionOwnerHumanInputCardSpec> = {}): MissionOwnerHumanInputCardSpec {
  return {
    companyId: randomUUID(),
    missionId: randomUUID(),
    ownerActionIssueId: randomUUID(),
    ownerActionIssueStatus: "in_progress",
    requestedByAgentId: randomUUID(),
    decisionEventId: randomUUID(),
    decision: "escalate",
    workflowRunId: randomUUID(),
    ...overrides,
  };
}

function decisionOptions(): OperatorDecisionOption[] {
  return ["resume-this-run", "retry-revised-input", "replan-mission"].map((id) => ({
    id, label: id, description: null, facts: [], evidenceRefs: [],
  }));
}

describe("CARD-1a deterministic escalation card contextualization & moi2 hash compatibility", () => {
  it("contextualizes generate-image HTTP 502 escalations in Korean with non-restart recommendation", () => {
    const card = buildMissionOwnerHumanInputDecisionCard(baseSpec({
      reason: "generate-image failed with HTTP 502 Bad Gateway after 8 retries",
      nextAction: "Select a recovery path for the failed generate-image step.",
      evidence: "upstream returned 502 Bad Gateway",
      structuredOptions: [
        { id: "restart-workflow-from-start", action: "restart_from_start", label: "처음부터 재시작", outcomeSummary: "새 실행을 처음부터 시작합니다." },
        { id: "resume-this-run", action: "resume_run", label: "실패 단계 재개", outcomeSummary: "실패 단계부터 다시 실행합니다." },
        { id: "retry-revised-input", action: "revise_input_retry", label: "입력 수정 후 재시도", outcomeSummary: "수정된 입력으로 재시도합니다." },
      ],
    }));

    expect(card.title).toContain("generate-image HTTP 502 오류");
    const hr = card.definition.humanReview!;
    expect(hr.symptom).toContain("generate-image");
    expect(hr.symptom).toContain("502");
    expect(hr.symptom).not.toContain(SYMPTOM_EVIDENCE_POINTER);
    expect(hr.recommendedNextStep).not.toMatch(/Select a recovery path/i);
    expect(hr.recommendedNextStep).toMatch(/[가-힣]/);

    const recommended = card.definition.options.filter((o) => o.recommended === true);
    expect(recommended).toHaveLength(1);
    expect(recommended[0]!.id).toBe("resume-this-run");
    expect(recommended[0]!.id).not.toBe("restart-workflow-from-start");
    expect(recommended[0]!.recommendationReason).toBeTruthy();
  });

  it("classifies timeout/429, QA verification mismatch, and tool runtime error cleanly", () => {
    const rate = contextualizeEscalationFailure({ reason: "HTTP 429 Too Many Requests rate limit exceeded 4x" });
    expect(rate?.failureKind).toBe("upstream_timeout_rate_limit");
    expect(rate?.preferredOptionIds).not.toContain("restart-workflow-from-start");

    const qa = contextualizeEscalationFailure({ reason: "QA verification mismatch: structural_gate request_changes" });
    expect(qa?.failureKind).toBe("qa_verification_mismatch");
    expect(qa?.preferredOptionIds[0]).toBe("retry-revised-input");

    const rt = contextualizeEscalationFailure({ reason: "render-pdf tool failed with exit code 1" });
    expect(rt?.failureKind).toBe("tool_runtime_error");
    expect(rt?.toolOrStepLabel).toBe("render-pdf");
  });

  it("preserves exact byte-identical output for no-signal escalate and request_input cards", () => {
    const noSignal = baseSpec({ reason: "운영자 확인이 필요합니다", nextAction: "방향을 선택해 주세요" });
    expect(buildMissionOwnerHumanInputDecisionCard(noSignal))
      .toEqual(buildPreContextualMissionOwnerHumanInputDecisionCard(noSignal));

    const reqInput = baseSpec({ decision: "request_input", reason: "HTTP 502 발생", nextAction: "승인 여부 확인" });
    expect(buildMissionOwnerHumanInputDecisionCard(reqInput))
      .toEqual(buildPreContextualMissionOwnerHumanInputDecisionCard(reqInput));
  });

  it("preserves live A1 moi2 structured-option card requestHash via legacy variants (zero 409)", () => {
    const spec = baseSpec({
      lifetimeId: randomUUID(),
      reason: "generate-image HTTP 502 Bad Gateway after 8 retries",
      nextAction: "Select a recovery path for failed step",
      structuredOptions: [
        { id: "resume-this-run", action: "resume_run", label: "실패 단계 재개", description: "실패 단계만 재개", outcomeSummary: "실패 단계를 이어서 실행합니다." },
        { id: "retry-revised-input", action: "revise_input_retry", label: "입력 보완 재시도", description: "입력 수정 후 실행", outcomeSummary: "보완된 입력으로 다시 실행합니다." },
      ],
    });
    const preCard = buildPreContextualMissionOwnerHumanInputDecisionCard(spec);
    const currentCard = buildMissionOwnerHumanInputDecisionCard(spec);
    expect(currentCard.title).not.toBe(preCard.title);

    const preHash = validateAndHashOperatorDecisionCreate(preCard).requestHash;
    const legacyVariants = buildLegacyMissionOwnerHumanInputDecisionCardVariants(spec);
    const legacyHashes = legacyVariants.map((v) => validateAndHashOperatorDecisionCreate(v).requestHash);
    expect(legacyHashes).toContain(preHash);
  });

  it("builds contextual non-restart fallback options via buildFailureContextCardOptions", () => {
    const res = buildFailureContextCardOptions({
      failureClass: null,
      hasFailedRun: true,
      failureContext: "generate-image HTTP 502 Bad Gateway",
    });
    expect(res.recommendedOptionId).toBe("resume-this-run");
    expect(res.recommendedOptionId).not.toBe("restart-workflow-from-start");
    expect(res.structuredOptions.some((o) => o.id === "resume-this-run" && o.recommended === true)).toBe(true);
  });

  it.each([
    "generate-image HTTP 503 Service Unavailable",
    "fetch-data HTTP 429 Too Many Requests rate limit",
    "per_call_time_fuse_exceeded",
  ])("gates contextual resume recommendation when resume preview is ineligible: %s", (reason) => {
    const ctx = contextualizeEscalationFailure({ reason });
    expect(ctx).toBeTruthy();
    const gated = applyContextualRecommendation(decisionOptions(), ctx!, false);
    expect(gated.some((option) => option.id === "resume-this-run")).toBe(false);
    expect(gated.filter((option) => option.recommended === true).map((option) => option.id)).toEqual(["retry-revised-input"]);

    const fallback = buildContextualFallbackOptions({ failureContext: reason, hasFailedRun: true, resumeEligible: false });
    expect(fallback?.structuredOptions.some((option) => option.id === "resume-this-run")).toBe(false);
    expect(fallback?.recommendedOptionId).toBe("retry-revised-input");
    expect(fallback?.structuredOptions.filter((option) => option.recommended === true).map((option) => option.id)).toEqual(["retry-revised-input"]);

    const viaFailureContext = buildFailureContextCardOptions({
      failureClass: null, hasFailedRun: true, failureContext: reason, resumeEligible: false,
    });
    expect(viaFailureContext.structuredOptions.some((option) => option.id === "resume-this-run")).toBe(false);
    expect(viaFailureContext.recommendedOptionId).toBe("retry-revised-input");
  });

  it("removes even an explicit static resume recommendation when resume preview is ineligible", () => {
    const ctx = contextualizeEscalationFailure({ reason: "generate-image HTTP 503 Service Unavailable" })!;
    const explicit = decisionOptions().map((option) => option.id === "resume-this-run"
      ? { ...option, recommended: true, recommendationReason: "producer selected resume" }
      : option);
    const gated = applyContextualRecommendation(explicit, ctx, false);
    expect(gated.some((option) => option.id === "resume-this-run")).toBe(false);
    expect(gated.filter((option) => option.recommended === true).map((option) => option.id)).toEqual(["retry-revised-input"]);
  });

  it("removes prebuilt static resume options from mission owner cards when ineligible", () => {
    const card = buildMissionOwnerHumanInputDecisionCard(baseSpec({
      reason: "운영자 확인이 필요합니다",
      nextAction: "방향을 선택해 주세요",
      resumeEligible: false,
      structuredOptions: [
        { id: "resume-this-run", action: "resume_run", label: "실패 단계 재개", outcomeSummary: "실패 단계부터 다시 실행합니다.", recommended: true, recommendationReason: "producer selected resume" },
        { id: "retry-revised-input", action: "revise_input_retry", label: "입력 수정 후 재시도", outcomeSummary: "수정된 입력으로 재시도합니다." },
        { id: "replan-mission", action: "replan_mission", label: "재계획", outcomeSummary: "계획을 다시 수립합니다." },
      ],
    }));
    expect(card.definition.options.map((option) => option.id)).toEqual(["retry-revised-input", "replan-mission"]);
    expect(card.definition.options.some((option) => option.id === "resume-this-run")).toBe(false);
    expect(card.definition.options.some((option) => option.recommended === true)).toBe(false);
  });

  it("preserves legacy resume recommendation behavior when resumeEligible is true or undefined", () => {
    const reason = "generate-image HTTP 503 Service Unavailable";
    const ctx = contextualizeEscalationFailure({ reason })!;
    const legacy = applyContextualRecommendation(decisionOptions(), ctx);
    expect(applyContextualRecommendation(decisionOptions(), ctx, true)).toEqual(legacy);
    expect(applyContextualRecommendation(decisionOptions(), ctx, undefined)).toEqual(legacy);
    expect(legacy.find((option) => option.id === "resume-this-run")).toMatchObject({ recommended: true });

    const legacyFallback = buildContextualFallbackOptions({ failureContext: reason, hasFailedRun: true });
    for (const resumeEligible of [true, undefined] as const) {
      const fallback = buildContextualFallbackOptions({ failureContext: reason, hasFailedRun: true, resumeEligible });
      expect(fallback).toEqual(legacyFallback);
      expect(fallback?.recommendedOptionId).toBe("resume-this-run");
      expect(fallback?.structuredOptions.some((option) => option.id === "resume-this-run" && option.recommended === true)).toBe(true);
    }
  });

  it("avoids Korean numeric false positives and clips long tool names within 240-char symptom schema limit", () => {
    expect(contextualizeEscalationFailure({ reason: "500건 처리 실패로 확인 요청" })).toBeNull();
    expect(contextualizeEscalationFailure({ reason: "3번 단계 오류(429는 아님)" })).toBeNull();
    const longTool = `fetch-${"a".repeat(260)}`;
    const ctx = contextualizeEscalationFailure({ reason: `${longTool} HTTP 502 Bad Gateway` });
    expect(ctx?.failureKind).toBe("upstream_5xx");
    expect(ctx!.toolOrStepLabel!.length).toBeLessThanOrEqual(40);
    expect(ctx!.symptomKo.length).toBeLessThanOrEqual(240);
    expect(ctx!.titleSuffix.length).toBeLessThanOrEqual(64);
    expect(ctx!.recommendationReason.length).toBeLessThanOrEqual(900);
    // Validate full card creation succeeds against operator-decision schema even with long tool token.
    const card = buildMissionOwnerHumanInputDecisionCard(baseSpec({ reason: `${longTool} HTTP 502 Bad Gateway` }));
    expect(validateAndHashOperatorDecisionCreate(card).requestHash).toBeTruthy();
  });
});
