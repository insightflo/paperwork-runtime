// [S3-5 request changes] Stage A2 — 라운드 판독기·지역/거부 규칙·실행자(hold or 한도 실패) 검증.
// ① 순수: resolveHumanWaitRequestChangesRounds(옵트인 없음→null, 기록별 라운드 잔여, 거부→0).
// ② 순수: computeHumanWaitRequestChangesRegion(지역 계산 + 결정 8 거부 코드별 판정).
// ③ embedded PG: 실행자 — 라운드 잔여 시 대기(스텝 pending 유지, 미기록), 한도 소진/거부 시
//    반려와 동일하게 실패하고 사유가 한도/거부를 명명한다. 재작업 지역 리셋 자체는 A3 pass 소관.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  companies, createDb, operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { executeWorkflowRun, syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { workflowService } from "../services/workflow/engine.js";
import { HUMAN_WAIT_SOURCE_TYPE } from "../services/workflow/human-wait-card.js";
import { HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID } from "../services/workflow/control-flow/human-wait-gate.js";
import {
  HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY,
  computeHumanWaitRequestChangesRegion,
  resolveHumanWaitRequestChangesRounds,
  toolStepAllowedInRegion,
} from "../services/workflow/control-flow/human-wait-rework.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type StepRunRow = typeof workflowStepRuns.$inferSelect;
type DecisionRow = typeof operatorDecisions.$inferSelect;

