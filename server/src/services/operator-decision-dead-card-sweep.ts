import type { Db } from "@paperclipai/db";
import { reconcileStaleMissionHumanCards } from "./operator-decision-stale-card-reconciler.js";
import { sweepRunFailureEscalationCardsAfterResume } from "./operator-decision-run-resume-cancel.js";

/**
 * [purpose] mission_owner_human_input 카드의 두 번째 정리 경로.
 *   예전 구현은 종결 앵커의 updated_at 이 60초만 지나면 카드 나이·미션 상태·대체 카드와
 *   무관하게 취소해, 최신 실패 런의 tool-recovery 카드가 사람이 답하기 전에 사라졌다.
 *   이제 이 스윕은 독자 판정을 두지 않고 operator-decision-stale-card-reconciler 의
 *   단일 수명 규칙(미션 종결 → 내구 순서상 새 같은-kind 접수 카드 → TTL+완료/소실 앵커)에
 *   그대로 태운다. 종결 앵커나 실패 런의 존재만으로는 아무 것도 취소하지 않는다.
 * [safety] 취소는 pending→cancelled CAS 안에서만 일어나고 continuation/wakeup·재시도를 만들지
 *   않는다. safetyWindowMs 인자는 기존 호출부(native-reconciler)의 시그니처 호환을 위해 남긴다 —
 *   앵커 나이는 더 이상 취소 권위가 아니므로 판정에 쓰지 않는다.
 * [audit] actor 만 이 스윕 식별자를 유지하고 reason 은 공유 수명 규칙의 값(mission_terminal,
 *   run_replaced, superseded_by:<card>, ttl_expired)을 그대로 남긴다.
 */
export interface OperatorDecisionDeadCardSweepResult {
  checked: number;
  cancelled: number;
}

/** 스윕 주체 식별자 — activity 감사(actorId)와 취소 세부(cancelledByActorId)에 같은 값을 쓴다. */
export const DEAD_CARD_SWEEP_ACTOR_ID = "system:operator-decision-dead-card-sweep";
// 한 페이지 크기 — reconciler 가 시작 시점의 후보를 keyset 페이지로 모두 따라간다.
const SWEEP_BATCH_LIMIT = 25;
const DEFAULT_SAFETY_WINDOW_MS = 60_000;

export async function sweepTerminalAnchorDeadCards(
  db: Db,
  now = new Date(),
  _safetyWindowMs = DEFAULT_SAFETY_WINDOW_MS,
): Promise<OperatorDecisionDeadCardSweepResult> {
  // Legacy/direct resume writers were already committed before this periodic path runs. The
  // resume backfill therefore uses only structured event+run reads followed by pending CAS;
  // it never takes mission/run row locks after card locks.
  const resumed = await sweepRunFailureEscalationCardsAfterResume(db, {
    now,
    batchLimit: SWEEP_BATCH_LIMIT,
    actorId: DEAD_CARD_SWEEP_ACTOR_ID,
    trigger: "dead_card_sweep",
  });
  const reconciled = await reconcileStaleMissionHumanCards(db, {
    now,
    batchLimit: SWEEP_BATCH_LIMIT,
    actorId: DEAD_CARD_SWEEP_ACTOR_ID,
  });
  return {
    checked: resumed.checked + reconciled.checked,
    cancelled: resumed.cancelled + reconciled.cancelled,
  };
}
