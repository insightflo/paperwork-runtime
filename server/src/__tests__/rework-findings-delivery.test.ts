// server/src/__tests__/rework-findings-delivery.test.ts
//
// [purpose] S1 acceptance (brief: rework-findings-delivery) — every producer rework carries ALL
//   structured QA findings: stored contract, issue comment, and the runtime-brief top task block,
//   uncut; source_data items render only in the out-of-scope section; malformed stored findings
//   are dropped item-by-item. Legacy/no-findings output stays byte-identical (regression).
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import { buildPaperclipRuntimeBrief } from "@paperwork/adapter-utils";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { FINDINGS_MIXED, FINDINGS_SOURCE_ONLY, seedQaSourceDefectScenario } from "./helpers/qa-source-defect-seed.js";
import { applyBackEdgeReworkPass } from "../services/workflow/control-flow/loop-driver.js";
import {
  readWorkflowReworkContract,
  renderWorkflowReworkComment,
  type WorkflowReworkContract,
} from "../services/workflow/control-flow/rework-contract.js";
import {
  buildWorkflowReworkContractBriefLines,
  buildWorkflowReworkTaskHeader,
} from "../../../packages/adapter-utils/src/runtime-brief-rework-section.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip rework findings tests: ${support.reason ?? "unsupported host"}`);

type Finding = { id: string; summary: string; layer: "source_data" | "artifact" };
type Seed = Awaited<ReturnType<typeof seedQaSourceDefectScenario>>;

// ~290-char summaries (schema max 300). Distinct from the seed verdict reason, which never
// contains a finding summary (Gate 1 amendment for tests 1/2).
const EIGHT_ARTIFACT_FINDINGS: Finding[] = Array.from({ length: 8 }, (_, i) => ({
  id: `art-${i + 1}`,
  summary: `${"S".repeat(285)}#${i + 1}`,
  layer: "artifact",
}));
const QA1_FINDINGS: Finding[] = [
  { id: "q1-a", summary: "headline mismatches the cited source", layer: "artifact" },
  { id: "q1-b", summary: "footer link is dead", layer: "artifact" },
];
const QA2_FINDINGS: Finding[] = [
  { id: "q2-a", summary: "table column order wrong", layer: "artifact" },
  { id: "q2-b", summary: "chart legend unreadable", layer: "artifact" },
  { id: "q2-c", summary: "missing sources appendix", layer: "artifact" },
];

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function topBlock(brief: string): string {
  const start = brief.indexOf("=== CURRENT REWORK TASK");
  const end = brief.indexOf("=== end rework task ===");
  return start >= 0 && end > start ? brief.slice(start, end) : "";
}

