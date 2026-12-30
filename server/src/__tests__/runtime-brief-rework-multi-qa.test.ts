// server/src/__tests__/runtime-brief-rework-multi-qa.test.ts
//
// [purpose] Rework 1 (Gate 3, brief rework-findings-delivery) — the runtime-brief rework task
//   header must list EVERY rejecting QA in the top task block, not only the last one, when
//   several QAs rejected WITHOUT structured findings (mechanical QA feedback and legacy stored
//   contracts). The old single-line "Latest QA failure" path stays byte-identical for exactly
//   ONE qaFeedback without findings (regression contract, rework-findings-delivery test 4).
import { describe, expect, it } from "vitest";
import { buildPaperclipRuntimeBrief } from "@paperwork/adapter-utils";
import { buildWorkflowReworkTaskHeader } from "../../../packages/adapter-utils/src/runtime-brief-rework-section.js";

// Same shape loop-driver's renderMechicalQaFeedback produces for an issue-less (mechanical) QA.
const MECHANICAL_QA_FEEDBACK = [
  "### Mechanical QA gate feedback: qa-mech",
  "Verdict: REQUEST_CHANGES (mechanical content rules)",
  "Failing checks: https-links insecure links: http://example.com/insecure",
  "Fix the flagged content-rule violations in the registered work product and re-register it.",
].join("\n");

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function topBlock(brief: string): string {
  const start = brief.indexOf("=== CURRENT REWORK TASK");
  const end = brief.indexOf("=== end rework task ===");
  return start >= 0 && end > start ? brief.slice(start, end) : "";
}

describe("workflow rework task header: several rejecting QAs without findings", () => {
  it("mechanical feedback: two rejecting QAs without findings both appear in the top task block", () => {
    const contract = {
      kind: "workflow_qa_rework",
      producerStepId: "produce",
      iterationLabel: "1/2",
      requiredActions: ["Update the deliverable to reflect the REQUEST_CHANGES."],
      qaFeedbacks: [
        { qaStepId: "qa-mech", qaIssueId: null, feedback: MECHANICAL_QA_FEEDBACK },
        { qaStepId: "qa-second", qaIssueId: "Q-2", feedback: "REQUEST_CHANGES: second QA demands different fixes." },
      ],
      dependencyArtifacts: null,
    };
    const text = buildWorkflowReworkTaskHeader(contract).join("\n");
    expect(text).toContain("=== CURRENT REWORK TASK");
    expect(text).toContain("qa-mech");
    expect(text).toContain("https-links insecure links: http://example.com/insecure");
    expect(text).toContain("qa-second");
    expect(text).toContain("second QA demands different fixes");
    // The single-line latest-QA path must not be taken when several QAs rejected.
    expect(text).not.toContain("Latest QA failure");
    // The full runtime brief carries both QAs in the top task block.
    const top = topBlock(buildPaperclipRuntimeBrief({ paperclipWorkflowReworkContract: contract }));
    expect(top).toContain("qa-mech");
    expect(top).toContain("qa-second");
  });

  it("legacy stored contract (no findings field): two rejecting QAs both appear in the top task block", () => {
    const contract = {
      kind: "workflow_qa_rework",
      producerStepId: "produce",
      iterationLabel: "2/2",
      requiredActions: ["Address the REQUEST_CHANGES feedback before completing."],
      qaFeedbacks: [
        { qaStepId: "qa-validate", qaIssueId: "Q-1", feedback: "REQUEST_CHANGES: fix the cited source mismatch." },
        { qaStepId: "qa-style", qaIssueId: "Q-9", feedback: "REQUEST_CHANGES: headings are not in the house style." },
      ],
      dependencyArtifacts: "- upstream: /srv/out/sources.json",
      producerIssueInstruction: "produce the report",
      producerWorkProducts: [{ title: "report-v1", ref: "/srv/out/report.html" }],
    };
    const text = buildWorkflowReworkTaskHeader(contract).join("\n");
    expect(text).toContain("qa-validate");
    expect(text).toContain("fix the cited source mismatch");
    expect(text).toContain("qa-style");
    expect(text).toContain("headings are not in the house style");
    expect(text).not.toContain("Latest QA failure");
  });

  it("one QA with findings and one without: both QAs appear, each exactly once", () => {
    const findings = [
      { id: "q1-a", summary: "headline mismatches the cited source", layer: "artifact" },
      { id: "q1-b", summary: "footer link is dead", layer: "artifact" },
    ];
    const contract = {
      kind: "workflow_qa_rework",
      producerStepId: "produce",
      iterationLabel: "1/2",
      requiredActions: ["Address the REQUEST_CHANGES feedback before completing."],
      qaFeedbacks: [
        { qaStepId: "qa-validate", qaIssueId: "Q-1", feedback: "REQUEST_CHANGES: fix the flagged items.", findings },
        { qaStepId: "qa-mech", qaIssueId: null, feedback: MECHANICAL_QA_FEEDBACK },
      ],
      dependencyArtifacts: null,
    };
    const text = buildWorkflowReworkTaskHeader(contract).join("\n");
    // Findings of the QA that submitted them stay in the fix list.
    expect(text).toContain("(q1-a) headline mismatches the cited source");
    expect(text).toContain("(q1-b) footer link is dead");
    // The QA without findings still appears — its feedback text exactly once.
    expect(countOf(text, "https-links insecure links: http://example.com/insecure")).toBe(1);
    expect(countOf(text, "Fix the flagged content-rule violations")).toBe(1);
    // The QA with findings appears once in the feedback line; each finding id exactly once.
    expect(countOf(text, "REQUEST_CHANGES: fix the flagged items.")).toBe(1);
    for (const finding of findings) expect(countOf(text, `(${finding.id})`)).toBe(1);
  });
});

