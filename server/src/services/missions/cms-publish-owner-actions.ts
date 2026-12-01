// Owner-authority CMS publish-intent actions. The publish effect itself remains owned by the
// workflow publisher; replay here only re-enters the exact failed tool step for the same intent.
import { and, eq } from "drizzle-orm";
import {
  activityLog, effectIntents, missions, workflowRuns, workflowStepRuns, type Db, type EffectIntent,
} from "@paperclipai/db";
import type { MissionOwnerAction } from "@paperclipai/shared/validators/mission-owner-authority";
import { loadAppliedPayload, recordAppliedEvent, type OwnerActionResult } from "./mission-owner-execution-state.js";

export const CMS_PUBLISH_EFFECT_KIND = "workflow.cms_publish";
export const REPLAY_PUBLISH_INTENT_OPERATION = "replay_publish_intent";
export const RESET_PUBLISH_INTENT_OPERATION = "reset_publish_intent";
export const REPLAY_PUBLISH_INTENT_OPTION_ID = "replay-publish-intent";
export const RESET_PUBLISH_INTENT_OPTION_ID = "reset-publish-intent";
export const CMS_PUBLISH_OWNER_CAPABILITY_TTL_MS = 2 * 60 * 60 * 1000;
export const CMS_PUBLISH_OWNER_CAPABILITIES = [
  { operation: REPLAY_PUBLISH_INTENT_OPERATION, scope: "mission+intent", oneShot: true, ttlMs: CMS_PUBLISH_OWNER_CAPABILITY_TTL_MS },
  { operation: RESET_PUBLISH_INTENT_OPERATION, scope: "mission+intent", oneShot: true, ttlMs: CMS_PUBLISH_OWNER_CAPABILITY_TTL_MS },
] as const;

export type CmsPublishIntentTarget = Extract<MissionOwnerAction, { operation: typeof REPLAY_PUBLISH_INTENT_OPERATION | typeof RESET_PUBLISH_INTENT_OPERATION }>["target"];
export type CmsPublishOperation = typeof REPLAY_PUBLISH_INTENT_OPERATION | typeof RESET_PUBLISH_INTENT_OPERATION;
export type CmsCheck =
  | { ok: true; row: EffectIntent; stepRun: typeof workflowStepRuns.$inferSelect; run: typeof workflowRuns.$inferSelect }
  | { ok: false; status: 404 | 409; reasonCode: string };
type Tx = Pick<Db, "select" | "insert" | "update">;
const reject = (status: 404 | 409, reasonCode: string): CmsCheck => ({ ok: false, status, reasonCode });
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function isCmsPublishOperation(operation: MissionOwnerAction["operation"]): operation is CmsPublishOperation {
  return operation === REPLAY_PUBLISH_INTENT_OPERATION || operation === RESET_PUBLISH_INTENT_OPERATION;
}

function summaryMissionId(row: EffectIntent): string | null {
  const summary = row.resultSummary ?? {};
  for (const value of [summary.missionId, record(summary.publicationScope).missionId, record(summary.scope).missionId]) {
    if (typeof value === "string" && value) return value;
  }
  return null;
}

