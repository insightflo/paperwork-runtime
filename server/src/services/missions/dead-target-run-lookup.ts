// server/src/services/missions/dead-target-run-lookup.ts
// Mission-scoped dead-target workflow-run lookup plus claim-generation helpers. Lookup never trusts prose: every candidate is
// verified against workflow_runs in the same company and mission before use.
import { createHash } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import {
  issues,
  operatorDecisions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asUuid = (value: unknown): string | null =>
  typeof value === "string" && UUID_RE.test(value.trim()) ? value.trim() : null;
const RUN_STATUS_PRIORITY = ["failed", "timed_out", "cancelled"];
const runPriority = sql`case ${workflowRuns.status}
  when 'failed' then 0 when 'timed_out' then 1 when 'cancelled' then 2 else 9 end`;
const directRunPriority = sql`case ${workflowRuns.status}
  when 'failed' then 0 when 'timed_out' then 1 when 'cancelled' then 2
  when 'running' then 3 when 'pending' then 4 else 9 end`;
const directStepPriority = sql`case ${workflowStepRuns.status}
  when 'failed' then 0 when 'timed_out' then 1 when 'cancelled' then 2
  when 'running' then 3 when 'pending' then 4 else 9 end`;
const stepPriority = sql`case ${workflowStepRuns.status}
  when 'failed' then 0 when 'timed_out' then 1 when 'running' then 2
  when 'cancelled' then 3 when 'pending' then 4 else 9 end`;

type RunRow = Pick<typeof workflowRuns.$inferSelect, "id" | "workflowId" | "status" | "parentRunId" | "createdAt">;
type StepRow = Pick<typeof workflowStepRuns.$inferSelect, "id" | "stepId" | "status" | "lastDispatchErrorSummary">;
type TargetEventRow = Pick<typeof workflowTransitionEvents.$inferSelect, "workflowRunId" | "workflowStepRunId" | "issueId">;
export type DeadTargetWorkflowRunContext = {
  run: RunRow;
  step: StepRow | null;
  hasFailedRun: boolean;
  directBound: boolean;
};

async function verifyRun(db: Db, input: { companyId: string; missionId: string; runId: string | null }): Promise<RunRow | null> {
  const runId = asUuid(input.runId);
  if (!runId) return null;
  const [run] = await db.select({
    id: workflowRuns.id, workflowId: workflowRuns.workflowId, status: workflowRuns.status,
    parentRunId: workflowRuns.parentRunId, createdAt: workflowRuns.createdAt,
  }).from(workflowRuns).where(and(
    eq(workflowRuns.id, runId), eq(workflowRuns.companyId, input.companyId), eq(workflowRuns.missionId, input.missionId),
  )).limit(1);
  return run ?? null;
}

function loadTargetEvents(db: Db, input: { companyId: string; missionId: string; issueId?: string | null; excludeIssueId?: string | null }) {
  return db.select({
    workflowRunId: workflowTransitionEvents.workflowRunId,
    workflowStepRunId: workflowTransitionEvents.workflowStepRunId,
    issueId: workflowTransitionEvents.issueId,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.missionId, input.missionId),
    eq(workflowTransitionEvents.eventType, "owner_tool_recovery_target_v1"),
    ...(input.issueId ? [eq(workflowTransitionEvents.issueId, input.issueId)] : []),
    ...(input.excludeIssueId ? [or(isNull(workflowTransitionEvents.issueId), ne(workflowTransitionEvents.issueId, input.excludeIssueId))] : []),
  )).orderBy(desc(workflowTransitionEvents.createdAt)).limit(8);
}

async function verifyTargetEventRun(db: Db, input: { companyId: string; missionId: string; event: TargetEventRow }): Promise<RunRow | null> {
  let runId = asUuid(input.event.workflowRunId);
  if (!runId && input.event.workflowStepRunId) {
    const [step] = await db.select({ workflowRunId: workflowStepRuns.workflowRunId }).from(workflowStepRuns)
      .where(eq(workflowStepRuns.id, input.event.workflowStepRunId)).limit(1);
    runId = asUuid(step?.workflowRunId);
  }
  return verifyRun(db, { companyId: input.companyId, missionId: input.missionId, runId });
}

