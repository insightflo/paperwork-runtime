// server/src/__tests__/rework-contract-surgical-revision.test.ts
//
// [purpose] 재작업 계약의 외과수술적 수정 지시(surgical revision) 계약 검증.
//   QA 반려 → 생산자 재작업 시 "잘 된 부분은 그대로 두고 지적된 부분(+직접 영향 부분)만 고친다"
//   는 지시가 (1) 계약 requiredActions(런타임 브리프에 주입되는 실행 지시)과 (2) 생산자 이슈
//   댓글(전문 표시) 모두에 존재함을 보장한다.
// [brief 렌더 제약] adapter-utils runtime-brief-rework-section 은 requiredActions 를 처음 4개만
//   (컴팩트 헤더는 3개만, 항목당 260자 절단) 렌더링한다. 따라서 외과수술 지시는 반드시
//   앞순서(index ≤ 2)에 위치하고 각 항목은 260자 이하여야 실제 에이전트에게 보인다.

import { describe, expect, it } from "vitest";
import {
  buildWorkflowReworkContract,
  readWorkflowReworkContract,
  renderWorkflowReworkComment,
} from "../services/workflow/control-flow/rework-contract.js";

const BRIEF_MAX_ACTIONS = 4;
const BRIEF_COMPACT_MAX_ACTIONS = 3;
const BRIEF_LINE_TRUNCATE = 260;

const SURGICAL_MARKER = "Revise surgically";

function build() {
  return buildWorkflowReworkContract({
    producerStepId: "produce-final-output",
    qaFeedbacks: [
      { qaStepId: "qa-validate-output", qaIssueId: "RES-100", feedback: "internal artifact path exposed in the output" },
    ],
    currentIteration: 0,
    maxIterations: 2,
    dependencyArtifacts: "- collect: /srv/out/sources.json",
    producerIssueInstruction: "produce the report",
    producerWorkProducts: [{ title: "report-v1", ref: "/srv/out/report.html" }],
  });
}

describe("workflow rework contract: surgical revision directive", () => {
  it("keeps requiredActions within the runtime-brief render cap (4) and each line within the brief truncation length", () => {
    const contract = build();
    expect(contract.requiredActions.length).toBeLessThanOrEqual(BRIEF_MAX_ACTIONS);
    for (const action of contract.requiredActions) {
      expect(action.length).toBeLessThanOrEqual(BRIEF_LINE_TRUNCATE);
    }
  });

  it("places the surgical directive early enough for the compact brief header (index <= 2)", () => {
    const contract = build();
    const index = contract.requiredActions.findIndex((action) => action.includes(SURGICAL_MARKER));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBeLessThan(BRIEF_COMPACT_MAX_ACTIONS);
  });

  it("the surgical directive is domain-neutral: edit prior products in place, only flagged + dependent parts, no rebuild from scratch", () => {
    const contract = build();
    const surgical = contract.requiredActions.find((action) => action.includes(SURGICAL_MARKER));
    expect(surgical).toBeDefined();
    expect(surgical!).toMatch(/prior registered work products/i);
    expect(surgical!).toMatch(/only what the QA feedback flags/i);
    expect(surgical!).toMatch(/directly depend on it|directly depend/i);
    expect(surgical!).toMatch(/unaffected parts/i);
    expect(surgical!).toMatch(/do not rebuild from scratch|do not rewrite from scratch/i);
  });

  it("keeps engine-level contract strings free of document-only vocabulary (generic agent-team system)", () => {
    const contract = build();
    const comment = renderWorkflowReworkComment(contract);
    const surfaces = [...contract.requiredActions, comment];
    for (const surface of surfaces) {
      // 문서 전용 어휘(TOC/목차/섹션/표)는 정의 레벨 지침에만 허용 — 엔진 계약은 전 워크플로 공통이다.
      expect(surface).not.toMatch(/TOC|table of contents/i);
      expect(surface).not.toMatch(/\bsections\b/i);
      expect(surface).not.toMatch(/index\.html|report\.md|발행|publish/i);
    }
  });

  it("preserves the non-regression required actions (primary instruction, no premature close, verify existing artifact)", () => {
    const contract = build();
    expect(contract.requiredActions.some((a) => /primary instruction for the current run/i.test(a))).toBe(true);
    expect(contract.requiredActions.some((a) => /Do not close as already complete/i.test(a))).toBe(true);
    expect(contract.requiredActions.some((a) => /verify it satisfies the feedback and register/i.test(a))).toBe(true);
  });

  it("renders a full surgical-revision section in the producer issue comment (untruncated guidance)", () => {
    const comment = renderWorkflowReworkComment(build());
    expect(comment).toContain("### How to apply this rework (surgical revision)");
    expect(comment).toMatch(/load the current output and edit it in place/i);
    expect(comment).toMatch(/do not regenerate the work product from scratch/i);
    expect(comment).toMatch(/directly depends on the changed part/i);
    expect(comment).toMatch(/derived values, aggregates, summaries, indexes, or references/i);
    expect(comment).toMatch(/Keep unaffected parts exactly as they are/i);
    expect(comment).toMatch(/wholesale rewrite that discards accepted work is itself a rework failure/i);
  });

  it("round-trips the surgical directive through readWorkflowReworkContract", () => {
    const contract = build();
    const restored = readWorkflowReworkContract(JSON.parse(JSON.stringify(contract)));
    expect(restored).not.toBeNull();
    expect(restored!.requiredActions).toEqual(contract.requiredActions);
    expect(restored!.requiredActions.some((a) => a.includes(SURGICAL_MARKER))).toBe(true);
  });
});

