import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  agents, companies, issues, issueWorkProducts, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { continueCheckpointRun } from "../services/workflow/checkpoint-coarse-recovery.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";
import { createCascadeHarness } from "./helpers/failure-cascade-atomicity-fixture.js";

const T0 = new Date("2026-12-02T10:00:00.000Z");
const T1 = new Date("2026-12-02T10:10:00.000Z");
const T2 = new Date("2026-12-02T10:20:00.000Z");
const T3 = new Date("2026-12-02T10:30:00.000Z");

function ifControlResult(outcome: "condition_true" | "condition_false", evaluatedAt: Date) {
  return {
    nodeType: "if" as const,
    outcome,
    evaluatedAt: evaluatedAt.toISOString(),
    conditionCount: 1,
    combinator: "all" as const,
    sourceSummary: [{ stepId: "collect", title: "decision.json", path: "$.status" }],
  };
}

async function seedWorld(
  db: any,
  opts: { runStatus: "running" | "failed"; productUpdatedAt?: Date; includeIf?: boolean },
) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID();
  const workflowId = randomUUID(), runId = randomUUID(), issueId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: "P065d Co",
    issuePrefix: `P5${companyId.slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Worker", role: "engineer", status: "active",
    adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({
    id: missionId, companyId, ownerAgentId: agentId, title: "P065d-pre fence", status: "active", startedAt: T0,
  });
  const conditionGroup = {
    combinator: "all" as const,
    conditions: [{
      source: { kind: "work_product_json" as const, stepId: "collect", title: "decision.json", path: "$.status" },
      dataType: "string" as const, operator: "equals" as const, rightValue: "selected",
    }],
  };
  const steps: WorkflowStep[] = [
    { id: "collect", name: "Collect", type: "agent", agentId, dependencies: [] },
    ...(opts.includeIf ? [{
      id: "if-decision", name: "Decision", type: "if" as const, agentId, dependencies: ["collect"], conditionGroup,
    }] : []),
  ];
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "p065d-pre", stepsJson: steps });
  await db.insert(workflowRuns).values({
    id: runId, workflowId, companyId, missionId, status: opts.runStatus, triggeredBy: "test", createdAt: T0, startedAt: T0,
  });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, identifier: `P5-${randomUUID().slice(0, 5)}`, title: "collect",
    status: "done", completedAt: T1, originKind: "workflow_execution", originRunId: runId,
  });
  if (opts.productUpdatedAt) {
    await db.insert(issueWorkProducts).values({
      companyId, issueId, type: "file", provider: "local", externalId: "/tmp/p065d-decision.json",
      title: "decision.json", status: "active", isPrimary: true, createdAt: T0, updatedAt: opts.productUpdatedAt,
      metadata: { path: "/tmp/p065d-decision.json" },
    });
  }
  return { companyId, missionId, runId, issueId, steps };
}

describe("P0-65d-pre checkpoint recovery fences", () => {
  let owned: Awaited<ReturnType<typeof createCascadeHarness>>;
  const getOwned = async () => (owned ??= await createCascadeHarness());
  afterAll(async () => { await owned?.close(); }, 60_000);

  it("ghost-step isolation: never reopens live-only failed row outside frozen steps while reopening frozen failed step", async () => {
    const { db } = await getOwned();
    const w = await seedWorld(db, { runStatus: "failed" });
    const [frozenRow] = await db.insert(workflowStepRuns).values({
      workflowRunId: w.runId, stepId: "collect", status: "failed",
      startedAt: T0, completedAt: T1, metadata: {},
    }).returning();
    const [ghostRow] = await db.insert(workflowStepRuns).values({
      workflowRunId: w.runId, stepId: "live-only-ghost", status: "failed",
      startedAt: T0, completedAt: T1, lastDispatchErrorAt: T1, lastDispatchErrorSummary: "ghost fail",
      metadata: { controlNodeError: { message: "ghost boom", failedAt: T1.toISOString() } },
    }).returning();

    const outcome = await continueCheckpointRun(db, {
      runId: w.runId, companyId: w.companyId, steps: w.steps, now: T2,
    });

    expect(outcome.shouldSync).toBe(true);
    expect(outcome.idempotent).toBe(false);
    expect(outcome.reopenedStepRunIds).toEqual([frozenRow!.id]);
    expect(outcome.cappedStepRunIds).toEqual([]);

    const rows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, w.runId));
    expect(rows.find((r) => r.stepId === "live-only-ghost")).toEqual(ghostRow);
    expect(rows.find((r) => r.stepId === "collect")).toMatchObject({
      id: frozenRow!.id, status: "pending", retryCount: 1, executionGeneration: 1,
    });
  }, 30_000);

  it("stale-IF reset: resets stale completed IF node on an already-running run and does not swallow transition", async () => {
    const { db } = await getOwned();
    const w = await seedWorld(db, { runStatus: "running", includeIf: true, productUpdatedAt: T2 });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: w.runId, stepId: "collect", status: "completed", issueId: w.issueId, startedAt: T0, completedAt: T1, metadata: {} },
      {
        workflowRunId: w.runId, stepId: "if-decision", status: "completed", issueId: null, startedAt: T0, completedAt: T1,
        metadata: { controlNodeResult: ifControlResult("condition_false", T1) },
      },
    ]);

    const outcome = await continueCheckpointRun(db, {
      runId: w.runId, companyId: w.companyId, steps: w.steps, now: T3,
    });

    expect(outcome).toMatchObject({
      runId: w.runId, shouldSync: true, idempotent: false, reopenedStepRunIds: [], staleIfResetCount: 1,
    });
    const rows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, w.runId));
    const ifRow = rows.find((r) => r.stepId === "if-decision")!;
    expect(ifRow.status).toBe("pending");
    expect(ifRow.startedAt).toBeNull();
    expect(ifRow.completedAt).toBeNull();
    expect((ifRow.metadata as Record<string, unknown>).controlNodeResult).toBeUndefined();
    expect((ifRow.metadata as Record<string, unknown>).controlNodeReevaluation).toMatchObject({
      schemaVersion: 1, reason: "stale_if_verdict",
    });

    const events = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, w.runId));
    const continueEvents = events.filter((e) => e.eventType === "workflow_checkpoint_continue");
    expect(continueEvents).toHaveLength(1);
    expect(continueEvents[0]?.payload).toMatchObject({ staleIfResetCount: 1, idempotent: false });

    const repeat = await continueCheckpointRun(db, {
      runId: w.runId, companyId: w.companyId, steps: w.steps, now: T3,
    });
    expect(repeat).toMatchObject({ shouldSync: false, idempotent: true, staleIfResetCount: 0 });
  }, 30_000);

  it("fresh IF on a running run returns shouldSync: false and idempotent: true without transition event", async () => {
    const { db } = await getOwned();
    const w = await seedWorld(db, { runStatus: "running", includeIf: true, productUpdatedAt: T0 });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: w.runId, stepId: "collect", status: "completed", issueId: w.issueId, startedAt: T0, completedAt: T1, metadata: {} },
      {
        workflowRunId: w.runId, stepId: "if-decision", status: "completed", issueId: null, startedAt: T0, completedAt: T1,
        metadata: { controlNodeResult: ifControlResult("condition_true", T1) },
      },
    ]);

    const outcome = await continueCheckpointRun(db, {
      runId: w.runId, companyId: w.companyId, steps: w.steps, now: T3,
    });

    expect(outcome).toMatchObject({
      runId: w.runId, shouldSync: false, idempotent: true, reopenedStepRunIds: [], staleIfResetCount: 0,
    });
    const rows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, w.runId));
    expect(rows.find((r) => r.stepId === "if-decision")?.status).toBe("completed");
    const events = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, w.runId));
    expect(events.filter((e) => e.eventType === "workflow_checkpoint_continue")).toHaveLength(0);
  }, 30_000);
});
