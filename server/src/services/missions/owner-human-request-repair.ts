// One-time, idempotent repair for tool-step human lifetimes persisted before recoveryTarget became mandatory.
import { and, eq } from "drizzle-orm";
import { activityLog, operatorDecisions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import {
  OWNER_HUMAN_LAYER, OWNER_HUMAN_SOURCE, ownerHumanCurrentKey, ownerHumanCurrentSchema,
  ownerHumanEndKey, ownerHumanLifetimeSchema, type OwnerHumanEnd, type OwnerHumanLifetime, type OwnerHumanTx,
} from "./owner-human-request-contract.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

async function withdrawPendingCard(tx: OwnerHumanTx, lifetime: OwnerHumanLifetime, now: Date) {
  const requestKey = lifetime.identityMode === "legacy_exact"
    ? `moi1:${lifetime.decisionEventId}` : `moi2:${lifetime.lifetimeId}`;
  const rows = await tx.update(operatorDecisions).set({ status: "cancelled", cancelledAt: now, updatedAt: now })
    .where(and(eq(operatorDecisions.companyId, lifetime.scope.companyId), eq(operatorDecisions.requestKey, requestKey),
      eq(operatorDecisions.status, "pending"))).returning({ id: operatorDecisions.id });
  if (rows.length === 0) return;
  await tx.insert(activityLog).values(rows.map((row) => ({
    companyId: lifetime.scope.companyId, actorType: "system" as const, actorId: "system:owner-human-recovery-target-repair",
    action: "operator_decision.cancelled", entityType: "operator_decision", entityId: row.id,
    details: { schemaVersion: 1, operatorDecisionId: row.id, requestKey, missionId: lifetime.scope.missionId,
      lifetimeId: lifetime.lifetimeId, reason: "owner_human_request_unrepairable" },
  })));
}

async function settleUnrepairable(tx: OwnerHumanTx, lifetime: OwnerHumanLifetime) {
  const [pointerRow] = await tx.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, lifetime.scope.companyId),
    eq(workflowTransitionEvents.idempotencyKey, ownerHumanCurrentKey(lifetime.scope)))).for("update");
  const pointer = ownerHumanCurrentSchema.safeParse(pointerRow?.payload);
  if (!pointerRow || !pointer.success || pointer.data.lifetimeId !== lifetime.lifetimeId || !pointer.data.recoveryNeeded) return;
  const payload: OwnerHumanEnd = { schemaVersion: 1, kind: "owner_human_end_v1", scope: lifetime.scope,
    lifetimeId: lifetime.lifetimeId, reason: "unrepairable", nextLifetimeId: null };
  const [end] = await tx.insert(workflowTransitionEvents).values({
    companyId: lifetime.scope.companyId, missionId: lifetime.scope.missionId,
    issueId: lifetime.anchorIssueId, heartbeatRunId: lifetime.heartbeatRunId,
    eventType: payload.kind, layer: OWNER_HUMAN_LAYER, reason: OWNER_HUMAN_SOURCE,
    reasonCode: OWNER_HUMAN_SOURCE, idempotencyKey: ownerHumanEndKey(lifetime.lifetimeId), payload,
  }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });
  const closureEventId = end?.id ?? (await tx.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, lifetime.scope.companyId),
      eq(workflowTransitionEvents.idempotencyKey, ownerHumanEndKey(lifetime.lifetimeId)))))[0]?.id;
  if (!closureEventId) return;
  await tx.update(workflowTransitionEvents).set({
    payload: { ...pointer.data, revision: pointer.data.revision + 1, recoveryNeeded: false,
      closure: { eventId: closureEventId, reason: "unrepairable" as const } },
  }).where(eq(workflowTransitionEvents.id, pointerRow.id));
  await withdrawPendingCard(tx, lifetime, new Date());
}

export async function repairOwnerHumanRecoveryTargetLifetimes(tx: OwnerHumanTx, input: {
  companyId: string; missionId: string;
}) {
  const rows = await tx.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.missionId, input.missionId),
    eq(workflowTransitionEvents.eventType, "owner_human_lifetime_v1"))).orderBy(workflowTransitionEvents.id);
  const counts = { scanned: 0, repaired: 0, withdrawn: 0 };
  for (const row of rows) {
    const raw = isRecord(row.payload) && isRecord(row.payload.submission) && row.payload.submission.recoveryTarget === null
      ? { ...row.payload, submission: Object.fromEntries(Object.entries(row.payload.submission)
        .filter(([key]) => key !== "recoveryTarget")) }
      : row.payload;
    const parsed = ownerHumanLifetimeSchema.safeParse(raw);
    if (!parsed.success || parsed.data.lifetimeId !== row.id || parsed.data.scope.target.kind !== "tool_step"
      || parsed.data.submission.recoveryTarget != null) continue;
    counts.scanned += 1;
    const lifetime = parsed.data;
    if (lifetime.scope.target.kind !== "tool_step") continue;
    const target = lifetime.scope.target;
    const [[run], [step], [decisionEvent]] = await Promise.all([
      tx.select().from(workflowRuns).where(eq(workflowRuns.id, target.workflowRunId)),
      tx.select().from(workflowStepRuns).where(and(eq(workflowStepRuns.id, target.stepRunId),
        eq(workflowStepRuns.workflowRunId, target.workflowRunId))),
      tx.select().from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.id, lifetime.decisionEventId),
        eq(workflowTransitionEvents.companyId, input.companyId))),
    ]);
    const decisionPayload = decisionEvent?.payload;
    const repairable = run?.companyId === input.companyId && run.missionId === input.missionId && step && isRecord(decisionPayload);
    if (!repairable) {
      const [ended] = await tx.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.companyId, input.companyId),
        eq(workflowTransitionEvents.idempotencyKey, ownerHumanEndKey(lifetime.lifetimeId))));
      if (!ended) {
        await settleUnrepairable(tx, lifetime);
        counts.withdrawn += 1;
      }
      continue;
    }
    const recoveryTarget = { kind: "tool_step" as const, workflowRunId: run.id, stepRunId: step.id,
      expectedAuthorityVersion: run.dispatchAuthorityVersion, expectedExecutionGeneration: step.executionGeneration,
      failedDispatchRequestId: step.lastDispatchRequestId };
    await tx.update(workflowTransitionEvents).set({ payload: { ...lifetime,
      submission: { ...lifetime.submission, recoveryTarget } } }).where(eq(workflowTransitionEvents.id, lifetime.lifetimeId));
    await tx.update(workflowTransitionEvents).set({ payload: { ...decisionPayload, recoveryTarget } })
      .where(eq(workflowTransitionEvents.id, lifetime.decisionEventId));
    counts.repaired += 1;
  }
  if (counts.repaired + counts.withdrawn > 0) {
    await tx.insert(activityLog).values({ companyId: input.companyId, actorType: "system",
      actorId: "system:owner-human-recovery-target-repair", action: "owner_human.recovery_target_repair_sweep",
      entityType: "mission", entityId: input.missionId, details: { schemaVersion: 1, ...counts } });
  }
  return counts;
}
