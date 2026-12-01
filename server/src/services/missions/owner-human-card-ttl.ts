// [human-card TTL 2026-11-21] 만료된 pending 사람 카드의 감독 스윕.
//   수명 판정의 단일 권위는 operator-decision-stale-card-reconciler 다 — 이 wrapper 는
//   미션 감독 경로가 같은 분류(미션 종결 → 접수된 대체 → TTL+앵커 완료)를 호출하게 하고,
//   TTL 만료로 실제 회수된 카드만 보고한다. 카드는 자동 제출/재시도/재개하지 않는다.
import type { Db } from "@paperclipai/db";
import {
  reconcileStaleMissionHumanCards,
  STALE_HUMAN_CARD_RECONCILER_ACTOR_ID,
} from "../operator-decision-stale-card-reconciler.js";

export {
  CHOICE_CARD_TTL_MS,
  DEFAULT_HUMAN_CARD_TTL_MS,
  humanCardExpiryAtMs,
} from "../operator-decision-stale-card-reconciler.js";

// 과거 TTL 스윕 actor 이름은 진단/조회 호환을 위해 유지한다. 실제 취소 행위자는 reconciler 다.
export const HUMAN_CARD_TTL_SWEEP_ACTOR_ID = STALE_HUMAN_CARD_RECONCILER_ACTOR_ID;

export type HumanCardExpirySweepResult = {
  sweptCount: number;
  /** 수명 계약상 사람 카드는 자동 제출되지 않는다 — 항상 빈 배열이다. */
  autoAdvancedIds: string[];
  withdrawnIds: string[];
};

export async function sweepExpiredPendingHumanCards(
  db: Db,
  input: { companyId: string; missionId?: string; now?: Date } ,
): Promise<HumanCardExpirySweepResult> {
  const reconciled = await reconcileStaleMissionHumanCards(db, {
    companyId: input.companyId,
    missionId: input.missionId,
    now: input.now,
    batchLimit: 50,
  });
  const withdrawnIds = reconciled.cancellations
    .filter((row) => row.reason === "ttl_expired")
    .map((row) => row.id);
  return { sweptCount: withdrawnIds.length, autoAdvancedIds: [], withdrawnIds };
}
