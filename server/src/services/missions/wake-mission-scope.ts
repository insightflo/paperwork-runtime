import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, issues, missions, workflowRuns, workflowStepRuns } from "@paperclipai/db";
import { conflict } from "../../errors.js";
import { canonicalUuidText, uuidTextSql } from "./mission-identity.js";
import { lockMissionTerminalFence } from "./terminal-cleanup-fence.js";

type WakeScopeInsert = Pick<typeof agentWakeupRequests.$inferInsert,
  "companyId" | "missionId" | "issueId" | "workflowRunId" | "workflowStepRunId" | "payload">;

type ResolvedLinks = {
  directMissionId: string | null;
  issueId: string | null;
  workflowRunId: string | null;
  workflowStepRunId: string | null;
  issueMissionId: string | null;
  runMissionId: string | null;
  stepMissionId: string | null;
  missionIds: string[];
};

function scopeConflict(): never {
  throw conflict("mission_scope_wakeup_conflict", { code: "mission_scope_wakeup_conflict" });
}

function payloadUuid(payload: unknown, key: string): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  return canonicalUuidText((payload as Record<string, unknown>)[key]);
}

/** Canonicalize the typed column and payload copy of one identity; disagreement is ambiguous scope. */
function oneReference(typed: unknown, payload: unknown, key: string): string | null {
  const values = new Set<string>();
  const typedValue = canonicalUuidText(typed);
  const payloadValue = payloadUuid(payload, key);
  if (typedValue) values.add(typedValue);
  if (payloadValue) values.add(payloadValue);
  if (values.size > 1) scopeConflict();
  return [...values][0] ?? null;
}

/** Hint-read and validate every schema-supported wake link in the owning company. No row lock is taken here. */
async function readWakeMissionLinks(
  tx: Db,
  values: WakeScopeInsert,
  opts: { allowMissingIssue?: boolean } = {},
): Promise<ResolvedLinks> {
  const directMissionId = oneReference(values.missionId, values.payload, "missionId");
  const issueId = oneReference(values.issueId, values.payload, "issueId");
  const workflowRunId = oneReference(values.workflowRunId, values.payload, "workflowRunId");
  const workflowStepRunId = oneReference(values.workflowStepRunId, values.payload, "workflowStepRunId");
  const missionIds = new Set<string>();
  if (directMissionId) missionIds.add(directMissionId);

  let issueMissionId: string | null = null;
  if (issueId) {
    const [issue] = await tx.select({ missionId: issues.missionId }).from(issues)
      .where(and(eq(issues.companyId, values.companyId), eq(issues.id, issueId))).limit(1);
    if (!issue && !opts.allowMissingIssue) scopeConflict();
    issueMissionId = canonicalUuidText(issue?.missionId);
    if (issueMissionId) missionIds.add(issueMissionId);
  }

  let runMissionId: string | null = null;
  if (workflowRunId) {
    const [run] = await tx.select({ missionId: workflowRuns.missionId }).from(workflowRuns)
      .where(and(eq(workflowRuns.companyId, values.companyId), eq(workflowRuns.id, workflowRunId))).limit(1);
    if (!run) scopeConflict();
    runMissionId = canonicalUuidText(run.missionId);
    if (runMissionId) missionIds.add(runMissionId);
  }

  let stepMissionId: string | null = null;
  if (workflowStepRunId) {
    const [step] = await tx.select({ missionId: workflowRuns.missionId, runCompanyId: workflowRuns.companyId })
      .from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
      .where(eq(workflowStepRuns.id, workflowStepRunId)).limit(1);
    if (!step || step.runCompanyId !== values.companyId) scopeConflict();
    stepMissionId = canonicalUuidText(step.missionId);
    if (stepMissionId) missionIds.add(stepMissionId);
  }

  if (missionIds.size > 1) scopeConflict();
  return { directMissionId, issueId, workflowRunId, workflowStepRunId,
    issueMissionId, runMissionId, stepMissionId, missionIds: [...missionIds].sort() };
}

function sameLinks(left: ResolvedLinks, right: ResolvedLinks) {
  return JSON.stringify({ ...left, missionIds: undefined }) === JSON.stringify({ ...right, missionIds: undefined })
    && left.missionIds.join(",") === right.missionIds.join(",");
}


