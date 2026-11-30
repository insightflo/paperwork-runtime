import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { workflowDefinitions, workflowRuns, type Db } from "@paperclipai/db";
import { createWorkflowRunWithDefinition } from "../../services/workflow/workflow-run-create.js";

type WorkflowRunRow = typeof workflowRuns.$inferSelect;

/**
 * Test-only run factory for admission paths that require the real launch contract:
 * create through the production run-creation path (metadata contract + execution-definition
 * snapshot in one transaction), then move the durable row to the fixture's terminal state.
 */
export async function insertFrozenWorkflowRun(db: Db, input: {
  readonly id?: string;
  readonly workflowId: string;
  readonly companyId: string;
  readonly missionId?: string | null;
  readonly status?: string;
  readonly triggeredBy?: string;
  readonly metadata?: Record<string, unknown>;
  readonly startedAt?: Date | null;
  readonly completedAt?: Date | null;
}): Promise<WorkflowRunRow> {
  const id = input.id ?? randomUUID();
  await createWorkflowRunWithDefinition(db, {
    workflowId: input.workflowId,
    companyId: input.companyId,
    ...(input.missionId ? { missionId: input.missionId } : {}),
    triggeredBy: input.triggeredBy ?? "test",
    ...(input.metadata ? { metadata: input.metadata } : {}),
  }, id);
  const terminal = {
    ...(input.status && input.status !== "pending" ? { status: input.status } : {}),
    ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
    ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
  };
  if (Object.keys(terminal).length > 0) {
    await db.update(workflowRuns).set(terminal).where(eq(workflowRuns.id, id));
  }
  const [row] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, id)).limit(1);
  if (!row) throw new Error(`frozen workflow run fixture insert failed: ${id}`);
  return row;
}

export async function insertFrozenWorkflowDefinitionAndRun(db: Db, input: {
  readonly definitionId?: string;
  readonly runId?: string;
  readonly companyId: string;
  readonly missionId?: string | null;
  readonly name?: string;
  readonly stepsJson?: unknown[];
  readonly status?: string;
  readonly startedAt?: Date | null;
  readonly completedAt?: Date | null;
}): Promise<{ definition: typeof workflowDefinitions.$inferSelect; run: WorkflowRunRow }> {
  const [definition] = await db.insert(workflowDefinitions).values({
    id: input.definitionId ?? randomUUID(),
    companyId: input.companyId,
    name: input.name ?? "frozen fixture workflow",
    ...(input.stepsJson ? { stepsJson: input.stepsJson } : {}),
  }).returning();
  const run = await insertFrozenWorkflowRun(db, {
    id: input.runId,
    workflowId: definition!.id,
    companyId: input.companyId,
    missionId: input.missionId,
    status: input.status,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
  });
  return { definition: definition!, run };
}
