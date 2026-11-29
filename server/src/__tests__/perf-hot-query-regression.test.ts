import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  createDb,
  issues,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { findCachedToolStepRun } from "../services/workflow/dag-tool-step-lookups.js";
import { cancelOutstandingWorkflowIssues } from "../services/workflow/workflow-cancellation.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip perf hot query regression tests: ${support.reason ?? "unsupported"}`);

describeEP("perf hot query regressions", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("perf-hot-query-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(workflowStepRuns);
    await db.delete(issues);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("finds the newest matching cached tool step only within the same company workflow history", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "PerfCo", status: "active", issuePrefix: `PC${companyId.slice(0, 8)}` },
      { id: otherCompanyId, name: "OtherCo", status: "active", issuePrefix: `PO${otherCompanyId.slice(0, 8)}` },
    ]);
    const workflowId = randomUUID();
    const otherWorkflowId = randomUUID();
    await db.insert(workflowDefinitions).values([
      { id: workflowId, companyId, name: "Cached WF", stepsJson: [] },
      { id: otherWorkflowId, companyId, name: "Other WF", stepsJson: [] },
    ]);
    const currentRunId = randomUUID();
    const priorRunId = randomUUID();
    const mismatchRunId = randomUUID();
    const otherWorkflowRunId = randomUUID();
    const otherCompanyRunId = randomUUID();
    await db.insert(workflowRuns).values([
      { id: currentRunId, companyId, workflowId, status: "running", triggeredBy: "test" },
      { id: priorRunId, companyId, workflowId, status: "completed", triggeredBy: "test" },
      { id: mismatchRunId, companyId, workflowId, status: "completed", triggeredBy: "test" },
      { id: otherWorkflowRunId, companyId, workflowId: otherWorkflowId, status: "completed", triggeredBy: "test" },
      { id: otherCompanyRunId, companyId: otherCompanyId, workflowId, status: "completed", triggeredBy: "test" },
    ]);

    const stepId = "collect-service-source";
    const toolName = "collect";
    const args = { alpha: 1, beta: "x" };
    const now = new Date("2026-11-29T15:00:00.000Z");
    const metadataFor = (value: unknown) => ({
      toolInvocation: { toolName, args: value },
      toolResult: { success: true },
    });
    const [matching] = await db.insert(workflowStepRuns).values({
      workflowRunId: priorRunId,
      stepId,
      status: "completed",
      completedAt: new Date("2026-11-29T14:50:00.000Z"),
      metadata: metadataFor({ beta: "x", alpha: 1 }),
    }).returning();
    await db.insert(workflowStepRuns).values([
      {
        workflowRunId: mismatchRunId,
        stepId,
        status: "completed",
        completedAt: new Date("2026-11-29T14:55:00.000Z"),
        metadata: metadataFor({ alpha: 2, beta: "x" }),
      },
      {
        workflowRunId: otherWorkflowRunId,
        stepId,
        status: "completed",
        completedAt: new Date("2026-11-29T14:58:00.000Z"),
        metadata: metadataFor(args),
      },
      {
        workflowRunId: otherCompanyRunId,
        stepId,
        status: "completed",
        completedAt: new Date("2026-11-29T14:59:00.000Z"),
        metadata: metadataFor(args),
      },
      {
        workflowRunId: currentRunId,
        stepId,
        status: "completed",
        completedAt: new Date("2026-11-29T14:59:30.000Z"),
        metadata: metadataFor(args),
      },
    ]);

    const run = await db.select().from(workflowRuns).where(eq(workflowRuns.id, currentRunId)).then((rows) => rows[0]!);
    const definition = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, workflowId)).then((rows) => rows[0]!);
    const found = await findCachedToolStepRun({
      db,
      run,
      definition,
      step: {
        id: stepId,
        name: "Collect",
        agentId: "agent",
        dependencies: [],
        executionControls: { cacheEnabled: true, cacheTtlSeconds: 3600 },
      },
      toolName,
      args,
      now,
    });

    expect(found?.id).toBe(matching!.id);
  });

  it("cancels outstanding workflow issues only in the cancelled run company scope", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "CancelCo", status: "active", issuePrefix: `CC${companyId.slice(0, 8)}` },
      { id: otherCompanyId, name: "OtherCancelCo", status: "active", issuePrefix: `OC${otherCompanyId.slice(0, 8)}` },
    ]);
    const runId = randomUUID();
    const scopedIssueId = randomUUID();
    const legacyIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: scopedIssueId,
        companyId,
        title: "scoped workflow issue",
        status: "in_progress",
        originKind: "workflow_execution",
        originId: runId,
        originRunId: runId,
      },
      {
        id: legacyIssueId,
        companyId,
        title: "legacy workflow issue without origin id",
        status: "in_progress",
        originKind: "workflow_execution",
        originRunId: runId,
      },
      {
        companyId: otherCompanyId,
        title: "other company workflow issue",
        status: "in_progress",
        originKind: "workflow_execution",
        originId: runId,
        originRunId: runId,
      },
      {
        companyId,
        title: "already done workflow issue",
        status: "done",
        originKind: "workflow_execution",
        originId: runId,
        originRunId: runId,
      },
    ]);

    await cancelOutstandingWorkflowIssues(db, runId, companyId);

    const rows = await db.select().from(issues).where(eq(issues.originRunId, runId));
    const scopedAfter = rows.find((row) => row.id === scopedIssueId);
    const legacyAfter = rows.find((row) => row.id === legacyIssueId);
    const otherAfter = rows.find((row) => row.companyId === otherCompanyId);
    expect(scopedAfter?.status).toBe("cancelled");
    expect(scopedAfter?.checkoutRunId).toBeNull();
    expect(legacyAfter?.status).toBe("cancelled");
    expect(legacyAfter?.checkoutRunId).toBeNull();
    expect(otherAfter?.status).toBe("in_progress");
    expect(rows.find((row) => row.title === "already done workflow issue")?.status).toBe("done");
  });
});
