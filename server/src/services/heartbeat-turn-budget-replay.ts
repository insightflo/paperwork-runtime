// server/src/services/heartbeat-turn-budget-replay.ts
//
// [파일 목적] turn-budget continuation 의 부모 disposition(처분)을 재진입 권위로 사용하는 helpers.
//   - 부모 런 행을 FOR UPDATE 로 직렬화해 같은 부모의 continuation 중복 주조를 막는다.
//   - admitted disposition 은 자식 런 생성과 같은 트랜잭션에서 부모 contextSnapshot 에 기록된다.
//   - 재진입은 커밋된 disposition 을 재사용한다(admitted → 기존 자식, blocked → 신규 주조 금지).
import { eq } from "drizzle-orm";
import { heartbeatRuns, issues, missions, type Db } from "@paperclipai/db";
import type { TurnBudgetContinuationCheckpoint } from "@paperclipai/adapter-utils";
import { TURN_BUDGET_CONTINUATION_ADMISSION_KEY } from "./heartbeat-retry-context.js";
import { parseObject } from "../adapters/utils.js";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import { writeHeartbeatRunContextSnapshot } from "./heartbeat-queue-lifecycle.js";
import { lockMissionTerminalFence } from "./missions/terminal-cleanup-fence.js";

export type TurnBudgetContinuationDisposition = {
  outcome: "blocked" | "admitted";
  cause: string;
  checkpoint: string | null;
  childRunId: string | null;
};

export function readTurnBudgetContinuationDisposition(
  context: Record<string, unknown> | null | undefined,
): TurnBudgetContinuationDisposition | null {
  const raw = parseObject(context?.[TURN_BUDGET_CONTINUATION_ADMISSION_KEY]);
  const outcome = raw.outcome;
  if (outcome !== "blocked" && outcome !== "admitted") return null;
  return {
    outcome,
    cause: readNonEmptyString(raw.cause) ?? "",
    checkpoint: readNonEmptyString(raw.checkpoint),
    childRunId: readNonEmptyString(raw.childRunId),
  };
}

export function buildContinuationAdmissionRecord(input: {
  outcome: "blocked" | "admitted";
  cause: string;
  checkpoint: string | null;
  checkpointSnapshot?: TurnBudgetContinuationCheckpoint | null;
  rotationReason?: string | null;
  childRunId?: string | null;
}) {
  return {
    version: 1,
    outcome: input.outcome,
    cause: input.cause,
    checkpoint: input.checkpoint,
    checkpointSnapshot: input.checkpointSnapshot ?? null,
    rotationReason: input.rotationReason ?? null,
    childRunId: input.childRunId ?? null,
    evaluatedAt: new Date().toISOString(),
  };
}

/** Lock the parent run row inside the retry transaction and read its committed disposition. */
export async function lockParentContinuationDisposition(tx: Db, parentRunId: string) {
  const rows = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, parentRunId)).for("update");
  const locked = rows[0] ?? null;
  const lockedContext = parseObject(locked?.contextSnapshot);
  return {
    locked,
    lockedContext,
    disposition: readTurnBudgetContinuationDisposition(lockedContext),
  };
}


/** Canonical continuation lock prelude: mission fence, then issue row. Parent/child run locks follow. */
export async function lockContinuationAdmissionScope(
  tx: Db,
  input: { companyId: string; missionId?: string | null; issueId?: string | null },
) {
  if (input.missionId) {
    await lockMissionTerminalFence(tx, input.companyId, input.missionId);
    await tx.select({ id: missions.id }).from(missions)
      .where(eq(missions.id, input.missionId)).for("update");
  }
  if (input.issueId) {
    await tx.select({ id: issues.id }).from(issues)
      .where(eq(issues.id, input.issueId)).for("update");
  }
}

/** Persist a blocked disposition under the same parent authority as an admitted enqueue. */
export async function writeBlockedContinuationDisposition(
  tx: Db,
  input: {
    parentRunId: string;
    parentContext: Record<string, unknown>;
    cause: string;
    checkpoint: string | null;
    checkpointSnapshot: TurnBudgetContinuationCheckpoint | null;
    rotationReason?: string | null;
    now: Date;
  },
) {
  const admission = buildContinuationAdmissionRecord({
    outcome: "blocked",
    cause: input.cause,
    checkpoint: input.checkpoint,
    checkpointSnapshot: input.checkpointSnapshot,
    rotationReason: input.rotationReason ?? null,
  });
  await writeHeartbeatRunContextSnapshot(tx, input.parentRunId,
    { ...input.parentContext, [TURN_BUDGET_CONTINUATION_ADMISSION_KEY]: admission }, input.now);
  return admission;
}

/** Persist the admitted disposition, bound to the committed child, in the same transaction. */
export async function writeAdmittedContinuationDisposition(
  tx: Db,
  input: {
    parentRunId: string;
    parentContext: Record<string, unknown>;
    cause: string;
    checkpoint: string | null;
    checkpointSnapshot: TurnBudgetContinuationCheckpoint | null;
    childRunId: string;
    now: Date;
  },
) {
  const admission = buildContinuationAdmissionRecord({
    outcome: "admitted",
    cause: input.cause,
    checkpoint: input.checkpoint,
    checkpointSnapshot: input.checkpointSnapshot,
    childRunId: input.childRunId,
  });
  await writeHeartbeatRunContextSnapshot(tx, input.parentRunId,
    { ...input.parentContext, [TURN_BUDGET_CONTINUATION_ADMISSION_KEY]: admission }, input.now);
  return admission;
}
