import { and, asc, eq, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, issues, withTxTimeout, type Db } from "@paperwork/db";
import { parseObject } from "../adapters/utils.js";
import { assertHeartbeatRecoveryAdmission } from "./heartbeat-recovery-guard.js";
import { OPERATOR_DECISION_WAKE_PREFIX } from "./operator-decision-continuation-store.js";
import { promoteDeferredWakeupRequest, type HeartbeatFollowupPromotionDeps } from "./heartbeat-followup-promotion.js";
import { isWorkflowStepResumeWake } from "./heartbeat-workflow-resume-wake.js";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import { isQaCorrectionWakeKey } from "./quality/native-wake.js";

// heartbeat.ts DEFERRED_WAKE_CONTEXT_KEY 와 동일한 프로토콜 상수다. heartbeat.ts 를 import 하면
// 순환(hb → 본 모듈)이 생기므로, qa-correction-delivery-receipt.ts 와 같이 로컬로 정의한다.
const DEFERRED_WAKE_CONTEXT_KEY = "_paperclipWakeContext";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Wake = typeof agentWakeupRequests.$inferSelect;

function pending(error: unknown) {
  return error instanceof Error && error.message === "operator_decision_delivery_pending_acceptance";
}

/** [S1-51] Shared terminal-issue guard for deferred-wake promotion. Returns the rejection
 *  message when the issue is already terminal and the wake is not an allowed done-exception
 *  (workflow step resume, or mission-owner plan rework), and `null` when promotion may proceed.
 *  Callers own the durable fail write; the reason text is the stable contract the tests pin. */
export function deferredWakeTerminalIssueRejectionError(input: {
  request: Pick<Wake, "payload" | "reason" | "requestKind">;
  issue: Pick<typeof issues.$inferSelect, "status" | "originKind">;
  issueRunStartStatuses: readonly string[];
}): string | null {
  const { request, issue, issueRunStartStatuses } = input;
  const payload = parseObject(request.payload);
  const ctx = parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]);
  // deferred rows carry reason "issue_execution_deferred"; the true wake reason lives in ctx.
  const wakeReason = readNonEmptyString(ctx.wakeReason) ?? readNonEmptyString(request.reason);
  const allowDone = isWorkflowStepResumeWake({ requestKind: request.requestKind, reason: request.reason,
    payload, contextSnapshot: ctx })
    || (wakeReason === "mission_owner_plan_rework_requested" && issue.originKind === "mission_main_executor_plan");
  if (!issueRunStartStatuses.includes(issue.status) && !(allowDone && issue.status === "done")) {
    return `Deferred wake rejected: issue terminal (status=${issue.status})`;
  }
  return null;
}

/** Preserve authority/continuation -> wake lock order, then revalidate the locked stored row. */
export async function lockStoredRecoveryAdmission(tx: Tx, observed: Wake, contextKey: string) {
  const validate = (wake: Wake) => assertHeartbeatRecoveryAdmission(tx as unknown as Db, {
    ...wake, wakeupRequestId: wake.id, contextSnapshot: parseObject(wake.payload)[contextKey],
    operatorDecisionStoredAdmission: true,
  });
  try { await validate(observed); } catch (error) { if (pending(error)) return null; throw error; }
  const [locked] = await tx.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.id, observed.id), eq(agentWakeupRequests.companyId, observed.companyId),
  )).for("update");
  if (!locked) return null;
  try { await validate(locked); } catch (error) { if (pending(error)) return null; throw error; }
  return locked;
}

export function isStoredOperatorDecisionWake(wake: Pick<Wake, "idempotencyKey" | "payload">, contextKey: string) {
  const payload = parseObject(wake.payload), context = parseObject(payload[contextKey]);
  return wake.idempotencyKey?.startsWith(OPERATOR_DECISION_WAKE_PREFIX) === true
    || payload.kind === "operator_decision_resolution" || context.wakeReason === "operator_decision_resolved";
}

