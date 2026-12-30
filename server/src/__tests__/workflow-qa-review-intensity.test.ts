import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { workflowDefinitions, workflowRuns } from "@paperwork/db";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";
import {
  renderQaRecheckScopeDirective,
  renderQaReviewIntensityPolicySection,
  resolveQaReviewIntensity,
} from "../services/workflow/qa-review-intensity.js";
import { writeQaRubricMarkdown } from "../services/workflow/qa-rubric.js";
import { buildPaqoWorkflowSteps } from "../services/missions/paqo-workflow-steps.js";

/**
 * QA-REVIEW-INTENSITY S1b: one common policy source (qa-review-intensity.ts)
 * rendered by the QA rubric for every QA step, per-step intensity resolution,
 * always-full-review delivery steps, and the strict PAQO final QA step.
 */
let rubricDir: string;

beforeAll(async () => {
  rubricDir = await mkdtemp(path.join(os.tmpdir(), "qa-review-intensity-"));
});

afterAll(async () => {
  await rm(rubricDir, { recursive: true, force: true });
});

const run = { id: "run-qa-intensity", missionId: null } as unknown as typeof workflowRuns.$inferSelect;
const definition = { id: "def-qa-intensity" } as unknown as typeof workflowDefinitions.$inferSelect;

function qaStep(overrides: Partial<WorkflowStep> = {}): WorkflowStep {
  return { id: "qa-step", name: "QA step", agentId: "agent-1", dependencies: ["producer-step"], ...overrides };
}

function renderedSection(step: WorkflowStep): string {
  return renderQaReviewIntensityPolicySection(step).join("\n");
}