export async function checkCmsPublishIntentScope(db: Tx, input: {
  companyId: string; missionId: string; target: CmsPublishIntentTarget;
}): Promise<CmsCheck> {
  const { target } = input;
  const [row] = await db.select().from(effectIntents).where(and(
    eq(effectIntents.companyId, input.companyId), eq(effectIntents.effectKind, CMS_PUBLISH_EFFECT_KIND),
    eq(effectIntents.effectId, target.publishIntentEffectId),
  )).limit(1);
  if (!row) return reject(404, "cms_publish_intent_not_found");
  if (target.expectedParamsHash && target.expectedParamsHash !== row.paramsHash) return reject(409, "cms_publish_intent_payload_mismatch");
  const scopedMission = summaryMissionId(row);
  if (scopedMission && scopedMission !== input.missionId) return reject(409, "cms_publish_intent_scope_mismatch");
  const [binding] = await db.select({ stepRun: workflowStepRuns, run: workflowRuns }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
    .where(and(eq(workflowStepRuns.id, target.stepRunId), eq(workflowRuns.id, target.workflowRunId))).limit(1);
  if (!binding || binding.run.companyId !== input.companyId || binding.run.missionId !== input.missionId
    || binding.stepRun.workflowRunId !== binding.run.id) return reject(409, "cms_publish_intent_scope_mismatch");
  const boundToFailedAttempt = Boolean(target.failedDispatchRequestId) && row.attemptRunId === target.failedDispatchRequestId;
  const boundToCurrentAttempt = Boolean(binding.stepRun.lastDispatchRequestId) && row.attemptRunId === binding.stepRun.lastDispatchRequestId;
  if (!boundToFailedAttempt && !boundToCurrentAttempt) return reject(409, "cms_publish_intent_attempt_mismatch");
  return { ok: true, row, ...binding };
}

export async function checkCmsPublishIntentCurrent(db: Tx, input: {
  companyId: string; missionId: string; target: CmsPublishIntentTarget;
}): Promise<CmsCheck> {
  const scoped = await checkCmsPublishIntentScope(db, input);
  if (!scoped.ok) return scoped;
  const { target } = input;
  if (scoped.run.dispatchAuthorityVersion !== target.expectedAuthorityVersion) return reject(409, "stale_authority_version");
  if (scoped.stepRun.executionGeneration !== target.expectedExecutionGeneration) return reject(409, "stale_generation");
  if (scoped.stepRun.status !== "failed" || !target.failedDispatchRequestId
    || scoped.stepRun.lastDispatchRequestId !== target.failedDispatchRequestId
    || scoped.row.attemptRunId !== target.failedDispatchRequestId) return reject(409, "cms_publish_intent_attempt_mismatch");
  return scoped;
}

async function audit(db: Tx, row: EffectIntent, input: {
  action: string; operation: CmsPublishOperation; missionId: string; ownerAgentId: string; actionId: string; details?: Record<string, unknown>;
}) {
  await db.insert(activityLog).values({
    companyId: row.companyId, actorType: "agent", actorId: input.ownerAgentId, action: input.action,
    entityType: "effect_intent", entityId: row.effectId,
    details: { schemaVersion: "cms-publish-owner-action.v1", missionId: input.missionId, actionId: input.actionId,
      operation: input.operation, capability: { scope: "mission+intent", oneShot: true, ttlMs: CMS_PUBLISH_OWNER_CAPABILITY_TTL_MS },
      payloadHash: row.paramsHash, ...(input.details ?? {}) },
  });
}

export async function auditCmsPublishReplay(db: Tx, input: {
  row: EffectIntent; missionId: string; ownerAgentId: string; actionId: string;
}) {
  await audit(db, input.row, { action: "cms_publish_intent.owner_replay", operation: REPLAY_PUBLISH_INTENT_OPERATION,
    missionId: input.missionId, ownerAgentId: input.ownerAgentId, actionId: input.actionId });
}

type MutationOutcome = { ok: true; row: EffectIntent; receipt: string | null; noop: boolean } | { ok: false; status: 409; reasonCode: string };
function mutationReject(reasonCode: string): MutationOutcome { return { ok: false, status: 409, reasonCode }; }
function receiptOf(row: EffectIntent): string | null {
  const summary = row.resultSummary ?? {};
  const receipt = summary.resultJson ?? summary.receipt ?? summary.commandKey ?? null;
  return typeof receipt === "string" ? receipt : receipt ? JSON.stringify(receipt) : null;
}

export async function resetCmsPublishIntent(db: Db, input: {
  companyId: string; missionId: string; ownerAgentId: string; actionId: string; target: CmsPublishIntentTarget; reason: string;
  validateIntent: (tx: Db) => Promise<boolean>;
}): Promise<MutationOutcome> {
  return await db.transaction(async (tx): Promise<MutationOutcome> => {
    const asDb = tx as unknown as Db;
    await tx.select({ id: missions.id }).from(missions).where(and(eq(missions.id, input.missionId), eq(missions.companyId, input.companyId))).for("update").limit(1);
    if (!await input.validateIntent(asDb)) return mutationReject("owner_execution_stale");
    const check = await checkCmsPublishIntentCurrent(asDb, input);
    if (!check.ok) return mutationReject(check.reasonCode);
    const now = new Date();
    let row = check.row;
    let noop = row.status === "reset";
    if (row.status === "applied") return mutationReject("cms_publish_intent_already_applied");
    if (!noop) {
      if (row.status !== "intent") return mutationReject("cms_publish_intent_not_resettable");
      const summary = { ...(row.resultSummary ?? {}), reset: { schemaVersion: 1, reason: input.reason,
        ownerAgentId: input.ownerAgentId, actionId: input.actionId, missionId: input.missionId, at: now.toISOString() } };
      const [updated] = await tx.update(effectIntents).set({ status: "reset", resultSummary: summary, updatedAt: now })
        .where(and(eq(effectIntents.effectId, row.effectId), eq(effectIntents.status, "intent"))).returning();
      if (!updated) return mutationReject("cms_publish_intent_reset_lost");
      row = updated;
    }
    await recordAppliedEvent(asDb, input.companyId, { actionId: input.actionId, operation: RESET_PUBLISH_INTENT_OPERATION,
      missionId: input.missionId, workflowRunId: input.target.workflowRunId, stepRunId: input.target.stepRunId,
      authorityId: null, authorityVersion: input.target.expectedAuthorityVersion,
      executionGeneration: input.target.expectedExecutionGeneration, dispatchRequestId: input.target.failedDispatchRequestId });
    await audit(asDb, row, { action: noop ? "cms_publish_intent.owner_reset_noop" : "cms_publish_intent.owner_reset",
      operation: RESET_PUBLISH_INTENT_OPERATION, missionId: input.missionId, ownerAgentId: input.ownerAgentId,
      actionId: input.actionId, details: { reason: input.reason } });
    return { ok: true, row, receipt: receiptOf(row), noop };
  });
}

export async function recordCmsPublishReplayNoop(db: Db, input: {
  companyId: string; missionId: string; ownerAgentId: string; actionId: string; target: CmsPublishIntentTarget;
  validateIntent: (tx: Db) => Promise<boolean>;
}): Promise<MutationOutcome> {
  return await db.transaction(async (tx): Promise<MutationOutcome> => {
    const asDb = tx as unknown as Db;
    await tx.select({ id: missions.id }).from(missions).where(and(eq(missions.id, input.missionId), eq(missions.companyId, input.companyId))).for("update").limit(1);
    if (!await input.validateIntent(asDb)) return mutationReject("owner_execution_stale");
    const check = await checkCmsPublishIntentScope(asDb, input);
    if (!check.ok) return mutationReject(check.reasonCode);
    if (check.row.status !== "applied") return mutationReject("cms_publish_intent_not_applied");
    await recordAppliedEvent(asDb, input.companyId, { actionId: input.actionId, operation: REPLAY_PUBLISH_INTENT_OPERATION,
      missionId: input.missionId, workflowRunId: input.target.workflowRunId, stepRunId: input.target.stepRunId,
      authorityId: null, authorityVersion: input.target.expectedAuthorityVersion,
      executionGeneration: input.target.expectedExecutionGeneration, dispatchRequestId: input.target.failedDispatchRequestId });
    await audit(asDb, check.row, { action: "cms_publish_intent.owner_replay_noop", operation: REPLAY_PUBLISH_INTENT_OPERATION,
      missionId: input.missionId, ownerAgentId: input.ownerAgentId, actionId: input.actionId, details: { reason: "already_applied" } });
    return { ok: true, row: check.row, receipt: receiptOf(check.row), noop: true };
  });
}

export async function projectCmsPublishOwnerResult(db: Db, input: {
  companyId: string; missionId: string; actionId: string; operation: CmsPublishOperation; target: CmsPublishIntentTarget;
}): Promise<OwnerActionResult> {
  const base = { schemaVersion: 1 as const, actionId: input.actionId, operation: input.operation, requiredAction: null };
  const applied = await loadAppliedPayload(db, input.companyId, input.actionId);
  if (!applied) return { ...base, state: "blocked", reasonCode: "action_not_applied",
    evidence: [{ kind: "heartbeat", recordId: input.actionId, workflowRunId: null, stepRunId: null, executionGeneration: null, requestId: null }] };
  const scoped = await checkCmsPublishIntentScope(db, input);
  if (!scoped.ok) return { ...base, state: "superseded", reasonCode: scoped.reasonCode, evidence: [] };
  const receipt = receiptOf(scoped.row);
  const evidence = [{ kind: "artifact" as const, recordId: receipt ?? scoped.row.effectId,
    workflowRunId: input.target.workflowRunId, stepRunId: input.target.stepRunId,
    executionGeneration: scoped.stepRun.executionGeneration, requestId: scoped.row.attemptRunId }];
  if (input.operation === RESET_PUBLISH_INTENT_OPERATION) {
    return scoped.row.status === "reset"
      ? { ...base, state: "resolved", reasonCode: null, evidence }
      : { ...base, state: "needs_evidence", reasonCode: "cms_publish_intent_reset_missing", evidence,
        requiredAction: { kind: "wait_active_execution", targetId: scoped.row.effectId, reasonCode: "cms_publish_intent_reset_missing" } };
  }
  if (scoped.row.status === "applied") return { ...base, state: "resolved", reasonCode: null, evidence };
  if (scoped.stepRun.status === "pending") return { ...base, state: "delivery_pending", reasonCode: null, evidence };
  if (scoped.stepRun.status === "running") return { ...base, state: "executing", reasonCode: null, evidence };
  if (scoped.stepRun.status === "failed") return { ...base, state: "blocked", reasonCode: "tool_execution_failed", evidence };
  return { ...base, state: "needs_evidence", reasonCode: "cms_publish_intent_apply_missing", evidence,
    requiredAction: { kind: "wait_active_execution", targetId: scoped.row.effectId, reasonCode: "cms_publish_intent_apply_missing" } };
}

export function isCmsPublishIntentFailure(text: string | null | undefined): boolean {
  return Boolean(text && /cms-(publish-locked|intent-(invalid|mismatch)|external-effect-unknown)-operator-required|recorded-not-applied|cms_publish_intent_(conflict|busy)/i.test(text));
}