describe("workflow rework task header: finding-label note (S1-50)", () => {
  // The note lives directly after the "fix EVERY artifact item" line: the id in parentheses is a
  // display label only — the producer must not grep files/code for it (S1-50 incident). Producer-
  // addressed, English (brief convention), single line, no parenthesized token of its own.
  const NOTE = "Note: the finding name in parentheses below is only a label that tells the findings apart — do not search files or code for it; correct the work product from the finding description.";

  it("one QA with findings: note appears exactly once, directly after the fix-EVERY findings line", () => {
    const contract = {
      kind: "workflow_qa_rework",
      producerStepId: "produce",
      iterationLabel: "1/2",
      requiredActions: ["Address the REQUEST_CHANGES feedback before completing."],
      qaFeedbacks: [
        { qaStepId: "qa-validate", qaIssueId: "Q-1", feedback: "REQUEST_CHANGES: fix the flagged items.", findings: [
          { id: "q1-a", summary: "headline mismatches the cited source", layer: "artifact" },
        ] },
      ],
      dependencyArtifacts: null,
    };
    const lines = buildWorkflowReworkTaskHeader(contract);
    const text = lines.join("\n");
    expect(countOf(text, NOTE)).toBe(1);
    const headingIdx = lines.findIndex((line) => line.startsWith("- QA rework findings — fix EVERY artifact item below"));
    expect(headingIdx).toBeGreaterThanOrEqual(0);
    expect(lines[headingIdx + 1]!.trim()).toBe(NOTE);   // directly after the findings line, one line
    expect(text.indexOf("(q1-a)")).toBeGreaterThan(text.indexOf(NOTE));  // finding items stay below the note
  });

  it("several rejecting QAs with findings: note appears exactly once (not per QA)", () => {
    const contract = {
      kind: "workflow_qa_rework",
      producerStepId: "produce",
      iterationLabel: "1/2",
      requiredActions: ["Address the REQUEST_CHANGES feedback before completing."],
      qaFeedbacks: [
        { qaStepId: "qa-validate", qaIssueId: "Q-1", feedback: "REQUEST_CHANGES: fix the flagged items.", findings: [
          { id: "q1-a", summary: "headline mismatches the cited source", layer: "artifact" },
        ] },
        { qaStepId: "qa-second", qaIssueId: "Q-2", feedback: "REQUEST_CHANGES: second QA demands different fixes.", findings: [
          { id: "q2-a", summary: "table column order wrong", layer: "artifact" },
        ] },
      ],
      dependencyArtifacts: null,
    };
    const text = buildWorkflowReworkTaskHeader(contract).join("\n");
    expect(countOf(text, NOTE)).toBe(1);
    // the note adds no parenthesis token: each finding id stays exactly once
    for (const id of ["q1-a", "q2-a"]) expect(countOf(text, `(${id})`)).toBe(1);
    expect(text.indexOf("(q2-a)")).toBeGreaterThan(text.indexOf(NOTE));
  });

  it("absent without findings: legacy single-QA and multi-QA paths stay note-free", () => {
    const legacy = {
      kind: "workflow_qa_rework",
      producerStepId: "produce",
      iterationLabel: "2/2",
      requiredActions: ["Address the REQUEST_CHANGES feedback before completing."],
      qaFeedbacks: [{ qaStepId: "qa-validate", qaIssueId: "Q-1", feedback: "REQUEST_CHANGES: fix the cited source mismatch." }],
      dependencyArtifacts: null,
    };
    expect(countOf(buildWorkflowReworkTaskHeader(legacy).join("\n"), NOTE)).toBe(0);
    const multiNoFindings = {
      ...legacy,
      qaFeedbacks: [
        legacy.qaFeedbacks[0]!,
        { qaStepId: "qa-style", qaIssueId: "Q-9", feedback: "REQUEST_CHANGES: headings are not in the house style." },
      ],
    };
    expect(countOf(buildWorkflowReworkTaskHeader(multiNoFindings).join("\n"), NOTE)).toBe(0);
  });

  it("not cut off by the brief length limits: full note survives the assembled brief next to ~290-char summaries", () => {
    const longFindings = Array.from({ length: 8 }, (_, i) => ({
      id: `art-${i + 1}`,
      summary: `${"S".repeat(285)}#${i + 1}`,
      layer: "artifact",
    }));
    const contract = {
      kind: "workflow_qa_rework",
      producerStepId: "produce",
      iterationLabel: "1/2",
      requiredActions: ["Address the REQUEST_CHANGES feedback before completing."],
      qaFeedbacks: [
        { qaStepId: "qa-validate", qaIssueId: "Q-1", feedback: "REQUEST_CHANGES: fix the flagged items.", findings: longFindings },
      ],
      dependencyArtifacts: null,
    };
    const brief = buildPaperclipRuntimeBrief({ paperclipWorkflowReworkContract: contract });
    expect(countOf(brief, NOTE)).toBe(1);
    const top = topBlock(brief);
    expect(top).toContain(NOTE);   // full text, untruncated
    for (const f of longFindings) expect(top).toContain(`(${f.id}) ${f.summary}`);  // note pushed no finding out
  });

  it("source_data-only findings: no fix list is rendered, so no note", () => {
    const contract = {
      kind: "workflow_qa_rework",
      producerStepId: "produce",
      iterationLabel: "1/2",
      requiredActions: ["Address the REQUEST_CHANGES feedback before completing."],
      qaFeedbacks: [
        { qaStepId: "qa-validate", qaIssueId: "Q-1", feedback: "REQUEST_CHANGES: fix the flagged items.", findings: [
          { id: "src-1", summary: "source rows are stale", layer: "source_data" },
        ] },
      ],
      dependencyArtifacts: null,
    };
    const text = buildWorkflowReworkTaskHeader(contract).join("\n");
    expect(countOf(text, NOTE)).toBe(0);
    expect(text).toContain("Out of producer scope");
  });
});