describeDb("S1: producer rework carries all QA findings", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("rework-findings-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function runPass(seed: Seed, steps: Seed["steps"], predsByStepId: Map<string, { status: "failed"; isQaGate: boolean; verdict: "request_changes" }>) {
    const stepRuns = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, seed.runId));
    return applyBackEdgeReworkPass({
      db,
      run: { id: seed.runId, companyId: seed.companyId, status: "running", missionId: seed.missionId },
      steps: steps as Parameters<typeof applyBackEdgeReworkPass>[0]["steps"],
      stepRuns,
      predsByStepId,
    });
  }
  const standardPreds = (extra: Record<string, { status: "failed"; isQaGate: boolean; verdict: "request_changes" }> = {}) =>
    new Map<string, { status: "failed"; isQaGate: boolean; verdict: "request_changes" }>([
      ["qa-validate", { status: "failed", isQaGate: true, verdict: "request_changes" }],
      ...Object.entries(extra),
    ]);

  async function loadProducerContract(seed: Seed): Promise<WorkflowReworkContract> {
    const [producer] = await db.select().from(workflowStepRuns)
      .where(and(eq(workflowStepRuns.workflowRunId, seed.runId), eq(workflowStepRuns.stepId, "produce")));
    expect(producer).toBeDefined();
    const contract = readWorkflowReworkContract((producer.metadata as Record<string, unknown>).workflowReworkContract);
    expect(contract).not.toBeNull();
    return contract!;
  }

  async function loadReworkComment(seed: Seed): Promise<string> {
    const rows = await db.select().from(issueComments).where(eq(issueComments.issueId, seed.producerIssueId));
    return rows.map((row) => row.body).find((body) => body.includes("Workflow QA rework request")) ?? "";
  }

  it("1. real back-edge rework with 8 ~290-char findings: contract, issue comment and brief top block carry all 8 full summaries and ids", async () => {
    const seed = await seedQaSourceDefectScenario(db, EIGHT_ARTIFACT_FINDINGS);
    const result = await runPass(seed, seed.steps, standardPreds());
    expect(result.reworkedCount).toBe(1);

    const contract = await loadProducerContract(seed);
    const findings = contract.qaFeedbacks[0]!.findings ?? [];
    expect(findings.map((f) => f.id)).toEqual(EIGHT_ARTIFACT_FINDINGS.map((f) => f.id));
    for (const expected of EIGHT_ARTIFACT_FINDINGS) {
      expect(findings.find((f) => f.id === expected.id)!.summary).toBe(expected.summary);
    }

    const comment = await loadReworkComment(seed);
    expect(comment).toContain("source data incomplete");   // reason (loadWorkflowApiFeedback) still present
    for (const f of EIGHT_ARTIFACT_FINDINGS) {
      expect(comment).toContain(`(${f.id}) ${f.summary}`);  // full summary, uncut
    }

    const brief = buildPaperclipRuntimeBrief({ paperclipWorkflowReworkContract: contract });
    const top = topBlock(brief);
    for (const f of EIGHT_ARTIFACT_FINDINGS) {
      expect(brief).toContain(f.id);
      expect(brief).toContain(f.summary);
      expect(top).toContain(`(${f.id}) ${f.summary}`);      // complete list in the top task block
    }
  });

  it("2. two rejecting QAs: findings of both appear in the top task block (no latest-QA-only line)", async () => {
    const seed = await seedQaSourceDefectScenario(db, QA1_FINDINGS);
    // Second rejecting QA (qa-second) with its own official verdict findings.
    const qa2IssueId = randomUUID();
    await db.insert(issues).values({ id: qa2IssueId, companyId: seed.companyId, missionId: seed.missionId, title: "qa-second", description: "Second review.", status: "done", assigneeAgentId: seed.ownerId, originKind: "workflow_execution", originRunId: seed.runId });
    const qa2StepRunId = randomUUID();
    await db.insert(workflowStepRuns).values({ id: qa2StepRunId, workflowRunId: seed.runId, stepId: "qa-second", companyId: seed.companyId, issueId: qa2IssueId, status: "failed", completedAt: new Date(Date.now() - 30_000) });
    const hb2 = randomUUID();
    await db.insert(heartbeatRuns).values({ id: hb2, companyId: seed.companyId, agentId: seed.ownerId, issueId: qa2IssueId, status: "succeeded", startedAt: new Date(Date.now() - 45_000), finishedAt: new Date(Date.now() - 35_000) });
    await db.insert(workflowTransitionEvents).values({ companyId: seed.companyId, missionId: seed.missionId, workflowRunId: seed.runId, workflowStepRunId: qa2StepRunId, issueId: qa2IssueId, heartbeatRunId: hb2, eventType: "workflow_validation_verdict", layer: "workflow_validation", verdict: "request_changes", decision: "request_changes", reason: "workflow_api", reasonCode: "workflow_api", payload: { kind: "workflow_validation_verdict", workflowRunId: seed.runId, stepRunId: qa2StepRunId, issueId: qa2IssueId, verdict: "request_changes", reason: "second reviewer demands different fixes", findings: QA2_FINDINGS } });
    const steps = [
      ...seed.steps.map((step) => step.id === "produce" ? { ...step, conditionalDependencies: [
        { stepId: "qa-validate", when: "qa_request_changes" as const, isBackEdge: true, maxIterations: 2 },
        { stepId: "qa-second", when: "qa_request_changes" as const, isBackEdge: true, maxIterations: 2 },
      ] } : step),
      { id: "qa-second", name: "QA2", agentId: seed.ownerId, dependencies: ["produce"] },
    ] as Seed["steps"];

    const result = await runPass(seed, steps, standardPreds({ ["qa-second"]: { status: "failed", isQaGate: true, verdict: "request_changes" } }));
    expect(result.reworkedCount).toBe(1);

    const contract = await loadProducerContract(seed);
    expect(contract.qaFeedbacks.map((f) => f.qaStepId)).toEqual(["qa-validate", "qa-second"]);
    expect(contract.qaFeedbacks[0]!.findings?.map((f) => f.id)).toEqual(QA1_FINDINGS.map((f) => f.id));
    expect(contract.qaFeedbacks[1]!.findings?.map((f) => f.id)).toEqual(QA2_FINDINGS.map((f) => f.id));

    const header = buildWorkflowReworkTaskHeader(contract);
    const text = header.join("\n");
    expect(text).not.toContain("Latest QA failure");        // latest-QA-only logic removed
    for (const f of [...QA1_FINDINGS, ...QA2_FINDINGS]) {
      expect(text).toContain(`(${f.id}) ${f.summary}`);     // every rejecting QA's findings
    }
    expect(text).toContain("qa-validate");
    expect(text).toContain("qa-second");
    const brief = buildPaperclipRuntimeBrief({ paperclipWorkflowReworkContract: contract });
    const top = topBlock(brief);
    for (const f of [...QA1_FINDINGS, ...QA2_FINDINGS]) expect(top).toContain(`(${f.id}) ${f.summary}`);
  });

  it("3. mixed artifact + source_data: source_data only in the out-of-scope section, each id exactly once", async () => {
    const seed = await seedQaSourceDefectScenario(db, FINDINGS_MIXED);
    const result = await runPass(seed, seed.steps, standardPreds());
    expect(result.reworkedCount).toBe(1);

    const contract = await loadProducerContract(seed);
    expect((contract.qaFeedbacks[0]!.findings ?? []).map((f) => f.id)).toEqual(FINDINGS_MIXED.map((f) => f.id));
    // Findings exist -> source_data items are NOT appended to the feedback string.
    const feedback = contract.qaFeedbacks[0]!.feedback ?? "";
    expect(feedback).toContain("source data incomplete");
    expect(feedback).not.toContain("생산자 범위 밖");
    for (const f of FINDINGS_SOURCE_ONLY) expect(feedback).not.toContain(`(${f.id})`);

    // Comment: out-of-scope section carries the source_data items (moved assertion), each id once.
    const comment = renderWorkflowReworkComment(contract);
    const outOfScopeAt = comment.indexOf("생산자 범위 밖");
    expect(outOfScopeAt).toBeGreaterThanOrEqual(0);
    for (const f of FINDINGS_SOURCE_ONLY) {
      expect(countOf(comment, `(${f.id})`)).toBe(1);
      expect(comment.indexOf(`(${f.id})`)).toBeGreaterThan(outOfScopeAt);
      expect(comment).toContain(`(${f.id}) ${f.summary}`);
    }
    expect(countOf(comment, "(mobile-overflow)")).toBe(1);
    expect(comment.indexOf("(mobile-overflow)")).toBeLessThan(outOfScopeAt);   // artifact work item, not out-of-scope

    // Brief top block: same split, exactly once in the whole brief.
    const brief = buildPaperclipRuntimeBrief({ paperclipWorkflowReworkContract: contract });
    const top = topBlock(brief);
    const scopeAt = top.indexOf("Out of producer scope");
    expect(scopeAt).toBeGreaterThanOrEqual(0);
    for (const f of FINDINGS_MIXED) expect(countOf(brief, `(${f.id})`)).toBe(1);
    for (const f of FINDINGS_SOURCE_ONLY) expect(top.indexOf(`(${f.id})`)).toBeGreaterThan(scopeAt);
    expect(top.indexOf("(mobile-overflow)")).toBeLessThan(scopeAt);
  });

  it("4. regression: legacy contract without findings keeps byte-identical brief output", () => {
    const legacy = {
      kind: "workflow_qa_rework",
      producerStepId: "materialize-html-report",
      iterationLabel: "2/2",
      requiredActions: ["Update the deliverable to reflect the REQUEST_CHANGES."],
      qaFeedbacks: [
        { qaStepId: "qa-dashboard-html", qaIssueId: "GAZ-228", feedback: "REQUEST_CHANGES: Risk-Off still permits starter/new-entry action." },
      ],
      dependencyArtifacts: "- upstream: /srv/out/sources.json",
      producerIssueInstruction: "produce-report",
      producerWorkProducts: [{ title: "report-v1", ref: "/srv/out/report.html" }],
    };
    expect(buildWorkflowReworkTaskHeader(legacy)).toEqual([
      "=== CURRENT REWORK TASK (highest priority — resolve before anything else) ===",
      "- Target step: materialize-html-report | iteration 2/2",
      "- Latest QA failure (qa-dashboard-html GAZ-228): REQUEST_CHANGES: Risk-Off still permits starter/new-entry action.",
      "- Required: Update the deliverable to reflect the REQUEST_CHANGES.",
      "- Original instruction: produce-report",
      "- Own prior products: report-v1→/srv/out/report.html",
      "- Dependency artifacts: - upstream: /srv/out/sources.json",
      "- FORBIDDEN: do NOT call /workflow/complete or mark done until the REQUEST_CHANGES above is resolved and the artifact is updated or re-registered.",
      "=== end rework task ===",
    ]);
    expect(buildWorkflowReworkContractBriefLines(legacy)).toEqual([
      "Workflow rework contract:",
      "- Rework target: materialize-html-report (2/2)",
      "- Current run priority: resolve the latest REQUEST_CHANGES below before registering artifacts or completing the issue.",
      "- Required: Update the deliverable to reflect the REQUEST_CHANGES.",
      "- Original issue instruction: produce-report",
      "- Your prior work products on this issue (verify, update, or re-register):\n- report-v1 → /srv/out/report.html",
      "- QA feedback 1: qa-dashboard-html (GAZ-228)",
      "  REQUEST_CHANGES: Risk-Off still permits starter/new-entry action.",
      "- Current dependency artifacts:\n- upstream: /srv/out/sources.json",
    ]);
    const contract = readWorkflowReworkContract(legacy);
    expect(contract!.qaFeedbacks[0]!.findings).toBeNull();
    const comment = renderWorkflowReworkComment(contract!);
    expect(comment).toContain("REQUEST_CHANGES: Risk-Off still permits starter/new-entry action.");
    expect(comment).not.toContain("QA findings");
    expect(comment).not.toContain("생산자 범위 밖");
  });

  it("5. malformed stored findings are dropped item-by-item; valid items and the rest of the contract survive", () => {
    const valid: Finding = { id: "keep-1", summary: "valid finding summary", layer: "artifact" };
    const raw = {
      kind: "workflow_qa_rework",
      producerStepId: "produce",
      currentIteration: 0,
      maxIterations: 2,
      iterationLabel: "1/2",
      createdAt: "2026-12-23T00:00:00.000Z",
      qaFeedbacks: [{
        qaStepId: "qa-validate",
        qaIssueId: "Q-1",
        feedback: "REQUEST_CHANGES: fix the flagged items.",
        findings: [valid, { id: "", summary: "blank id", layer: "artifact" }, { id: "bad-layer", summary: "x", layer: "bogus" }, { id: "bad-summary", summary: 7, layer: "artifact" }, "junk-item", null],
      }],
      requiredActions: ["Treat this rework contract as the primary instruction for the current run."],
      producerWorkProducts: [{ title: "report", ref: "/out/report.html" }],
      dependencyArtifacts: null,
      producerIssueInstruction: "produce the report",
    };
    const contract = readWorkflowReworkContract(raw);
    expect(contract).not.toBeNull();
    expect(contract!.qaFeedbacks[0]!.findings).toEqual([valid]);
    expect(contract!.qaFeedbacks[0]!.feedback).toBe("REQUEST_CHANGES: fix the flagged items.");
    expect(contract!.producerStepId).toBe("produce");
    expect(contract!.producerIssueInstruction).toBe("produce the report");

    const comment = renderWorkflowReworkComment(contract!);
    expect(comment).toContain("(keep-1) valid finding summary");
    expect(comment).not.toContain("bad-layer");
    expect(comment).not.toContain("junk-item");

    // The adapter-utils brief reader filters the same way (defensive against raw metadata).
    const header = buildWorkflowReworkTaskHeader(raw).join("\n");
    expect(header).toContain("(keep-1) valid finding summary");
    expect(header).not.toContain("bad-layer");
    expect(header).not.toContain("junk-item");
    expect(header).toContain("REQUEST_CHANGES: fix the flagged items.");
  });
});