describe("workflow rework comment: finding-label note (S1-50)", () => {
  // S1-50: the finding id in parentheses is a display label only. The comment must tell the
  // producer directly (once per comment, right after the first findings heading) not to search
  // files or code for it. Producer-addressed; the id stays visible (reused by the reviewer on
  // recheck), so the text must not call it meaningless. The runtime never parses this text.
  const NOTE_EN = "Note: the finding name in parentheses below is only a label that tells the findings apart — do not search files or code for it; correct the work product from the finding description.";
  const NOTE_KO = "안내: 각 항목의 괄호 안 이름은 지적 항목을 구별하는 라벨일 뿐입니다 — 파일이나 코드에서 이 이름을 검색하지 말고, 항목 설명에 따라 작업 산출물을 수정하세요.";

  function countOf(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
  }

  type QaFeedbackInput = Parameters<typeof buildWorkflowReworkContract>[0]["qaFeedbacks"][number];

  function contractWith(...qaFeedbacks: QaFeedbackInput[]): ReturnType<typeof buildWorkflowReworkContract> {
    return buildWorkflowReworkContract({
      producerStepId: "produce-final-output",
      qaFeedbacks,
      currentIteration: 0,
      maxIterations: 2,
      producerIssueInstruction: "produce the report",
      producerWorkProducts: [{ title: "report-v1", ref: "/srv/out/report.html" }],
    });
  }

  const artifactFindings = [{ id: "f-1", summary: "internal artifact path exposed in the output", layer: "artifact" as const }];

  it("en (default): note appears exactly once, directly after the first findings heading", () => {
    const contract = contractWith({ qaStepId: "qa-validate-output", qaIssueId: "RES-100", feedback: "REQUEST_CHANGES: fix the flagged items.", findings: artifactFindings });
    const comment = renderWorkflowReworkComment(contract);
    expect(countOf(comment, NOTE_EN)).toBe(1);
    expect(comment).not.toContain(NOTE_KO);
    const lines = comment.split("\n");
    const headingIdx = lines.findIndex((line) => line.startsWith("#### QA findings"));
    expect(headingIdx).toBeGreaterThanOrEqual(0);
    expect(lines[headingIdx + 1]).toBe(NOTE_EN);   // directly after the findings heading, one line
    expect(comment.indexOf("(f-1)")).toBeGreaterThan(comment.indexOf(NOTE_EN));  // finding items stay below the note
  });

  it("ko: same note in Korean, directly after the Korean findings heading", () => {
    const contract = contractWith({ qaStepId: "qa-validate-output", qaIssueId: "RES-100", feedback: "REQUEST_CHANGES: fix the flagged items.", findings: artifactFindings });
    const comment = renderWorkflowReworkComment(contract, "ko");
    expect(countOf(comment, NOTE_KO)).toBe(1);
    expect(comment).not.toContain(NOTE_EN);
    const lines = comment.split("\n");
    const headingIdx = lines.findIndex((line) => line.startsWith("#### 검증 지적 항목"));
    expect(headingIdx).toBeGreaterThanOrEqual(0);
    expect(lines[headingIdx + 1]).toBe(NOTE_KO);
  });

  it("several rejecting QAs with findings: note once per comment, after the first findings heading only", () => {
    const contract = contractWith(
      { qaStepId: "qa-1", qaIssueId: "R-1", feedback: "REQUEST_CHANGES: first QA fixes.", findings: [{ id: "f-1", summary: "first finding", layer: "artifact" }] },
      { qaStepId: "qa-2", qaIssueId: "R-2", feedback: "REQUEST_CHANGES: second QA fixes.", findings: [{ id: "f-2", summary: "second finding", layer: "artifact" }] },
    );
    const comment = renderWorkflowReworkComment(contract);
    expect(countOf(comment, NOTE_EN)).toBe(1);
    const lines = comment.split("\n");
    const firstHeadingIdx = lines.findIndex((line) => line.startsWith("#### Findings from QA 1"));
    expect(firstHeadingIdx).toBeGreaterThanOrEqual(0);
    expect(lines[firstHeadingIdx + 1]).toBe(NOTE_EN);
    // the second QA's findings heading carries no note
    const secondHeadingIdx = lines.findIndex((line) => line.startsWith("#### Findings from QA 2"));
    expect(secondHeadingIdx).toBeGreaterThan(firstHeadingIdx);
    expect(lines[secondHeadingIdx + 1]).not.toBe(NOTE_EN);
    // each finding id stays exactly once — the note adds no parenthesis token
    for (const id of ["f-1", "f-2"]) expect(countOf(comment, `(${id})`)).toBe(1);
  });

  it("no findings: comment stays note-free and byte-identical to the legacy render", () => {
    const contract = contractWith({ qaStepId: "qa-validate-output", qaIssueId: "RES-100", feedback: "REQUEST_CHANGES: internal artifact path exposed in the output" });
    const comment = renderWorkflowReworkComment(contract);
    expect(comment).not.toContain(NOTE_EN);
    expect(comment).not.toContain(NOTE_KO);
    expect(comment).not.toContain("#### QA findings");   // no findings section at all
    // pre-existing comment structure intact
    expect(comment).toContain("## Workflow QA rework request");
    expect(comment).toContain("REQUEST_CHANGES: internal artifact path exposed in the output");
    expect(comment).toContain("### How to apply this rework (surgical revision)");
  });
});