async function writeRubric(step: WorkflowStep, input: {
  filePath?: string;
  renderedStepDescription?: string | null;
  missionGoal?: string | null;
  missionTitle?: string | null;
  missionDescription?: string | null;
} = {}): Promise<string> {
  const filePath = input.filePath ?? path.join(rubricDir, `qa-rubric-${path.basename(step.id)}-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
  await writeQaRubricMarkdown({
    filePath,
    run,
    definition,
    step,
    renderedStepDescription: input.renderedStepDescription ?? "Check the report claims against the sources.",
    dependencyIssueLines: ["- producer-step: PROD-1 (done) — Produce report"],
    missingDependencyWorkProductLines: [],
    ...(input.missionGoal !== undefined ? { missionGoal: input.missionGoal } : {}),
    ...(input.missionTitle !== undefined ? { missionTitle: input.missionTitle } : {}),
    ...(input.missionDescription !== undefined ? { missionDescription: input.missionDescription } : {}),
  });
  return readFile(filePath, "utf8");
}

describe("resolveQaReviewIntensity", () => {
  it("treats an absent field as standard", () => {
    expect(resolveQaReviewIntensity(qaStep())).toBe("standard");
    expect(resolveQaReviewIntensity({})).toBe("standard");
  });

  it("resolves each declared intensity", () => {
    expect(resolveQaReviewIntensity(qaStep({ reviewIntensity: "light" }))).toBe("light");
    expect(resolveQaReviewIntensity(qaStep({ reviewIntensity: "standard" }))).toBe("standard");
    expect(resolveQaReviewIntensity(qaStep({ reviewIntensity: "strict" }))).toBe("strict");
  });

  it("treats an unknown stored value as standard", () => {
    expect(resolveQaReviewIntensity(qaStep({ reviewIntensity: "intense" }))).toBe("standard");
    expect(resolveQaReviewIntensity({ reviewIntensity: 42 })).toBe("standard");
    expect(resolveQaReviewIntensity({ reviewIntensity: null })).toBe("standard");
  });
});

describe("QA rubric renders the review intensity policy per intensity", () => {
  it("absent field gives the standard policy text", async () => {
    const rubric = await writeRubric(qaStep());
    expect(rubric).toContain("## QA review intensity: standard");
    expect(rubric).toContain("all criteria of this rubric");
    expect(rubric).toContain("parts the fix touched");
    expect(rubric).not.toContain("## QA review intensity: light");
    expect(rubric).not.toContain("## QA review intensity: strict");
  });

  it("light: own scope, and fabricated facts and omissions still block", async () => {
    const rubric = await writeRubric(qaStep({ reviewIntensity: "light" }));
    expect(rubric).toContain("## QA review intensity: light");
    expect(rubric).toContain("key claims, numbers, omissions, links, and path or secret exposure");
    expect(rubric).toContain("prior findings plus the parts the fix changed");
    expect(rubric).toContain("fabricated or contradicted facts or numbers");
    expect(rubric).toContain("missing required items (omissions)");
    expect(rubric).toContain("wrong links");
    expect(rubric).toContain("internal path or secret exposure");
  });

  it("standard: own scope blocks on the Always blocking list plus safe-or-useful use", async () => {
    const rubric = await writeRubric(qaStep({ reviewIntensity: "standard" }));
    expect(rubric).toContain("the Always blocking list plus any defect that prevents safe or useful use");
    expect(rubric).toContain("- Always blocking: fabricated or contradicted facts or numbers");
  });

  it("strict: full review and full re-review", async () => {
    const rubric = await writeRubric(qaStep({ reviewIntensity: "strict" }));
    expect(rubric).toContain("full review of all criteria");
    expect(rubric).toContain("full checklist");
    expect(rubric).toContain("ambiguous evidence for a required claim in scope also blocks");
  });

  it("embeds the helper's section verbatim (one source, no rubric-local copy)", async () => {
    const step = qaStep({ reviewIntensity: "light" });
    const rubric = await writeRubric(step, { filePath: path.join(rubricDir, "verbatim.md") });
    expect(rubric).toContain(renderQaReviewIntensityPolicySection(step).join("\n"));
  });

  it("common policy lines are present at every intensity", async () => {
    for (const intensity of ["light", "standard", "strict"] as const) {
      const rubric = await writeRubric(qaStep({ reviewIntensity: intensity }));
      expect(rubric).toContain("governs over other generic wording in this rubric");
      expect(rubric).toContain("A mission final gate or Delivery Verification criteria are always reviewed in full");
      expect(rubric).toContain("Report every finding from the first review at once");
      expect(rubric).toContain("note remaining nonblocking observations in `reason`");
      expect(rubric).toContain("Read each file under review once, in sections");
      expect(rubric).toContain("Within a single review");
      expect(rubric).toContain("missing or unverifiable evidence blocks at every intensity");
      expect(rubric).toContain("A newly seen defect outside the re-review scope is raised only if it is on the Always blocking list");
    }
  });

  it("renders the policy without a mission goal (contract section absent)", async () => {
    const rubric = await writeRubric(qaStep({ reviewIntensity: "light" }), {
      missionGoal: null,
      missionTitle: null,
      missionDescription: null,
    });
    expect(rubric).not.toContain("Mission quality contract");
    expect(rubric).toContain("## QA review intensity: light");
  });

  it("renders the policy when the step description already carries the verification marker (gate section absent)", async () => {
    const rubric = await writeRubric(qaStep({ reviewIntensity: "light" }), {
      renderedStepDescription: "Own gate text.\n## Verification Before Completion\nOwn wording.",
    });
    expect(rubric).toContain("## Verification Before Completion");
    expect(rubric).toContain("## QA review intensity: light");
    expect(rubric).toContain("The generic Verification Before Completion section alone does not require a full review");
  });
});

describe("always-full-review steps override reviewIntensity", () => {
  it("light with qaType delivery and no deliveryVerification is reviewed in full", async () => {
    const step = qaStep({ qaType: "delivery", reviewIntensity: "light" });
    expect(step.deliveryVerification).toBeUndefined();
    const rubric = await writeRubric(step);
    expect(rubric).toContain("reviewed in full every time");
    expect(rubric).toContain("overrides the step's reviewIntensity");
    expect(rubric).toContain("A mission final gate or Delivery Verification criteria are always reviewed in full");
  });

  it("light with deliveryVerification required is reviewed in full", async () => {
    const step = qaStep({ deliveryVerification: "required", reviewIntensity: "light" });
    const rubric = await writeRubric(step);
    expect(rubric).toContain("reviewed in full every time");
  });

  it("light with deliveryRole publication-verify is reviewed in full", async () => {
    const rubric = await writeRubric(qaStep({ deliveryRole: "publication-verify", reviewIntensity: "light" }));
    expect(rubric).toContain("reviewed in full every time");
  });
});

describe("PAQO final QA step is strict", () => {
  const draft = {
    missionGoal: "Deliver the report",
    successCriteria: [],
    steps: [{ unitId: "u", dependencies: [] }],
    refs: { selectedExecutionUnits: [{ id: "u", title: "Write report", graphWorkProductRequired: true }] },
  };

  it("buildPaqoWorkflowSteps stamps reviewIntensity strict on the final QA step", () => {
    const steps = buildPaqoWorkflowSteps(draft as never, { id: "mission-1", title: "Mission", ownerAgentId: "agent-1" });
    const finalQa = steps.find((step) => step.name === "[QA] Verify mission result");
    expect(finalQa).toBeDefined();
    expect(finalQa!.reviewIntensity).toBe("strict");
    expect(resolveQaReviewIntensity(finalQa!)).toBe("strict");
  });
});

describe("Rework 1: the always-blocking list is printed in full once in every section", () => {
  const alwaysBlockingItems = [
    "fabricated or contradicted facts or numbers",
    "missing required items (omissions)",
    "wrong links",
    "internal path or secret exposure",
  ];

  function expectAlwaysBlockingListPrintedExactlyOnce(rendered: string): void {
    for (const item of alwaysBlockingItems) {
      expect(rendered.split(item).length - 1, `list item "${item}" must appear exactly once`).toBe(1);
    }
  }

  function expectNoUndefinedListReference(rendered: string): void {
    expect(rendered).not.toContain("light blocking list");
    const listMentions = rendered.match(/[A-Za-z]+ blocking list/g) ?? [];
    for (const mention of listMentions) {
      expect(mention, "every blocking-list reference must use the printed list's name").toBe("Always blocking list");
    }
    expect(listMentions.length).toBeGreaterThan(0);
  }

  it("light: the list items are printed exactly once and no undefined list is referenced", () => {
    const rendered = renderedSection(qaStep({ reviewIntensity: "light" }));
    expectAlwaysBlockingListPrintedExactlyOnce(rendered);
    expectNoUndefinedListReference(rendered);
  });

  it("standard: the list items are printed exactly once and no undefined list is referenced", () => {
    const rendered = renderedSection(qaStep({ reviewIntensity: "standard" }));
    expectAlwaysBlockingListPrintedExactlyOnce(rendered);
    expectNoUndefinedListReference(rendered);
  });

  it("strict: the list items are printed exactly once and no undefined list is referenced", () => {
    const rendered = renderedSection(qaStep({ reviewIntensity: "strict" }));
    expectAlwaysBlockingListPrintedExactlyOnce(rendered);
    expectNoUndefinedListReference(rendered);
  });

  it("a delivery readback step with light keeps one list and no narrowing re-review line", () => {
    const step = qaStep({ qaType: "delivery", reviewIntensity: "light" });
    expect(step.deliveryVerification).toBeUndefined();
    const rendered = renderedSection(step);
    expectAlwaysBlockingListPrintedExactlyOnce(rendered);
    expectNoUndefinedListReference(rendered);
    expect(rendered).not.toContain("cover key claims, numbers, omissions, links, and path or secret exposure");
    expect(rendered).not.toContain("re-check the prior findings plus the parts the fix changed");
    expect(rendered).toContain("run a full review of all criteria");
    expect(rendered).toContain("the full checklist, not a narrower scope");
  });
});

describe("Rework 2: always-full steps render the effective full review", () => {
  it("light and standard delivery steps use the full-review heading and the strict Blocking line", () => {
    for (const step of [
      qaStep({ qaType: "delivery", reviewIntensity: "light" }),
      qaStep({ qaType: "delivery", reviewIntensity: "standard" }),
      qaStep({ qaType: "delivery" }),
    ]) {
      const rendered = renderedSection(step);
      expect(rendered).toContain("## QA review intensity: full review");
      expect(rendered).not.toContain("## QA review intensity: light");
      expect(rendered).not.toContain("## QA review intensity: standard");
      expect(rendered).toContain("- Blocking: any defect that prevents safe or useful use of the deliverable; ambiguous evidence for a required claim in scope also blocks.");
      expect(rendered).not.toContain("only the Always blocking list and the Evidence floor below");
      expect(rendered).not.toContain("the Always blocking list plus any defect");
    }
  });

  it("light Blocking line does not contradict the Evidence floor", () => {
    const rendered = renderedSection(qaStep({ reviewIntensity: "light" }));
    expect(rendered).toContain("- Blocking: only the Always blocking list and the Evidence floor below — nothing else blocks at light intensity.");
  });
});

describe("recheck scope directive (same helper, one source)", () => {
  it("gives each intensity its own re-review scope sentence", () => {
    expect(renderQaRecheckScopeDirective(qaStep({ reviewIntensity: "light" })))
      .toContain("parts the fix changed");
    expect(renderQaRecheckScopeDirective(qaStep()))
      .toContain("parts the fix touched");
    expect(renderQaRecheckScopeDirective(qaStep({ reviewIntensity: "strict" })))
      .toContain("full checklist");
  });

  it("falls back to the standard scope for an unknown stored value", () => {
    expect(renderQaRecheckScopeDirective({ reviewIntensity: "intense" })).toContain("parts the fix touched");
  });

  it("light directive refers to the rubric's Always blocking list, not to another intensity", () => {
    const directive = renderQaRecheckScopeDirective(qaStep({ reviewIntensity: "light" }));
    expect(directive).toContain("Always blocking list");
    expect(directive).not.toContain("light blocking list");
  });

  it("keeps delivery readback steps on the full checklist even at light intensity", () => {
    expect(renderQaRecheckScopeDirective(qaStep({ qaType: "delivery", reviewIntensity: "light" })))
      .toContain("full checklist");
    expect(renderQaRecheckScopeDirective(qaStep({ deliveryVerification: "required", reviewIntensity: "light" })))
      .toContain("full checklist");
  });
});
