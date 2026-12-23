import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  missionAgentRuntimes,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperwork/db";
import { buildPaperclipRuntimeBrief } from "@paperwork/adapter-utils";
import { renderQaRecheckScopeDirective } from "../services/workflow/qa-review-intensity.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { syncWorkflowRunState } from "../services/workflow/dag-engine.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEP = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping QA recheck intensity tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

/**
 * QA-REVIEW-INTENSITY S2: the validation recheck comment and the runtime brief
 * recheck section follow the QA rubric's re-review scope for the step's
 * intensity instead of a fixed "continue the full checklist".
 */
describe("recheck scope directives allow raising a newly seen Always-blocking defect", () => {
  it("light and standard directives state the newly-seen-defect exception exactly once", () => {
    expect(renderQaRecheckScopeDirective({ reviewIntensity: "light" }))
      .toBe("then re-check only those findings and the parts the fix changed, judged against the QA rubric's Always blocking list; a newly seen defect on that list must still be raised");
    expect(renderQaRecheckScopeDirective({ reviewIntensity: "standard" }))
      .toBe("then re-check those findings plus the parts the fix touched; a newly seen defect on the QA rubric's Always blocking list must still be raised");
  });
});

describe("runtime brief recheck section follows the QA rubric re-review scope", () => {
  const findings = [
    { id: "kr-data-missing", summary: "observations.kr_index absent in source data", layer: "source_data" },
  ];

  it("replaces the fixed full-checklist wording with the rubric scope wording", () => {
    const brief = buildPaperclipRuntimeBrief({ issueId: "issue-1", priorQaFindings: findings });
    expect(brief).toContain("[source_data] kr-data-missing");
    expect(brief).toContain("Verify each finding above against the current producer output");
    expect(brief).toContain(
      "then follow the QA rubric's re-review scope; if it states none, continue the full checklist",
    );
    expect(brief).not.toContain("before the full checklist");
    expect(brief).toContain(
      "재검수(recheck) 판정 원칙: 직전 회차 findings 해소 여부와 회귀(regression) 여부 중심으로 판정하고, 기존 범위 밖 새 기준으로 골대를 이동하지 마세요.",
    );
  });

  it("still omits the recheck section when no prior findings exist", () => {
    const brief = buildPaperclipRuntimeBrief({ issueId: "issue-1" });
    expect(brief).not.toContain("VALIDATION RECHECK");
    expect(brief).not.toContain("qa rubric's re-review scope");
  });
});

