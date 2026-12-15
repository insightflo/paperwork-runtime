import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  approvals,
  companies,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issues,
  missions,
  workflowRecoveryAuthorities,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTerminalDecisions,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  seedBoundaryIntegrationRun,
  type BoundaryRunWorld,
  type BoundaryStepSeed,
} from "./helpers/run-terminal-boundary-integration-fixtures.js";
import {
  syncWorkflowRunForIssue,
} from "../services/workflow/recovered-step-run-continuation.js";
import { executeStepCloseoutTool } from "../services/workflow/step-closeout-tool.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;

type SeedOptions = {
  policyCause?: string;
  missionStatus?: string;
  runStatus?: "failed" | "running";
  siblingFailed?: boolean;
  protectedConsumer?: boolean;
};
type SeededWorld = BoundaryRunWorld & { decisionId: string | null };

describeEP("failed run recovered-step continuation", () => {
  let db: Db;
  let temp: EmbeddedPostgresTestDatabase;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("cp-bug2-recovered-step-");
    db = createDb(temp.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await temp?.cleanup();
  }, 60_000);

  async function seed(options: SeedOptions = {}): Promise<SeededWorld> {
    await db.delete(instanceSettings);
    await db.insert(instanceSettings).values({ singletonKey: "default", general: {},
      experimental: { enableRunReopenGuardV1: true, enableRunRecoveryServiceV1: true } });
    const running = options.runStatus === "running";
    const steps: BoundaryStepSeed[] = [
      { stepId: "build", status: running ? "running" : "failed", issueStatus: running ? "in_progress" : "blocked" },
      { stepId: "prescreen", status: "skipped", dependencies: ["build"], metadata: { failureCascadeSkipped: true } },
      { stepId: "validate", status: "skipped", dependencies: ["prescreen"], metadata: { failureCascadeSkipped: true } },
      ...(options.protectedConsumer ? [{ stepId: "published", status: "completed", dependencies: ["build"],
        metadata: { artifactExecution: { contract: { role: "publication" } } } }] : []),
      ...(options.siblingFailed ? [{ stepId: "sibling", status: "failed" }] : []),
    ];
    const world = await seedBoundaryIntegrationRun(db, { runStatus: running ? "running" : "failed", steps });
    const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, world.workflowId));
    const quietSteps = (definition?.stepsJson as Array<Record<string, unknown>>).map((step) =>
      step.id === "prescreen" || step.id === "validate" ? { ...step, agentId: "" } : step);
    await db.update(workflowDefinitions).set({ stepsJson: quietSteps }).where(eq(workflowDefinitions.id, world.workflowId));
    if (options.missionStatus) {
      await db.update(missions).set({ status: options.missionStatus }).where(eq(missions.id, world.missionId));
    }
    let decisionId: string | null = null;
    if (!running) {
      const policyCause = options.policyCause ?? "outcome_convergence";
      const deadline = policyCause === "recovery_deadline_hard";
      const [decision] = await db.insert(workflowTerminalDecisions).values({
        companyId: world.companyId, workflowRunId: world.runId, decidedAuthorityVersion: 0,
        decision: "failed", policyCause, discoveryPath: deadline ? "stuck_diagnostic" : "engine_recompute",
        origin: deadline ? "reconciler" : "dag_engine",
      }).returning({ id: workflowTerminalDecisions.id });
      decisionId = decision!.id;
    }
    return { ...world, decisionId };
  }

  async function finishBuildIssue(world: BoundaryRunWorld) {
    const issueId = world.issueIdsByStep.build!;
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, issueId));
    return syncWorkflowRunForIssue(db, issueId, "workflow_sync");
  }

  async function state(world: BoundaryRunWorld) {
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, world.runId));
    const rows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, world.runId));
    return { run, steps: new Map(rows.map((row) => [row.stepId, row])) };
  }

  async function expectRecovered(world: BoundaryRunWorld) {
    const current = await state(world);
    expect(current.run?.status).toBe("running");
    expect(current.steps.get("build")?.status).toBe("completed");
    expect(current.steps.get("prescreen")?.status).not.toBe("skipped");
    expect(current.steps.get("validate")?.status).not.toBe("skipped");
    expect((current.steps.get("prescreen")?.metadata as Record<string, unknown> | null)?.failureCascadeSkipped).not.toBe(true);
  }

  async function expectStillFailed(world: BoundaryRunWorld) {
    const current = await state(world);
    expect(current.run?.status).toBe("failed");
    expect(current.steps.get("prescreen")?.status).toBe("skipped");
  }

  async function addReplacementAuthority(world: SeededWorld) {
    const [approval] = await db.insert(approvals).values({ companyId: world.companyId,
      type: "workflow_replacement", status: "approved", payload: {} }).returning({ id: approvals.id });
    const [replacementRun] = await db.insert(workflowRuns).values({ companyId: world.companyId,
      workflowId: world.workflowId, missionId: world.missionId, triggeredBy: "test" }).returning({ id: workflowRuns.id });
    const [event] = await db.insert(workflowTransitionEvents).values({ companyId: world.companyId,
      eventType: "workflow_replacement_decision_v1", layer: "workflow_replacement", payload: {} }).returning({ id: workflowTransitionEvents.id });
    await db.insert(workflowRecoveryAuthorities).values({ companyId: world.companyId, workflowRunId: world.runId,
      targetAuthorityVersion: 0, resultingAuthorityVersion: 0, targetDecisionId: world.decisionId!,
      recoveryKind: "replacement_from_start_v1", requestedBy: "test", requestReference: randomUUID(),
      ownerDecisionEventId: event!.id, operatorApprovalId: approval!.id, replacementRunId: replacementRun!.id,
      requestHash: "a".repeat(64), replacementContract: {} });
  }

  async function seedHeartbeat(world: BoundaryRunWorld, issueId: string) {
    const heartbeatRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: heartbeatRunId, companyId: world.companyId,
      agentId: world.agentId, issueId, status: "succeeded", finishedAt: new Date(), settledAt: new Date() });
    return heartbeatRunId;
  }

  it("reopens unexecuted failure-cascade successors after the recovered issue closes done", async () => {
    const world = await seed();
    const result = await finishBuildIssue(world);
    expect(result?.status).toBe("failed");
    await expectRecovered(world);
    const entries = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, world.companyId),
      eq(activityLog.action, "workflow_run.recovered_step_auto_continued"),
    ));
    expect(entries).toHaveLength(1);
  });

  it("preserves protected publication consumers while reopening unexecuted skipped successors", async () => {
    const world = await seed({ protectedConsumer: true });
    await finishBuildIssue(world);
    await expectRecovered(world);
    const current = await state(world);
    expect(current.steps.get("published")?.status).toBe("completed");
    expect((current.steps.get("published")?.metadata as Record<string, unknown> | null)?.artifactExecution).toBeTruthy();
  });

  it.each(["paused", "cancelled"])("rejects auto-resume when mission status is %s", async (missionStatus) => {
    const world = await seed({ missionStatus });
    await finishBuildIssue(world);
    await expectStillFailed(world);
  });

  it.each(["recovery_deadline_hard", "operator_cancel", "budget_hard_stop"])(
    "rejects auto-resume for human-decision policy cause %s", async (policyCause) => {
      const world = await seed({ policyCause });
      await finishBuildIssue(world);
      await expectStillFailed(world);
    },
  );

  it.each(["replacement", "sibling_failed"])("rejects auto-resume with %s", async (variant) => {
    const world = await seed({ siblingFailed: variant === "sibling_failed" });
    if (variant === "replacement") await addReplacementAuthority(world);
    await finishBuildIssue(world);
    await expectStillFailed(world);
  });

  it.each(["in_flight", "budget_exceeded"])("rejects auto-resume with %s", async (variant) => {
    const world = await seed();
    if (variant === "in_flight") {
      await db.insert(heartbeatRuns).values({ companyId: world.companyId, agentId: world.agentId,
        issueId: world.issueIdsByStep.build!, workflowStepRunId: world.stepRunIdsByStep.build!,
        status: "running", startedAt: new Date() });
    } else {
      await db.update(companies).set({ budgetMonthlyCents: 1, spentMonthlyCents: 1 })
        .where(eq(companies.id, world.companyId));
    }
    await finishBuildIssue(world);
    await expectStillFailed(world);
  });

  it("does not loop on repeat sync and skips continuation inside a nested transaction", async () => {
    const world = await seed();
    await finishBuildIssue(world);
    const firstAuthorities = await db.select().from(workflowRecoveryAuthorities)
      .where(eq(workflowRecoveryAuthorities.workflowRunId, world.runId));
    expect(firstAuthorities).toHaveLength(1);
    await syncWorkflowRunForIssue(db, world.issueIdsByStep.build!, "workflow_sync");
    const secondAuthorities = await db.select().from(workflowRecoveryAuthorities)
      .where(eq(workflowRecoveryAuthorities.workflowRunId, world.runId));
    expect(secondAuthorities).toHaveLength(firstAuthorities.length);

    const nestedWorld = await seed();
    const issueId = nestedWorld.issueIdsByStep.build!;
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, issueId));
    await db.transaction(async (tx) => {
      const nestedResult = await syncWorkflowRunForIssue(tx as unknown as Db, issueId, "workflow_sync");
      expect(nestedResult?.status).toBe("failed");
    });
    await expectStillFailed(nestedWorld);
    const nestedAuthorities = await db.select().from(workflowRecoveryAuthorities)
      .where(eq(workflowRecoveryAuthorities.workflowRunId, nestedWorld.runId));
    expect(nestedAuthorities).toHaveLength(0);
  });

  it("connects step closeout post-commit for failed runs but leaves active runs untouched", async () => {
    const failedWorld = await seed();
    const failedIssueId = failedWorld.issueIdsByStep.build!;
    const failedHeartbeat = await seedHeartbeat(failedWorld, failedIssueId);
    const failedResponse = await executeStepCloseoutTool({ db, companyId: failedWorld.companyId,
      agentId: failedWorld.agentId, heartbeatRunId: failedHeartbeat, issueId: failedIssueId,
      toolName: "step_closeout", parameters: { issueId: failedIssueId, status: "done" } });
    expect(failedResponse.status).toBe(200);
    await expectRecovered(failedWorld);

    const activeWorld = await seed({ runStatus: "running" });
    const activeIssueId = activeWorld.issueIdsByStep.build!;
    const activeHeartbeat = await seedHeartbeat(activeWorld, activeIssueId);
    const beforeWakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, activeWorld.companyId));
    const activeResponse = await executeStepCloseoutTool({ db, companyId: activeWorld.companyId,
      agentId: activeWorld.agentId, heartbeatRunId: activeHeartbeat, issueId: activeIssueId,
      toolName: "step_closeout", parameters: { issueId: activeIssueId, status: "done" } });
    const afterWakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, activeWorld.companyId));
    expect(activeResponse.status).toBe(200);
    expect(afterWakes).toHaveLength(beforeWakes.length);
    const activeState = await state(activeWorld);
    expect(activeState.run?.status).toBe("running");
    expect(activeState.steps.get("build")?.status).toBe("completed");
  });

  it("keeps the original done sync result fail-open when continuation readiness throws", async () => {
    const world = await seed();
    const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, world.workflowId));
    const definitionSteps = (definition?.stepsJson as Array<Record<string, unknown>>).map((step) => step.id === "validate"
      ? { ...step, type: "tool", qaType: "structural", agentId: "", toolNames: ["missing-structural-validation"] }
      : step);
    await db.update(workflowDefinitions).set({ stepsJson: definitionSteps }).where(eq(workflowDefinitions.id, world.workflowId));
    const result = await finishBuildIssue(world);
    expect(result?.status).toBe("failed");
    const current = await state(world);
    expect(current.run?.status).toBe("failed");
    expect(current.steps.get("build")?.status).toBe("completed");
    expect(current.steps.get("prescreen")?.status).toBe("skipped");
  });
});
