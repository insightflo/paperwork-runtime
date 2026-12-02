import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
  operatorDecisions,
  workflowDefinitions,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertFrozenWorkflowRun } from "./helpers/frozen-workflow-run.js";
import { missionService } from "../services/missions.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { buildWorkflowReworkContract } from "../services/workflow/control-flow/rework-contract.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip mechanical QA recovery supervision: ${support.reason ?? "unsupported"}`);

const MIN = 60_000;
type TestDb = ReturnType<typeof createDb>;

type SeedOptions = {
  errorSummary?: string;
  contractAgeMs?: number;
  iterationIndex?: number;
  precreateCard?: boolean;
  recordTargetlessDecision?: boolean;
};

describeDb("mechanical QA rework supervision suppression", () => {
  let db: TestDb;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("mech-qa-recovery-supervision-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function seed(options: SeedOptions = {}) {
    const now = new Date();
    const companyId = randomUUID();
    const ownerAgentId = randomUUID();
    const missionId = randomUUID();
    const workflowId = randomUUID();
    const runId = randomUUID();
    const producerStepRunId = randomUUID();
    const qaStepRunId = randomUUID();
    const oversightIssueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: `SupervisionCo-${companyId.slice(0, 8)}`, issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}` });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "mechanical QA supervision", status: "active" });
    await db.insert(issues).values({ id: oversightIssueId, companyId, missionId, assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_oversight", status: "todo", title: "[OVERSIGHT] mechanical QA" });
    const iteration = options.iterationIndex ?? 1;
    const steps = [
      { id: "produce", name: "Produce", type: "agent", agentId: ownerAgentId, dependencies: [], conditionalDependencies: [{ stepId: "qa-mech", when: "qa_request_changes" as const, isBackEdge: true, maxIterations: 2 }] },
      { id: "validate", name: "Validate", type: "agent", agentId: ownerAgentId, dependencies: ["produce"] },
      { id: "qa-mech", name: "Mechanical QA", type: "tool", qaType: "action", agentId: "", toolNames: ["qa-content-gate"], dependencies: ["validate"] },
    ];
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "incident-shaped workflow", stepsJson: steps });
    await insertFrozenWorkflowRun(db, { id: runId, workflowId, companyId, missionId, status: "running", startedAt: new Date(now.getTime() - 130 * MIN) });
    const contractCreatedAt = new Date(now.getTime() - (options.contractAgeMs ?? MIN));
    await db.insert(workflowStepRuns).values([
      {
        id: producerStepRunId, workflowRunId: runId, stepId: "produce", issueId: null,
        status: "pending", iterationIndex: iteration, executionGeneration: 3,
        metadata: {
          workflowReworkContract: buildWorkflowReworkContract({
            producerStepId: "produce",
            qaFeedbacks: [{ qaStepId: "qa-mech", qaIssueId: null, feedback: "repair mechanical defects" }],
            currentIteration: iteration - 1, maxIterations: 2, createdAt: contractCreatedAt,
          }),
        },
      },
      { workflowRunId: runId, stepId: "validate", issueId: null, status: "completed", completedAt: new Date(now.getTime() - 20 * MIN) },
      {
        id: qaStepRunId, workflowRunId: runId, stepId: "qa-mech", issueId: null, status: "failed",
        startedAt: new Date(now.getTime() - 10 * MIN), lastDispatchAttemptAt: new Date(now.getTime() - 10 * MIN),
        lastDispatchErrorAt: new Date(now.getTime() - 9 * MIN), lastDispatchErrorSummary: options.errorSummary ?? "qa_artifact_verdict_failed",
        lastDispatchRequestId: `req-${randomUUID()}`,
        metadata: { toolInvocation: { dispatchError: options.errorSummary ?? "qa_artifact_verdict_failed" }, toolResult: { success: false, error: options.errorSummary ?? "qa_artifact_verdict_failed" } },
      },
    ]);
    let recoveryIssueId: string | null = null;
    if (options.precreateCard) {
      recoveryIssueId = randomUUID();
      await db.insert(issues).values({ id: recoveryIssueId, companyId, missionId, assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_unblock", originId: oversightIssueId, status: "todo", title: "[Owner Action] Tool step failed: qa-mech" });
      await db.insert(workflowTransitionEvents).values({
        companyId, missionId, issueId: recoveryIssueId, workflowRunId: runId, workflowStepRunId: qaStepRunId,
        layer: "mission_owner_recovery", eventType: "owner_tool_recovery_target_v1", idempotencyKey: `owner-tool-card:${qaStepRunId}`,
        payload: { schemaVersion: 1, kind: "tool_step", workflowRunId: runId, stepRunId: qaStepRunId },
      });
      if (options.recordTargetlessDecision) {
        const wakeupId = randomUUID();
        await db.insert(agentWakeupRequests).values({ id: wakeupId, companyId, agentId: ownerAgentId, source: "test", status: "completed", issueId: recoveryIssueId, missionId, requestKind: "workflow_resume" });
        const [ownerRun] = await db.insert(heartbeatRuns).values({ companyId, agentId: ownerAgentId, issueId: recoveryIssueId, status: "succeeded", wakeupRequestId: wakeupId }).returning({ id: heartbeatRuns.id });
        await recordMissionOwnerDecision({
          db,
          issue: { id: recoveryIssueId, companyId, missionId },
          submission: { decision: "retry_source_issue", sourceIssueRef: oversightIssueId, reason: "retry without structured target" },
          sourceIssueId: oversightIssueId,
          heartbeatRunId: ownerRun.id,
        });
      }
    }
    return { companyId, ownerAgentId, missionId, runId, qaStepRunId, recoveryIssueId, now };
  }

  function supervise(s: Awaited<ReturnType<typeof seed>>) {
    return missionService(db).runMainExecutorSupervision({
      missionId: s.missionId, staleAfterMinutes: 1, now: s.now,
      applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false,
    });
  }

  const infiniteWaitText = "도구 단계 복구 대상이 지정되지 않아 무한 대기 루프를 중단하고 사람 결정을 요청했습니다";
  async function infiniteWaitCards(companyId: string) {
    const cards = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
    return cards.filter((card) => JSON.stringify(card).includes(infiniteWaitText));
  }

  it("suppresses creation of a wrong tool recovery card while mechanical rework is active", async () => {
    const s = await seed();
    const result = await supervise(s);
    expect(result.findings.join("\n")).toContain("mechanical_qa_rework_active");
    expect(result.findings.join("\n")).not.toContain("tool_step_failed_requires_recovery");
    const missionIssues = await db.select().from(issues).where(eq(issues.missionId, s.missionId));
    expect(missionIssues.some((issue) => issue.title.startsWith("[Owner Action] Tool step failed:"))).toBe(false);
    expect(await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.missionId, s.missionId), eq(workflowTransitionEvents.eventType, "owner_tool_recovery_target_v1"),
    ))).toHaveLength(0);
  });

  it("quarantines an existing wrong card instead of emitting the dead-target infinite-wait card", async () => {
    const s = await seed({ precreateCard: true, recordTargetlessDecision: true });
    const result = await supervise(s);
    expect(result.recoveryOutcomes).toContainEqual(expect.objectContaining({ kind: "no_op", outcome: "already_in_flight", reason: "mechanical_qa_rework_active" }));
    expect(result.findings.join("\n")).not.toContain("owner_tool_recovery_dead_target_breaker");
    expect(await infiniteWaitCards(s.companyId)).toHaveLength(0);
    const deadTargetEvents = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, s.companyId), eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation"),
    ));
    expect(deadTargetEvents.filter((row) => row.payload?.loopKey === "tool_recovery_target_missing")).toHaveLength(0);
  });

  it("still creates recovery escalation for a genuine tool fault signature", async () => {
    const s = await seed({ errorSummary: "qa_tool_failed" });
    const result = await supervise(s);
    expect(result.findings.join("\n")).toContain("tool_step_failed_requires_recovery");
    expect(result.findings.join("\n")).not.toContain("mechanical_qa_rework_active");
    const missionIssues = await db.select().from(issues).where(eq(issues.missionId, s.missionId));
    expect(missionIssues.some((issue) => issue.title.startsWith("[Owner Action] Tool step failed:"))).toBe(true);
  });

  it.each([
    ["stalled", { contractAgeMs: 121 * MIN }],
    ["cap-exhausted", { iterationIndex: 4 }],
  ] as const)("restores dead-target escalation for a %s loop", async (_label, options) => {
    const s = await seed({ ...options, precreateCard: true, recordTargetlessDecision: true });
    const result = await supervise(s);
    expect(result.recoveryOutcomes).toContainEqual(expect.objectContaining({ kind: "no_op", outcome: "requires_decision", reason: "target_missing" }));
    expect(result.findings.join("\n")).toContain("owner_tool_recovery_dead_target_breaker");
    expect(await infiniteWaitCards(s.companyId)).toHaveLength(1);
  });
});