// ---------------------------------------------------------------------------
// ① rounds helper (pure)
// ---------------------------------------------------------------------------
describe("resolveHumanWaitRequestChangesRounds (A2)", () => {
  const template = {
    title: "Review",
    allowRequestChanges: { producerStepId: "produce", maxRounds: 2 },
  };

  it("returns null when the template does not opt in", () => {
    expect(resolveHumanWaitRequestChangesRounds({ template: null, stepRunMetadata: null })).toBeNull();
    expect(resolveHumanWaitRequestChangesRounds({ template: { title: "x" }, stepRunMetadata: null })).toBeNull();
  });

  it("starts with full rounds when no record exists", () => {
    expect(resolveHumanWaitRequestChangesRounds({ template, stepRunMetadata: null })).toEqual({
      maxRounds: 2,
      roundsUsed: 0,
      roundsLeft: 2,
      refusedCode: null,
    });
  });

  it("counts used rounds and converges refused records to zero rounds left", () => {
    expect(resolveHumanWaitRequestChangesRounds({
      template,
      stepRunMetadata: { [HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY]: { schemaVersion: 1, maxRounds: 2, roundsUsed: 1 } },
    })).toEqual({ maxRounds: 2, roundsUsed: 1, roundsLeft: 1, refusedCode: null });
    expect(resolveHumanWaitRequestChangesRounds({
      template,
      stepRunMetadata: { [HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY]: { schemaVersion: 1, maxRounds: 2, roundsUsed: 1, refusedCode: "producer_missing" } },
    })).toEqual({ maxRounds: 2, roundsUsed: 1, roundsLeft: 0, refusedCode: "producer_missing" });
  });

  it("treats invalid records as absent but never invents rounds", () => {
    expect(resolveHumanWaitRequestChangesRounds({
      template,
      stepRunMetadata: { [HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY]: { schemaVersion: 2, maxRounds: 2, roundsUsed: 1 } },
    })?.roundsUsed).toBe(0);
    expect(resolveHumanWaitRequestChangesRounds({
      template,
      stepRunMetadata: { [HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY]: "corrupt" },
    })?.roundsLeft).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// ② region / refusal rule (pure, decision 4 + 8)
// ---------------------------------------------------------------------------
describe("computeHumanWaitRequestChangesRegion (A2)", () => {
  const agentStep = (id: string, dependencies: string[]) => ({
    id, name: id, agentId: "agent-1", dependencies,
  });

  it("computes the region: producer + forward descendants minus this human_wait step and its descendants", () => {
    const steps = [
      agentStep("produce", []),
      agentStep("qa", ["produce"]),
      { id: "wait", name: "wait", type: "human_wait", agentId: "", dependencies: ["qa"] },
      agentStep("after", ["wait"]),
      agentStep("sibling", ["produce"]),
    ];
    const result = computeHumanWaitRequestChangesRegion({
      steps, humanWaitStepId: "wait", producerStepId: "produce", tools: [],
    });
    expect(result).toEqual({
      kind: "ok",
      // produce, qa(경유), sibling(병렬 분기) 포함; wait 와 그 자손(after) 제외.
      regionStepIds: ["produce", "qa", "sibling"],
    });
  });

  it("refuses each decision-8 violation with its structured code", () => {
    const base = [agentStep("produce", []), { id: "wait", name: "wait", type: "human_wait", agentId: "", dependencies: ["produce"] }];
    expect(computeHumanWaitRequestChangesRegion({
      steps: base, humanWaitStepId: "wait", producerStepId: "missing", tools: [],
    })).toEqual({ kind: "refused", reasonCode: "producer_missing", stepId: "missing" });
    expect(computeHumanWaitRequestChangesRegion({
      steps: [agentStep("produce", []), agentStep("unrelated", []), { id: "wait", name: "wait", type: "human_wait", agentId: "", dependencies: ["unrelated"] }],
      humanWaitStepId: "wait", producerStepId: "produce", tools: [],
    })).toEqual({ kind: "refused", reasonCode: "producer_not_upstream", stepId: "produce" });
    expect(computeHumanWaitRequestChangesRegion({
      steps: [{ id: "produce", name: "p", type: "if", agentId: "", dependencies: [], conditionGroup: {} as never }, ...base.slice(1)],
      humanWaitStepId: "wait", producerStepId: "produce", tools: [],
    })).toEqual({ kind: "refused", reasonCode: "producer_without_issue", stepId: "produce" });
    expect(computeHumanWaitRequestChangesRegion({
      steps: [agentStep("produce", []), { id: "wait2", name: "w2", type: "human_wait", agentId: "", dependencies: ["produce"] }, { id: "wait", name: "wait", type: "human_wait", agentId: "", dependencies: ["wait2"] }],
      humanWaitStepId: "wait", producerStepId: "produce", tools: [],
    })).toEqual({ kind: "refused", reasonCode: "human_wait_step_in_region", stepId: "wait2" });
    expect(computeHumanWaitRequestChangesRegion({
      steps: [agentStep("produce", []), { id: "child", name: "c", type: "workflow", targetWorkflowId: "wf-2", agentId: "", dependencies: ["produce"] }, { id: "wait", name: "wait", type: "human_wait", agentId: "", dependencies: ["produce"] }],
      humanWaitStepId: "wait", producerStepId: "produce", tools: [],
    })).toEqual({ kind: "refused", reasonCode: "child_workflow_step_in_region", stepId: "child" });
    expect(computeHumanWaitRequestChangesRegion({
      steps: [agentStep("produce", []), { ...agentStep("publish", ["produce"]), deliveryVerification: "required" }, { id: "wait", name: "wait", type: "human_wait", agentId: "", dependencies: ["produce"] }],
      humanWaitStepId: "wait", producerStepId: "produce", tools: [],
    })).toEqual({ kind: "refused", reasonCode: "publication_step_in_region", stepId: "publish" });
    expect(computeHumanWaitRequestChangesRegion({
      steps: [agentStep("produce", []), { id: "tool", name: "t", type: "tool", agentId: "", toolNames: ["generic-tool"], dependencies: ["produce"] }, { id: "wait", name: "wait", type: "human_wait", agentId: "", dependencies: ["produce"] }],
      humanWaitStepId: "wait", producerStepId: "produce", tools: [],
    })).toEqual({ kind: "refused", reasonCode: "tool_step_in_region", stepId: "tool" });
  });

  it("allows qa / publication-verify tool steps in the region and refuses other roles", () => {
    const toolStep = { id: "qa-gate", name: "qa", type: "tool", agentId: "", toolNames: ["qa-gate-tool"], dependencies: ["produce"] };
    const steps = [agentStep("produce", []), toolStep, { id: "wait", name: "wait", type: "human_wait", agentId: "", dependencies: ["produce"] }];
    const fullQaContract = {
      role: "qa", resultFileName: "result.json", resultSchemaVersion: "workflow.qa-result.v1",
      resultAdapter: "generic", inputParams: { content: "document" }, deploymentFiles: ["check.mjs"],
      inputEnvelopeVersion: "input.v1",
    } as const;
    const qaTool = { name: "qa-gate-tool", adapterConfig: { artifactContract: fullQaContract } };
    const publishTool = { name: "qa-gate-tool", adapterConfig: { artifactContract: { ...fullQaContract, role: "publication" as const } } };
    expect(computeHumanWaitRequestChangesRegion({
      steps, humanWaitStepId: "wait", producerStepId: "produce", tools: [qaTool],
    })).toEqual({ kind: "ok", regionStepIds: ["produce", "qa-gate"] });
    expect(computeHumanWaitRequestChangesRegion({
      steps, humanWaitStepId: "wait", producerStepId: "produce", tools: [publishTool],
    })).toEqual({ kind: "refused", reasonCode: "tool_step_in_region", stepId: "qa-gate" });
    expect(toolStepAllowedInRegion(toolStep, [])).toBe(false);
    expect(toolStepAllowedInRegion(
      { ...toolStep, toolNames: [] },
      [qaTool],
    )).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ③ executor: hold while rounds remain; fail at the limit / on refusal (DB)
// ---------------------------------------------------------------------------
describeDb("human-wait node executor holds or fails at the request-changes limit (A2)", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("hw-reqchg-a2-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });
  afterEach(async () => {
    await db.delete(operatorDecisions);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(companies);
  });

  async function seedOptedInRun(roundsMetadata?: Record<string, unknown>): Promise<{ runId: string }> {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Request changes executor",
      issuePrefix: `RC${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const definition = await workflowService.createDefinition(db, {
      companyId,
      name: "request changes executor",
      steps: [{
        id: "wait",
        name: "Human approval",
        type: "human_wait",
        dependencies: [],
        decisionTemplate: {
          title: "Approve the draft",
          allowRequestChanges: { producerStepId: "produce", maxRounds: 1 },
        },
      }] as never,
    });
    const runId = randomUUID();
    await db.insert(workflowRuns).values({
      id: runId, workflowId: definition.id, companyId, triggeredBy: "board", status: "pending", runDate: "2026-12-24",
    });
    await executeWorkflowRun(db, runId);
    if (roundsMetadata) {
      await db.update(workflowStepRuns).set({ metadata: roundsMetadata })
        .where(eq(workflowStepRuns.workflowRunId, runId));
    }
    return { runId };
  }

  async function resolveRequestChangesCard(runId: string, comment: string | null): Promise<DecisionRow> {
    const [card] = await db.select().from(operatorDecisions).where(and(
      eq(operatorDecisions.sourceType, HUMAN_WAIT_SOURCE_TYPE),
      eq(operatorDecisions.status, "pending"),
    ));
    expect(card).toBeTruthy();
    const now = new Date();
    await db.update(operatorDecisions).set({
      status: "resolved",
      result: { actionId: "submit", outcome: "submit", selectedOptionIds: [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], comment },
      resolvedByUserId: "test-operator",
      resolvedAt: now,
      updatedAt: now,
    }).where(eq(operatorDecisions.id, card.id));
    return card;
  }

  async function readStepRun(runId: string): Promise<StepRunRow> {
    const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId));
    expect(stepRun).toBeTruthy();
    return stepRun!;
  }

  it("holds the step pending while request-changes rounds remain (no failure write)", async () => {
    const { runId } = await seedOptedInRun();
    await resolveRequestChangesCard(runId, "Please tighten the intro.");
    const result = await syncWorkflowRunState(db, runId, "workflow_sync");
    // 아직 pass(A3)가 없다 — 실행자는 대기만 유지하고 런·스텝 모두 pending 이어야 한다.
    expect(result.status).toBe("running");
    const stepRun = await readStepRun(runId);
    expect(stepRun.status).toBe("pending");
    expect(stepRun.lastDispatchErrorSummary).toBeNull();
  });

  it("fails the step at the limit with a reason that names the limit", async () => {
    const { runId } = await seedOptedInRun({
      [HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY]: { schemaVersion: 1, maxRounds: 1, roundsUsed: 1 },
    });
    await resolveRequestChangesCard(runId, "One more change please.");
    const result = await syncWorkflowRunState(db, runId, "workflow_sync");
    expect(result.status).toBe("failed");
    const stepRun = await readStepRun(runId);
    expect(stepRun.status).toBe("failed");
    expect(stepRun.lastDispatchErrorSummary).toContain("max rounds 1");
    const metadata = (stepRun.metadata ?? {}) as Record<string, unknown>;
    expect(metadata.humanWaitDecision).toMatchObject({
      reasonCode: "human_decision_request_changes_limit",
    });
  });

  it("fails the step on a refusal record with a reason that names the refusal", async () => {
    const { runId } = await seedOptedInRun({
      [HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY]: {
        schemaVersion: 1, maxRounds: 1, roundsUsed: 0, refusedCode: "producer_without_issue",
      },
    });
    await resolveRequestChangesCard(runId, "Change it anyway.");
    const result = await syncWorkflowRunState(db, runId, "workflow_sync");
    expect(result.status).toBe("failed");
    const stepRun = await readStepRun(runId);
    expect(stepRun.status).toBe("failed");
    expect(stepRun.lastDispatchErrorSummary).toContain("producer step has no issue");
    const metadata = (stepRun.metadata ?? {}) as Record<string, unknown>;
    expect(metadata.humanWaitDecision).toMatchObject({
      reasonCode: "human_decision_request_changes_refused",
    });
  });
});
