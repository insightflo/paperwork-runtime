// [S3-5 request changes] Stage A1 — 카드 계약의 순수 계층 단위 테스트.
// ① 공유 스키마: decisionTemplate.allowRequestChanges({producerStepId, maxRounds}) 검증(엄격).
// ② 게이트 분류: 해결된 카드의 순수 request_changes 선택 → {action:"rework"} (구조화 option id 가
//    권위 — 코멘트 텍스트·자연어는 결코 파싱하지 않는다, 규칙 8/9).
// ③ 재개 지시문: rework → stepAction "request_changes_rework" + reasonCode human_decision_request_changes.
// ④ 오버레이: rework 로 해결된 카드는 pending 표시(거절 아님 — 지역 재작업 진행 중).
import { describe, expect, it } from "vitest";
import {
  workflowHumanWaitDecisionTemplateSchema,
  workflowHumanWaitRequestChangesSchema,
} from "@paperwork/shared/validators/workflow";
import {
  buildHumanWaitStepDirective,
} from "../services/workflow/control-flow/human-wait-resume.js";
import { attachStepRunHumanWaitDecisions } from "../services/workflow/step-run-decision-overlay.js";
import type { OperatorDecisionOverlayRow } from "../services/workflow/step-run-decision-overlay.js";
import {
  HUMAN_WAIT_APPROVE_OPTION_ID,
  HUMAN_WAIT_REJECT_OPTION_ID,
  HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID,
  classifyHumanWaitDecisionRow,
} from "../services/workflow/control-flow/human-wait-gate.js";
import type { OperatorDecisionResultJson, Db } from "@paperwork/db";

function resolvedResult(selectedOptionIds: string[], comment: string | null = null): OperatorDecisionResultJson {
  return { actionId: "submit", outcome: "submit", selectedOptionIds, comment };
}

describe("workflowHumanWaitDecisionTemplateSchema allowRequestChanges (A1)", () => {
  it("parses a valid allowRequestChanges payload", () => {
    expect(workflowHumanWaitDecisionTemplateSchema.parse({
      title: "Review draft",
      allowRequestChanges: { producerStepId: "produce-draft", maxRounds: 2 },
    })).toEqual({
      title: "Review draft",
      allowRequestChanges: { producerStepId: "produce-draft", maxRounds: 2 },
    });
  });

  it("keeps the template optional — absent means today's card, byte for byte", () => {
    expect(workflowHumanWaitDecisionTemplateSchema.parse({ title: "Only approve" })).toEqual({
      title: "Only approve",
    });
    expect(workflowHumanWaitDecisionTemplateSchema.safeParse({
      allowRequestChanges: { producerStepId: "p", maxRounds: 0 },
    }).success).toBe(false);
    expect(workflowHumanWaitDecisionTemplateSchema.safeParse({
      allowRequestChanges: { producerStepId: "p", maxRounds: 6 },
    }).success).toBe(false);
    expect(workflowHumanWaitDecisionTemplateSchema.safeParse({
      allowRequestChanges: { producerStepId: " ", maxRounds: 1 },
    }).success).toBe(false);
    expect(workflowHumanWaitRequestChangesSchema.safeParse({
      producerStepId: "p", maxRounds: 1, extra: true,
    }).success).toBe(false);
  });
});

describe("classifyHumanWaitDecisionRow request_changes (A1)", () => {
  it("classifies a pure request_changes selection as rework", () => {
    expect(classifyHumanWaitDecisionRow({
      status: "resolved",
      result: resolvedResult([HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "Fix the intro section"),
    })).toEqual({ action: "rework", resolution: "request_changes" });
  });

  it("keeps approve/reject precedence and fails closed on mixtures", () => {
    expect(classifyHumanWaitDecisionRow({
      status: "resolved",
      result: resolvedResult([HUMAN_WAIT_APPROVE_OPTION_ID]),
    })).toEqual({ action: "resume", resolution: "approved" });
    expect(classifyHumanWaitDecisionRow({
      status: "resolved",
      result: resolvedResult([HUMAN_WAIT_REJECT_OPTION_ID]),
    })).toEqual({ action: "fail", resolution: "rejected" });
    // Single-select contract cannot produce mixtures; approve keeps its existing
    // precedence over every other selection, and reject still fails closed.
    expect(classifyHumanWaitDecisionRow({
      status: "resolved",
      result: resolvedResult([HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID, HUMAN_WAIT_APPROVE_OPTION_ID]),
    })).toEqual({ action: "resume", resolution: "approved" });
    expect(classifyHumanWaitDecisionRow({
      status: "resolved",
      result: resolvedResult([HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID, HUMAN_WAIT_REJECT_OPTION_ID]),
    })).toEqual({ action: "fail", resolution: "rejected" });
  });

  it("never derives rework from the comment text or an unknown option", () => {
    expect(classifyHumanWaitDecisionRow({
      status: "resolved",
      // The comment alone (no structured option) is never authority.
      result: resolvedResult(["approve"], "please change something"),
    })).toEqual({ action: "resume", resolution: "approved" });
    expect(classifyHumanWaitDecisionRow({
      status: "resolved",
      result: resolvedResult(["request-changes-typo"]),
    })).toEqual({ action: "fail", resolution: "rejected" });
  });
});

describe("buildHumanWaitStepDirective rework (A1)", () => {
  const context = { workflowRunId: "run-1", stepKey: "wait-1", generation: 4 };

  it("maps a rework gate verdict to the request_changes_rework directive", () => {
    expect(buildHumanWaitStepDirective({
      action: "rework",
      resolution: "request_changes",
      decisionId: "dec-1",
      requestKey: "human-wait:c:run-1:wait-1:4",
    }, context)).toEqual({
      ...context,
      stepAction: "request_changes_rework",
      shouldDispatchRun: false,
      shouldWakeDownstream: false,
      decisionId: "dec-1",
      requestKey: "human-wait:c:run-1:wait-1:4",
      reasonCode: "human_decision_request_changes",
    });
  });
});

describe("step-run decision overlay shows request_changes as pending (A1)", () => {
  it("displays a resolved request_changes card as pending, not rejected", async () => {
    const resolvedAt = new Date("2026-12-24T01:02:03.000Z");
    const row: OperatorDecisionOverlayRow = {
      decisionId: "d-reqchg",
      issueId: null,
      workflowRunId: "run-1",
      status: "resolved",
      result: resolvedResult([HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "please revise"),
      createdAt: new Date("2026-12-24T01:00:00.000Z"),
      resolvedAt,
    };
    const db = { select: () => ({ from: () => ({ where: () => ({ orderBy: () => Promise.resolve([row]) }) }) }) } as unknown as Db;
    const [result] = await attachStepRunHumanWaitDecisions(db, "company-1", [
      { workflowRunId: "run-1", issueId: null },
    ]);
    expect(result.humanWaitDecision?.status).toBe("pending");
  });
});