export type WakeMissionCloseoutScopeInput = {
  missionId: string;
  issueIds: string[];
  wakeupIds: string[];
  runIds: string[];
  workflowRunIds?: string[];
  stepRunIds?: string[];
};

/** Closeout scans exactly the typed/payload identities that admission resolves; no second link grammar. */
export function wakeMissionCloseoutScopePredicates(input: WakeMissionCloseoutScopeInput): SQL[] {
  const predicates: SQL[] = [];
  if (input.wakeupIds.length > 0) predicates.push(inArray(agentWakeupRequests.id, input.wakeupIds));
  if (input.runIds.length > 0) predicates.push(inArray(agentWakeupRequests.runId, input.runIds));
  if (input.missionId.trim().length > 0) {
    predicates.push(eq(agentWakeupRequests.missionId, input.missionId));
    predicates.push(sql`(${agentWakeupRequests.payload} ? 'missionId') and (${uuidTextSql(sql`${agentWakeupRequests.payload}->>'missionId'`)} = ${input.missionId}::uuid)`);
  }
  if (input.issueIds.length > 0) {
    predicates.push(inArray(agentWakeupRequests.issueId, input.issueIds));
    predicates.push(sql`(${agentWakeupRequests.payload} ? 'issueId') and (${inArray(uuidTextSql(sql`${agentWakeupRequests.payload}->>'issueId'`), input.issueIds)})`);
  }
  if ((input.workflowRunIds?.length ?? 0) > 0) {
    predicates.push(inArray(agentWakeupRequests.workflowRunId, input.workflowRunIds!));
    predicates.push(sql`(${agentWakeupRequests.payload} ? 'workflowRunId') and (${inArray(uuidTextSql(sql`${agentWakeupRequests.payload}->>'workflowRunId'`), input.workflowRunIds!)})`);
  }
  if ((input.stepRunIds?.length ?? 0) > 0) {
    predicates.push(inArray(agentWakeupRequests.workflowStepRunId, input.stepRunIds!));
    predicates.push(sql`(${agentWakeupRequests.payload} ? 'workflowStepRunId') and (${inArray(uuidTextSql(sql`${agentWakeupRequests.payload}->>'workflowStepRunId'`), input.stepRunIds!)})`);
  }
  return predicates;
}


/**
 * Global wake-admission lock order: mission fence first, issue row second. The mission read is a
 * hint only; insertion revalidates it after the fence. A missing issue may remain a diagnostic skip,
 * so this preparatory lock does not turn that legacy branch into a scope conflict.
 */
export async function lockExecutableWakeMission(
  tx: Db,
  values: WakeScopeInsert,
): Promise<void> {
  const hints = await readWakeMissionLinks(tx, values, { allowMissingIssue: true });
  for (const missionId of hints.missionIds) await lockMissionTerminalFence(tx, values.companyId, missionId);
}

export async function lockExecutableWakeMissionThenIssue(
  tx: Db,
  values: WakeScopeInsert,
  issueId: string,
): Promise<void> {
  await lockExecutableWakeMission(tx, values);
  await tx.execute(sql`select id from issues where id = ${issueId} and company_id = ${values.companyId} for update`);
}

/**
 * Resolve one executable wake to at most one same-company mission, fence that mission, then
 * re-read links and mission state in the same transaction. Conflicting or unresolvable links are
 * rejected because admitting them would let closeout and admission interpret different scopes.
 */
export async function resolveExecutableWakeMissionScope(tx: Db, values: WakeScopeInsert): Promise<string[]> {
  const before = await readWakeMissionLinks(tx, values);
  for (const missionId of before.missionIds) await lockMissionTerminalFence(tx, values.companyId, missionId);
  const after = await readWakeMissionLinks(tx, values);
  if (!sameLinks(before, after)) scopeConflict();
  if (after.missionIds.length > 0) {
    const rows = await tx.select({ id: missions.id, status: missions.status }).from(missions)
      .where(and(eq(missions.companyId, values.companyId), eq(missions.id, after.missionIds[0])));
    if (rows.length !== after.missionIds.length) scopeConflict();
    if (rows.some((row) => row.status === "completed" || row.status === "cancelled")) {
      throw conflict("mission_terminal_wakeup_rejected");
    }
  }
  return after.missionIds;
}
