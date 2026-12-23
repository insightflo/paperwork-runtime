import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { activityLog, agents, issueWorkProducts, issues, missions, operatorDecisions, workflowRuns, workflowStepOutputBindings, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import type { CreateOperatorDecisionInput } from "@paperwork/shared/types/operator-decision";
import { conflict, forbidden, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { publishLiveEvent } from "./live-events.js";
import { validateAndHashOperatorDecisionCreate } from "./operator-decision-result.js";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, readTargetSnapshot } from "./operator-decision-currentness.js";
import { activePlanDecisionHash } from "./operator-decision-server-context.js";
import type { operatorDecisionReadService } from "./operator-decisions-read.js";
import { connectOwnerHumanRequestCard, isOwnerHumanLifetimeCard, lockOwnerHumanRequestCard } from "./missions/owner-human-request-card.js";
import { lockLegacyOwnerHumanCardMission } from "./missions/owner-human-legacy-card-lock.js";
import { fenceMissionHumanCardAdmission } from "./operator-decision-human-card-fence.js";
import { findOperatorDecisionSuppressionReplay } from "./operator-decision-suppression.js";
import { lockMissionTerminalFence, type MissionTerminalCleanupDb } from "./missions/terminal-cleanup-fence.js";
import { assertMissionLatestCompletedRunRejectsOperatorDecision, assertOperatorDecisionMissionsOpen, isMissionTerminalOperatorDecisionRejection, resolveOperatorDecisionFenceMissionIds } from "./missions/operator-decision-mission-scope.js";
import { HUMAN_WAIT_REQUEST_KEY_PREFIX, HUMAN_WAIT_SOURCE_TYPE } from "./workflow/human-wait-engine-card.js";
import { scheduleRecoveryAnalysisPostCommit } from "./recovery/recovery-post-commit.js";
import { classifyNonRestartableFailure, guardCreateDecisionOptions, type NonRestartableFailureClass } from "./missions/human-card-options-contract.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_ID } from "./missions/workflow-restart-option.js";

export type OperatorDecisionActor = { type: "agent" | "user"; id: string };

type OperatorDecisionCreateDependencies = {
  read: Pick<ReturnType<typeof operatorDecisionReadService>, "getRequired">;
  conflictFor: (id: string, status: string, message?: string) => ReturnType<typeof conflict>;
};

type GuardDb = MissionTerminalCleanupDb;
const isCancelledOwnerHumanReplay = (decision: typeof operatorDecisions.$inferSelect) =>
  decision.status === "cancelled" && decision.sourceType === MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE;
const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const causeToken = (value: unknown) => {
  if (typeof value !== "string") return null;
  const token = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 160);
  return token || null;
};
const CAUSE_KEYS = ["rootCause", "failureKey", "failureCategory", "failureCause", "normalizedFailureCategory", "normalizedFailureCause", "loopKey", "errorCode", "cause", "reasonCode", "blocker"];
function scanCause(value: unknown, includeReason = false): string | null {
  const obj = asRecord(value);
  if (!obj) return null;
  for (const key of CAUSE_KEYS) {
    const token = causeToken(obj[key]);
    if (token) return `cause:${token}`; }
  if (includeReason) for (const key of ["reason", "kind"]) {
    const token = causeToken(obj[key]);
    if (token) return `cause:${token}`;
  }
  return null;
}
function terminalCause(payload: unknown): string | null {
  const runs = asRecord(payload)?.failedRuns;
  if (!Array.isArray(runs)) return null;
  const tokens = [...new Set(runs.map((run) => causeToken(asRecord(run)?.errorCode)).filter((v): v is string => Boolean(v)))].sort();
  return tokens.length > 0 ? `cause:${tokens.join("|")}` : null;
}
async function failureIdentity(db: GuardDb, companyId: string, missionId: string, sourceType: string, sourceId: string, sourceContext: unknown) {
  const ctx = asRecord(sourceContext);
  const direct = scanCause(ctx) ?? scanCause(asRecord(ctx?.missionOwnerHumanInput));
  if (direct) return direct;
  if (sourceType !== MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sourceId)) {
    const event = await db.select({ payload: workflowTransitionEvents.payload, reasonCode: workflowTransitionEvents.reasonCode })
      .from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, companyId),
        eq(workflowTransitionEvents.id, sourceId), eq(workflowTransitionEvents.missionId, missionId)))
      .then((rows) => rows[0] ?? null);
    const eventCause = causeToken(asRecord(event?.payload)?.decision) === "choice" ? null
      : scanCause(event?.payload) ?? terminalCause(event?.payload);
    if (eventCause) return eventCause;
  }
  if (causeToken(ctx?.decisionKind) === "choice") return null; const snapshot = asRecord(ctx?.targetSnapshot);
  const runId = typeof ctx?.workflowRunId === "string" && ctx.workflowRunId.trim() ? ctx.workflowRunId.trim()
    : typeof snapshot?.workflowRunId === "string" && snapshot.workflowRunId.trim() ? snapshot.workflowRunId.trim() : null;
  const stepId = typeof snapshot?.stepRunId === "string" && snapshot.stepRunId.trim() ? snapshot.stepRunId.trim() : "", issueId = typeof snapshot?.issueId === "string" && snapshot.issueId.trim() ? snapshot.issueId.trim() : "";
  return runId ? `run:${runId}:step:${stepId}:issue:${issueId}` : null;
}
async function pendingFailureDuplicate(db: GuardDb, companyId: string, missionId: string, sourceType: string, sourceId: string, sourceContext: unknown) {
  const incoming = await failureIdentity(db, companyId, missionId, sourceType, sourceId, sourceContext);
  if (!incoming) return null;
  const rows = await db.select({ id: operatorDecisions.id, sourceType: operatorDecisions.sourceType, sourceId: operatorDecisions.sourceId,
    sourceContext: operatorDecisions.sourceContext }).from(operatorDecisions)
    .where(and(eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.status, "pending"),
      sql`${operatorDecisions.sourceContext}->>'missionId' = ${missionId}`));
  for (const row of rows) {
    if (await failureIdentity(db, companyId, missionId, row.sourceType, row.sourceId, row.sourceContext) !== incoming) continue;
    const locked = await db.select({ id: operatorDecisions.id }).from(operatorDecisions).where(and(eq(operatorDecisions.companyId, companyId),
      eq(operatorDecisions.id, row.id), eq(operatorDecisions.status, "pending"))).limit(1).for("update")
      .then((lockedRows) => lockedRows[0] ?? null);
    if (locked) return locked.id;
  }
  return null;
}
async function detectNonRestartableFailure(db: GuardDb, companyId: string, input: CreateOperatorDecisionInput): Promise<NonRestartableFailureClass | null> {
  if (!input.definition.options.some((o) => o.id === WORKFLOW_RESTART_FROM_START_OPTION_ID)) return null;
  const ctx = asRecord(input.sourceContext), hr = input.definition.humanReview;
  const direct = classifyNonRestartableFailure([ctx?.rootCause, ctx?.failureKey, hr?.symptom, hr?.interpretation].filter((v): v is string => typeof v === "string").join("\n"));
  if (direct) return direct;
  const runId = input.sourceContext.workflowRunId ?? input.sourceContext.targetSnapshot?.workflowRunId ?? null;
  if (!runId) return null;
  const [step] = await db.select({ err: workflowStepRuns.lastDispatchErrorSummary }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
    .where(and(eq(workflowRuns.companyId, companyId), eq(workflowStepRuns.workflowRunId, runId), eq(workflowStepRuns.status, "failed"), isNotNull(workflowStepRuns.lastDispatchErrorSummary)))
    .orderBy(sql`${workflowStepRuns.lastDispatchErrorAt} desc nulls last`, sql`${workflowStepRuns.completedAt} desc nulls last`).limit(1);
  return classifyNonRestartableFailure(step?.err);
}
async function hasProducedArtifact(db: GuardDb, companyId: string, input: CreateOperatorDecisionInput) {
  const ctx = input.sourceContext, snapshot = ctx.targetSnapshot ?? null;
  if (ctx.artifactRefs.length > 0) return true;
  const issueIds = [...new Set([input.issueId, snapshot?.issueId].filter((v): v is string => typeof v === "string" && v.length > 0))], stepRunId = typeof snapshot?.stepRunId === "string" && snapshot.stepRunId ? snapshot.stepRunId : null;
  if (stepRunId) {
    const step = await db.select({ issueId: workflowStepRuns.issueId }).from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
      .where(and(eq(workflowStepRuns.id, stepRunId), eq(workflowRuns.companyId, companyId))).then((rows) => rows[0] ?? null);
    if (step?.issueId && !issueIds.includes(step.issueId)) issueIds.push(step.issueId);
  }
  if (issueIds.length > 0 && (await db.select({ id: issueWorkProducts.id }).from(issueWorkProducts).where(and(eq(issueWorkProducts.companyId, companyId),
    inArray(issueWorkProducts.issueId, issueIds), inArray(issueWorkProducts.type, ["artifact", "document"]))).limit(1)).length > 0) return true;
  const runId = ctx.workflowRunId ?? snapshot?.workflowRunId ?? null;
  if (runId && (await db.select({ id: workflowStepOutputBindings.id }).from(workflowStepOutputBindings)
    .where(and(eq(workflowStepOutputBindings.companyId, companyId), eq(workflowStepOutputBindings.workflowRunId, runId))).limit(1)).length > 0) return true;
  if (stepRunId && (await db.select({ id: workflowStepOutputBindings.id }).from(workflowStepOutputBindings)
    .where(and(eq(workflowStepOutputBindings.companyId, companyId), eq(workflowStepOutputBindings.consumerStepRunId, stepRunId))).limit(1)).length > 0) return true;
  if (ctx.missionId) {
    if ((await db.select({ id: workflowStepOutputBindings.id }).from(workflowStepOutputBindings)
      .innerJoin(workflowRuns, eq(workflowStepOutputBindings.workflowRunId, workflowRuns.id))
      .where(and(eq(workflowStepOutputBindings.companyId, companyId), eq(workflowRuns.missionId, ctx.missionId))).limit(1)).length > 0) return true;
    if ((await db.select({ id: issueWorkProducts.id }).from(issueWorkProducts)
      .innerJoin(issues, eq(issueWorkProducts.issueId, issues.id))
      .where(and(eq(issueWorkProducts.companyId, companyId), eq(issues.missionId, ctx.missionId), inArray(issueWorkProducts.type, ["artifact", "document"]))).limit(1)).length > 0) return true;
  }
  return false;
}

export function operatorDecisionCreateService(db: Db, { read, conflictFor }: OperatorDecisionCreateDependencies) {
  async function assertCreateOwnership(companyId: string, input: CreateOperatorDecisionInput, actor: OperatorDecisionActor) {
    if (actor.type === "agent") {
      const requester = await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, actor.id)).then((rows) => rows[0] ?? null);
      if (!requester || requester.companyId !== companyId) throw forbidden("Agent key cannot access another company");
    }
    if (input.issueId) {
      const issue = await db.select({ companyId: issues.companyId }).from(issues)
        .where(eq(issues.id, input.issueId)).then((rows) => rows[0] ?? null);
      if (!issue || issue.companyId !== companyId) throw unprocessable("Linked issue must belong to the company");
    }
  }

  async function loadReplay(executor: GuardDb, companyId: string, requestKey: string, requestHash: string) {
    const existing = await executor.select().from(operatorDecisions).where(and(eq(operatorDecisions.companyId, companyId),
      eq(operatorDecisions.requestKey, requestKey))).then((rows) => rows[0] ?? null);
    if (!existing) return null;
    if (isCancelledOwnerHumanReplay(existing)) throw conflict("owner_human_request_card_cancelled");
    if (existing.requestHash !== requestHash) throw conflictFor(existing.id, existing.status, "Operator decision request key conflict");
    return { decision: (await read.getRequired(existing.id)), replayed: true };
  }

  async function create(companyId: string, rawInput: unknown, actor: OperatorDecisionActor) {
    const validated = validateAndHashOperatorDecisionCreate(rawInput);
    // [APPROVAL-GATE-1224 7] 예약된 human_wait 표면은 공개 생성 경로에서 받지 않는다 — 엔진 직접 삽입만
    //   허용한다(공용 스키마·validateAndHashOperatorDecisionCreate 검사는 엔진도 쓰므로 여기서만 검사).
    const reservedSurface = validated.input.requestKey.startsWith(HUMAN_WAIT_REQUEST_KEY_PREFIX)
      ? "request_key_prefix" : validated.input.sourceType === HUMAN_WAIT_SOURCE_TYPE ? "source_type" : null;
    if (reservedSurface != null) {
      throw unprocessable(
        "human-wait: 요청 키 접두어와 workflow_human_wait source type 은 워크플로 엔진 전용 예약 표면입니다.",
        { code: "human_wait_surface_reserved", reserved: reservedSurface },
      );
    }
    await assertCreateOwnership(companyId, validated.input, actor);
    const preflightMissionIds = await resolveOperatorDecisionFenceMissionIds(db, companyId, validated.input);
    await assertOperatorDecisionMissionsOpen(db, companyId, preflightMissionIds);
    const lifetimeCard = isOwnerHumanLifetimeCard(validated.input);
    // Lifetime replay must pass the same locked authority/binding checks as a new create.
    // [결정 가능성 게이트] 판단 정보 패킷(definition.humanReview)이 없는 카드는 UI 버튼 잠금과
    // resolve 422(human_review_packet_required)로 결정 불가능한 죽은 카드가 된다(실제 사례:
    // 2026-10-06 rebind 승인 요청 2건). 생성 단계에서 거부해 요청자가 패킷을 갖춰 다시 만들게 한다.
    // 일반/구형 replay 도 이 게이트를 통과한 뒤 잠금된 트랜잭션 안에서 반환한다. 새 수명 카드는 아래 잠금 검사를 거친다.
    if (!validated.input.definition.humanReview) {
      throw unprocessable("판단 주제, 근거 원본 위치, 해석, 영향과 다음 단계(definition.humanReview)가 없는 결정 카드는 만들 수 없습니다. 패킷을 갖춰 다시 요청해 주세요.",
        { code: "human_review_packet_required" });
    }

    // [currentness gate] 스냅샷이 있으면 서버가 재검증할 식별자(issueId/workflowRunId/stepRunId)가
    //   최소 1개 필요하다 — 없으면 재검증 불가능한 죽은 스냅샷이 되므로 생성 단계에서 거부한다.
    const targetSnapshot = readTargetSnapshot(validated.input.sourceContext);
    if (targetSnapshot && targetSnapshot.issueId == null && targetSnapshot.workflowRunId == null && targetSnapshot.stepRunId == null) {
      throw unprocessable(
        "targetSnapshot 은 issueId, workflowRunId, stepRunId 중 최소 하나를 지정해야 합니다.",
        { code: "target_snapshot_identifier_required" },
      );
    }

    let committed: { id: string; replayed: boolean; deduplicated?: boolean };
    try {
      committed = await db.transaction(async (tx) => {
        const orderedFenceMissionIds = await resolveOperatorDecisionFenceMissionIds(tx, companyId, validated.input);
        for (const missionId of orderedFenceMissionIds) await lockMissionTerminalFence(tx, companyId, missionId);
        for (const missionId of orderedFenceMissionIds) {
          const [lockedMission] = await tx.select({ id: missions.id, status: missions.status }).from(missions)
            .where(and(eq(missions.companyId, companyId), eq(missions.id, missionId))).for("update");
          if (lockedMission?.status === "completed" || lockedMission?.status === "cancelled") throw conflict("mission_terminal_operator_decision_rejected");
          await assertMissionLatestCompletedRunRejectsOperatorDecision(tx, companyId, missionId);
        }
        if (!lifetimeCard) {
          const replay = await loadReplay(tx, companyId, validated.input.requestKey, validated.requestHash);
          if (replay) return { id: replay.decision.id, replayed: true };
        }
        const ownerCard = await lockOwnerHumanRequestCard(tx, companyId, validated.input, actor);
        if (ownerCard?.card) {
          if (isCancelledOwnerHumanReplay(ownerCard.card)) throw conflict("owner_human_request_card_cancelled");
          return { id: ownerCard.card.id, replayed: true };
        }
        await lockLegacyOwnerHumanCardMission(tx, companyId, validated.input);
        const missionId = validated.input.sourceContext.missionId;
        let storedSourceContext: typeof operatorDecisions.$inferInsert.sourceContext = validated.input.sourceContext;
        if (validated.input.sourceType === MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE && missionId) {
          await tx.select({ id: missions.id }).from(missions).where(and(
            eq(missions.id, missionId), eq(missions.companyId, companyId),
          )).for("update");
          const fence = await fenceMissionHumanCardAdmission(tx as unknown as Db, {
            companyId, missionId, sourceId: validated.input.sourceId,
            sourceContext: validated.input.sourceContext, actorId: actor.id,
          });
          if (fence.existingCardId) return { id: fence.existingCardId, replayed: true };
          storedSourceContext = { ...fence.storedSourceContext,
            planDecisionHash: await activePlanDecisionHash(tx, companyId, missionId) } as typeof storedSourceContext;
        }
        if (missionId) {
          const duplicateId = await pendingFailureDuplicate(tx, companyId, missionId,
            validated.input.sourceType, validated.input.sourceId, storedSourceContext);
          if (duplicateId) {
            logger.info({ companyId, missionId, operatorDecisionId: duplicateId, requestKey: validated.input.requestKey },
              "operator decision pending card deduplicated");
            return { id: duplicateId, replayed: true, deduplicated: true };
          }
        }
        const suppressedCardId = await findOperatorDecisionSuppressionReplay(tx, { companyId, sourceContext: storedSourceContext });
        if (suppressedCardId) return { id: suppressedCardId, replayed: true };
        const definition = guardCreateDecisionOptions(validated.input.definition, {
          artifactExists: ownerCard ? false : await hasProducedArtifact(tx, companyId, validated.input),
          nonRestartableFailure: ownerCard ? null : await detectNonRestartableFailure(tx, companyId, validated.input),
        });
        const [created] = await tx.insert(operatorDecisions).values({
          companyId, requestKey: validated.input.requestKey, requestHash: validated.requestHash, schemaVersion: 1,
          priority: validated.input.priority, interactionType: validated.input.interactionType,
          title: validated.input.title, description: validated.input.description,
          sourceType: validated.input.sourceType, sourceId: validated.input.sourceId, sourceContext: storedSourceContext,
          issueId: validated.input.issueId,
          requestedByAgentId: actor.type === "agent" ? actor.id : null,
          requestedByUserId: actor.type === "user" ? actor.id : null,
          definition, continuationMode: validated.input.continuationMode,
        }).returning({ id: operatorDecisions.id });
        await tx.insert(activityLog).values({
          companyId, actorType: actor.type, actorId: actor.id,
          agentId: actor.type === "agent" ? actor.id : null,
          action: "operator_decision.created", entityType: "operator_decision", entityId: created!.id,
          details: {
            schemaVersion: 1, operatorDecisionId: created!.id, requestKey: validated.input.requestKey,
            priority: validated.input.priority, interactionType: validated.input.interactionType,
            sourceType: validated.input.sourceType, sourceId: validated.input.sourceId,
            issueId: validated.input.issueId, continuationMode: validated.input.continuationMode,
          },
        });
        await connectOwnerHumanRequestCard(tx, ownerCard, created!.id);
        return { id: created!.id, replayed: false };
      });
    } catch (error) {
      if (isMissionTerminalOperatorDecisionRejection(error)) throw error;
      // A transaction error/response loss is not permission to replay an obsolete lifetime.
      const currentCardId = lifetimeCard ? await db.transaction(async (tx) => {
        const current = await lockOwnerHumanRequestCard(tx, companyId, validated.input, actor);
        return current?.card?.id ?? null;
      }) : null;
      const concurrentReplay = lifetimeCard
        ? currentCardId ? { decision: await read.getRequired(currentCardId), replayed: true } : null
        : await loadReplay(db, companyId, validated.input.requestKey, validated.requestHash);
      if (concurrentReplay) return concurrentReplay;
      throw error;
    }
    const { id, replayed } = committed;
    if (replayed) return { decision: await read.getRequired(id), replayed: true,
      ...(committed.deduplicated ? { deduplicated: true } : {}) };
    // [card alert] 신규 생성(비-replay)에만 발행한다 — replay 는 이미 알림을 받았으므로 멱등하게 스킵.
    publishLiveEvent({
      companyId,
      type: "operator_decision.created",
      payload: {
        operatorDecisionId: id,
        issueId: validated.input.issueId,
        missionId: validated.input.sourceContext.missionId ?? null,
        title: validated.input.title,
        priority: validated.input.priority,
      },
    });
    const recoveryMissionId = validated.input.sourceContext.missionId;
    if (validated.input.sourceType === MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE && recoveryMissionId) {
      scheduleRecoveryAnalysisPostCommit(db, {
        companyId,
        missionId: recoveryMissionId,
        ...(validated.input.sourceContext.workflowRunId ? { workflowRunId: validated.input.sourceContext.workflowRunId } : {}),
      });
    }
    return { decision: await read.getRequired(id), replayed: false };
  }

  return { create };
}