async function latestStepContext(db: Db, runId: string): Promise<StepRow | null> {
  const rows = await db.select({
    id: workflowStepRuns.id, stepId: workflowStepRuns.stepId, status: workflowStepRuns.status,
    lastDispatchErrorSummary: workflowStepRuns.lastDispatchErrorSummary,
  }).from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId))
    .orderBy(stepPriority, sql`${workflowStepRuns.lastDispatchErrorAt} desc nulls last`,
      sql`${workflowStepRuns.completedAt} desc nulls last`, sql`${workflowStepRuns.startedAt} desc nulls last`)
    .limit(1);
  return rows[0] ?? null;
}

async function contextForRun(db: Db, run: RunRow, step: StepRow | null, directBound: boolean): Promise<DeadTargetWorkflowRunContext> {
  return {
    run,
    step: step ?? await latestStepContext(db, run.id),
    hasFailedRun: run.parentRunId === null && run.status === "failed",
    directBound,
  };
}

/** Resolve the best verified workflow run for a dead-target card without crossing mission/company scope. */
export async function resolveDeadTargetWorkflowRunContext(db: Db, input: {
  companyId: string;
  missionId: string;
  loopKey: string;
  sourceIssueId?: string | null;
  ownerActionIssueId?: string | null;
  workflowRunId?: string | null;
}): Promise<DeadTargetWorkflowRunContext | null> {
  const scope = { companyId: input.companyId, missionId: input.missionId };
  const sourceIssueId = asUuid(input.sourceIssueId);
  const ownerActionIssueId = asUuid(input.ownerActionIssueId);
  const explicit = await verifyRun(db, { ...scope, runId: input.workflowRunId ?? null });
  if (explicit) return contextForRun(db, explicit, null, true);

  if (sourceIssueId) {
    const [byIssue] = await db.select({
      runId: workflowRuns.id, workflowId: workflowRuns.workflowId, runStatus: workflowRuns.status,
      parentRunId: workflowRuns.parentRunId, runCreatedAt: workflowRuns.createdAt,
      stepId: workflowStepRuns.id, logicalStepId: workflowStepRuns.stepId, stepStatus: workflowStepRuns.status,
      stepError: workflowStepRuns.lastDispatchErrorSummary,
    }).from(workflowStepRuns).innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
      .where(and(
        eq(workflowStepRuns.issueId, sourceIssueId), eq(workflowRuns.companyId, input.companyId),
        eq(workflowRuns.missionId, input.missionId),
      ))
      .orderBy(directRunPriority, directStepPriority, sql`case when ${workflowRuns.parentRunId} is null then 0 else 1 end`, desc(workflowRuns.createdAt))
      .limit(1);
    if (byIssue) {
      let run: RunRow = {
        id: byIssue.runId, workflowId: byIssue.workflowId, status: byIssue.runStatus,
        parentRunId: byIssue.parentRunId, createdAt: byIssue.runCreatedAt,
      };
      if (run.parentRunId) run = await verifyRun(db, { ...scope, runId: run.parentRunId }) ?? run;
      return contextForRun(db, run, {
        id: byIssue.stepId, stepId: byIssue.logicalStepId, status: byIssue.stepStatus,
        lastDispatchErrorSummary: byIssue.stepError,
      }, true);
    }
  }

  for (const event of ownerActionIssueId ? await loadTargetEvents(db, { ...scope, issueId: ownerActionIssueId }) : []) {
    const run = await verifyTargetEventRun(db, { ...scope, event });
    if (run) return contextForRun(db, run, null, true);
  }

  for (const issueId of [...new Set([sourceIssueId, ownerActionIssueId].filter((v): v is string => Boolean(v)))]) {
    const [issue] = await db.select({ originRunId: issues.originRunId }).from(issues)
      .where(and(eq(issues.companyId, input.companyId), eq(issues.id, issueId))).limit(1);
    const run = await verifyRun(db, { ...scope, runId: issue?.originRunId ?? null });
    if (run) return contextForRun(db, run, null, true);
  }

  const unanchoredRuns: RunRow[] = [];
  for (const event of await loadTargetEvents(db, { ...scope, excludeIssueId: ownerActionIssueId })) {
    const run = await verifyTargetEventRun(db, { ...scope, event });
    if (run && RUN_STATUS_PRIORITY.includes(run.status)) unanchoredRuns.push(run);
  }
  const unanchored = unanchoredRuns.sort((a, b) =>
    RUN_STATUS_PRIORITY.indexOf(a.status) - RUN_STATUS_PRIORITY.indexOf(b.status)
      || b.createdAt.getTime() - a.createdAt.getTime()
  )[0];
  if (unanchored) return contextForRun(db, unanchored, null, false);

  const [fallback] = await db.select({
    id: workflowRuns.id, workflowId: workflowRuns.workflowId, status: workflowRuns.status,
    parentRunId: workflowRuns.parentRunId, createdAt: workflowRuns.createdAt,
  }).from(workflowRuns).where(and(
    eq(workflowRuns.companyId, input.companyId), eq(workflowRuns.missionId, input.missionId),
    isNull(workflowRuns.parentRunId), inArray(workflowRuns.status, RUN_STATUS_PRIORITY),
  )).orderBy(runPriority, desc(workflowRuns.createdAt)).limit(1);
  return fallback ? contextForRun(db, fallback, null, false) : null;
}