/** Promote accepted C08 deferred rows in a fresh root transaction; stale rows cannot roll back issue release.
 *  [rework r2] readWindow 는 후보 읽기 상한이다(기본값 = 오늘의 4×limit) — 증분 승격(limit=1)이
 *  막힌 deferred wake 4개 뒤의 claimable 5번째를 못 읽게 되지 않도록 호출자가 따로 전달한다. */
export async function promoteStoredDeferredWakes(db: Db, deps: HeartbeatFollowupPromotionDeps,
  agent: typeof agents.$inferSelect, limit: number,
  isWorkflowStepResumeWake: (input: { requestKind?: unknown; reason?: unknown; payload?: unknown; contextSnapshot?: unknown }) => boolean,
  readWindow?: number) {
  if (limit <= 0) return [];
  const contextKey = deps.deferredWakeContextKey;
  const candidates = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, agent.companyId), eq(agentWakeupRequests.agentId, agent.id),
    eq(agentWakeupRequests.status, "deferred_issue_execution"), sql`${agentWakeupRequests.runId} is null`,
  )).orderBy(asc(agentWakeupRequests.requestedAt)).limit(Math.max(readWindow ?? limit * 4, limit));
  const promoted: Array<Awaited<ReturnType<typeof promoteDeferredWakeupRequest>>> = [];
  for (const candidate of candidates) {
    if (promoted.length >= limit) break;
    const run = await withTxTimeout(db, async tx => {
      const [observed] = await tx.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.id, candidate.id), eq(agentWakeupRequests.companyId, agent.companyId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"), sql`${agentWakeupRequests.runId} is null`));
      if (!observed) return null;
      if (isQaCorrectionWakeKey(observed.idempotencyKey)
        || Object.hasOwn(parseObject(observed.payload), "qaCorrectionFollowup")) return null;
      const ownerDecision = isStoredOperatorDecisionWake(observed, contextKey);
      let lockedIssue: typeof issues.$inferSelect | null = null;
      let wake: Wake | null;
      try {
        if (ownerDecision)
          wake = await lockStoredRecoveryAdmission(tx, observed, contextKey);
        else {
          if (!observed.issueId) return null;
          [lockedIssue] = await tx.select().from(issues).where(and(eq(issues.id, observed.issueId),
            eq(issues.companyId, observed.companyId))).for("update");
          [wake] = await tx.select().from(agentWakeupRequests).where(and(
            eq(agentWakeupRequests.id, observed.id), eq(agentWakeupRequests.companyId, observed.companyId),
            eq(agentWakeupRequests.agentId, agent.id))).for("update");
        }
      }
      catch (error) {
        await tx.update(agentWakeupRequests).set({ status: "failed", finishedAt: new Date(),
          error: error instanceof Error ? error.message : "Recovery admission refused", updatedAt: new Date(),
        }).where(and(eq(agentWakeupRequests.id, observed.id),
          eq(agentWakeupRequests.status, "deferred_issue_execution"), sql`${agentWakeupRequests.runId} is null`));
        return null;
      }
      if (!wake?.issueId || wake.companyId !== agent.companyId || wake.agentId !== agent.id
        || wake.status !== "deferred_issue_execution" || wake.runId !== null) return null;
      const issue = ownerDecision ? await tx.select().from(issues).where(and(eq(issues.id, wake.issueId),
        eq(issues.companyId, wake.companyId))).for("update").then(rows => rows[0] ?? null) : lockedIssue;
      if (issue?.id !== wake.issueId) return null;
      if (!issue || issue.executionRunId || issue.checkoutRunId) return null;
      const rejection = deferredWakeTerminalIssueRejectionError({ request: wake, issue,
        issueRunStartStatuses: deps.issueRunStartStatuses });
      if (rejection) {
        await tx.update(agentWakeupRequests).set({ status: "failed", finishedAt: new Date(),
          error: rejection, updatedAt: new Date(),
        }).where(eq(agentWakeupRequests.id, wake.id));
        return null;
      }
      return promoteDeferredWakeupRequest(deps, tx, { deferred: wake, deferredAgent: agent, issue });
    });
    if (run) promoted.push(run);
  }
  return promoted;
}