describeEP("validation recheck comment — scope per step review intensity", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId: string;
  let agentId: string;
  let missionId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("qa-recheck-intensity-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    missionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Intensity Co", status: "active" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "QA Agent", role: "qa",
      status: "idle", adapterType: "process", adapterConfig: {},
    });
    await db.insert(missions).values({
      id: missionId, companyId, ownerAgentId: agentId,
      title: "Intensity Mission", status: "active",
    });
  }, 60_000);

  afterEach(async () => {
    await waitForHeartbeatExecutionsToDrain(db);
    await db.delete(missionAgentRuntimes);
    await db.delete(agentRuntimeState);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueComments);
    await db.delete(workflowTransitionEvents);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
  });
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAndRecheck(input: { reviewIntensity?: "light" | "standard" | "strict"; withFindings?: boolean }): Promise<string> {
    const withFindings = input.withFindings !== false;
    const wfId = randomUUID();
    const runId = randomUUID();
    const producerStepId = `produce-${randomUUID().slice(0, 8)}`;
    const qaStepId = `qa-${randomUUID().slice(0, 8)}`;
    const steps = [
      { id: producerStepId, name: "Produce report", agentId, dependencies: [], graphWorkProductRequired: true },
      {
        id: qaStepId, type: "qa", name: "[QA] Inspection", agentId,
        dependencies: [producerStepId], graphWorkProductRequired: false,
        ...(input.reviewIntensity ? { reviewIntensity: input.reviewIntensity } : {}),
      },
    ];
    await db.insert(workflowDefinitions).values({ id: wfId, companyId, name: `wf-${wfId.slice(0, 8)}`, stepsJson: steps });
    await db.insert(workflowRuns).values({ id: runId, companyId, workflowId: wfId, missionId, status: "running", triggeredBy: "test" });

    const t0 = new Date(Date.now() - 3 * 60 * 60_000);
    const tv = new Date(Date.now() - 2 * 60 * 60_000);
    const producerCompletedAt = new Date(Date.now() - 60 * 60_000); // after verdict → recheck fires

    const producerIssue = await db.insert(issues).values({
      companyId, missionId, title: "Produce report", status: "done", assigneeAgentId: agentId,
      originKind: "workflow_execution", originRunId: runId, startedAt: t0, completedAt: producerCompletedAt,
    }).returning();
    const qaIssue = await db.insert(issues).values({
      companyId, missionId, title: "[QA] Inspection", status: "done", assigneeAgentId: agentId,
      originKind: "workflow_execution", originRunId: runId, startedAt: t0,
    }).returning();

    const stepRuns = await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: producerStepId, status: "completed", issueId: producerIssue[0].id, iterationIndex: 1, completedAt: producerCompletedAt },
      { workflowRunId: runId, stepId: qaStepId, status: "failed", issueId: qaIssue[0].id, iterationIndex: 0, completedAt: tv },
    ]).returning();
    const qaStepRunId = stepRuns.find((row) => row.stepId === qaStepId)!.id;

    const verdictHeartbeat = await db.insert(heartbeatRuns).values({
      companyId, missionId, issueId: qaIssue[0].id, agentId,
      invocationSource: "assignment", triggerDetail: "system", status: "succeeded", contextSnapshot: {},
      startedAt: new Date(tv.getTime() - 60_000), finishedAt: tv,
    }).returning();

    await db.insert(workflowTransitionEvents).values({
      companyId, missionId, workflowRunId: runId, issueId: qaIssue[0].id,
      workflowStepRunId: qaStepRunId, heartbeatRunId: verdictHeartbeat[0].id,
      eventType: "workflow_validation_verdict", layer: "workflow_validation", reason: "workflow_api",
      verdict: "request_changes", createdAt: tv,
      ...(withFindings ? { payload: { findings: [{ id: "kr-data-missing", summary: "observations.kr_index absent", layer: "source_data" }] } } : {}),
    });

    await syncWorkflowRunState(db, runId, "workflow_sync");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, qaIssue[0].id));
    const recheckComment = comments.find((comment) => comment.body.includes("### Workflow validation recheck"));
    expect(recheckComment).toBeDefined();
    return recheckComment!.body;
  }

  it("light step re-checks prior findings plus fix-changed parts against the rubric's Always blocking list", async () => {
    const body = await seedAndRecheck({ reviewIntensity: "light" });
    expect(body).toContain("Verify these previous REQUEST_CHANGES findings FIRST");
    expect(body).toContain(
      "then re-check only those findings and the parts the fix changed, judged against the QA rubric's Always blocking list; a newly seen defect on that list must still be raised:",
    );
    expect(body).toContain("[source_data] kr-data-missing");
    expect(body).not.toContain("light blocking list");
    expect(body).not.toContain("then continue the full checklist:");
  });

  it("standard step re-checks prior findings plus the parts the fix touched", async () => {
    const body = await seedAndRecheck({ reviewIntensity: "standard" });
    expect(body).toContain("Verify these previous REQUEST_CHANGES findings FIRST");
    expect(body).toContain(
      "then re-check those findings plus the parts the fix touched; a newly seen defect on the QA rubric's Always blocking list must still be raised:",
    );
    expect(body).not.toContain("then continue the full checklist:");
  });

  it("strict step keeps the full checklist", async () => {
    const body = await seedAndRecheck({ reviewIntensity: "strict" });
    expect(body).toContain("Verify these previous REQUEST_CHANGES findings FIRST");
    expect(body).toContain("then continue the full checklist:");
  });

  it("unknown stored intensity falls back to the standard scope", async () => {
    const body = await seedAndRecheck({ reviewIntensity: "intense" as "light" });
    expect(body).toContain(
      "then re-check those findings plus the parts the fix touched; a newly seen defect on the QA rubric's Always blocking list must still be raised:",
    );
  });

  it("keeps the comment unchanged when no prior findings exist", async () => {
    const body = await seedAndRecheck({ withFindings: false });
    expect(body).toContain("### Workflow validation recheck");
    expect(body).not.toContain("findings FIRST");
    expect(body).not.toContain("then re-check");
    expect(body).not.toContain("then continue the full checklist:");
  });
});