/** Find the latest claim event/card for a base key, including resolved state for accurate reopen decisions. */
export async function findDeadTargetClaimCard(db: Db, companyId: string, baseClaimKey: string) {
  const [existing] = await db.select({ id: workflowTransitionEvents.id, createdAt: workflowTransitionEvents.createdAt })
    .from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, companyId),
      or(eq(workflowTransitionEvents.idempotencyKey, baseClaimKey), like(workflowTransitionEvents.idempotencyKey, `${baseClaimKey}:after:%`)),
    )).orderBy(desc(workflowTransitionEvents.createdAt)).limit(1);
  if (!existing) return null;
  const [card] = await db.select({
    id: operatorDecisions.id, status: operatorDecisions.status,
    resolvedAt: operatorDecisions.resolvedAt, cancelledAt: operatorDecisions.cancelledAt,
  }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.requestKey, `moi1:${existing.id}`),
  )).limit(1);
  return { eventId: existing.id, eventCreatedAt: existing.createdAt, cardId: card?.id ?? null,
    cardStatus: card?.status ?? null, cardResolvedAt: card?.resolvedAt ?? card?.cancelledAt ?? null };
}

/** Hash new post-cutoff terminal-run/not-applied evidence into the deterministic reopen generation. */
export async function findNewDeadTargetGenerationAfter(db: Db, input: {
  companyId: string; missionId: string; ownerActionIssueId: string; cutoffAt: Date;
}): Promise<string | null> {
  const ownerActionIssueId = asUuid(input.ownerActionIssueId);
  if (!ownerActionIssueId) return null;
  const [ownerAction] = await db.select({ status: issues.status }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, ownerActionIssueId))).limit(1);
  const [toolTarget] = await db.select({ workflowRunId: workflowTransitionEvents.workflowRunId })
    .from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.missionId, input.missionId),
      eq(workflowTransitionEvents.issueId, ownerActionIssueId), eq(workflowTransitionEvents.eventType, "owner_tool_recovery_target_v1"),
    )).limit(1);
  const openOwner = !ownerAction || (ownerAction.status !== "done" && ownerAction.status !== "cancelled");
  const [latestRun] = openOwner ? await db.select({
    id: workflowRuns.id, completedAt: workflowRuns.completedAt, createdAt: workflowRuns.createdAt,
  }).from(workflowRuns).where(and(
    eq(workflowRuns.companyId, input.companyId), eq(workflowRuns.missionId, input.missionId),
    inArray(workflowRuns.status, ["failed", "timed_out"]),
    sql`coalesce(${workflowRuns.completedAt}, ${workflowRuns.createdAt}) > ${input.cutoffAt.toISOString()}::timestamptz`,
    ...(toolTarget?.workflowRunId ? [eq(workflowRuns.id, toolTarget.workflowRunId)] : []),
  )).orderBy(desc(sql`coalesce(${workflowRuns.completedAt}, ${workflowRuns.createdAt})`)).limit(1) : [];
  const [latestNotApplied] = await db.select({ id: workflowTransitionEvents.id, createdAt: workflowTransitionEvents.createdAt })
    .from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.missionId, input.missionId),
      eq(workflowTransitionEvents.issueId, ownerActionIssueId),
      eq(workflowTransitionEvents.eventType, "mission_owner_decision_not_applied"), gt(workflowTransitionEvents.createdAt, input.cutoffAt),
    )).orderBy(desc(workflowTransitionEvents.createdAt)).limit(1);
  if (!latestRun && !latestNotApplied) return null;
  return createHash("sha256").update([
    latestRun ? `${latestRun.id}:${(latestRun.completedAt ?? latestRun.createdAt).toISOString()}` : "",
    latestNotApplied ? `${latestNotApplied.id}:${latestNotApplied.createdAt.toISOString()}` : "",
  ].join("|")).digest("hex").slice(0, 16);
}
