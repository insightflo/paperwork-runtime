import { sql, type SQL } from "drizzle-orm";

/**
 * [oversight mission-dedup exemption] 같은 미션 중복 실행 방지(heartbeat.ts [B] 등록 경로,
 * [B3] 승격 경로, checkpoint model flag, QA 교정 전달)가 세는 "차단 실행" 후보에서
 * 아래 두 oversight 실행은 제외한다:
 *
 * - mission_owner_periodic_review (오너 정기 점검)
 * - mission_oversight_liveness_ghost (S1-42: 살아 있는 heartbeat 이 없는 running step 에 대한
 *   liveness lane 오너 wake; tool step 에는 progress 정책이 없으면 heartbeat 이 없으므로
 *   이 wake 가 같은 미션의 단계 승격을 막으면 미션이 점검 실행이 끝날 때까지 멈춘다)
 *
 * - 마커는 context_snapshot.wakeReason 과 source 둘 다 본다: adapter fallback·lost-process
 *   retry 가 wakeReason 을 덮어써도(retryOfRunId 보존, source 보존) 재시도 실행은 여전히
 *   면제된다. (두 source 값은 오너 oversight wake 경로에서만 쓰이므로 단계 실행이
 *   이 값으로 면제되는 경로는 없다.)
 * - 리뷰 과잉은 이미 30분 버킷 멱등 클레임(supervision.ts `mission-owner-periodic-review`)
 *   과 동일 wakeup coalesce 로 억제된다. ghost wake 도 2시간 버킷 멱등 클레임과
 *   no-progress guard 로 억제된다(mission-oversight-liveness-lane).
 * - 반대 방향(단계 실행 중 oversight 억제)은 유지된다: 단계 실행은 여전히 차단 후보에
 *   포함되므로, 단계 실행이 in-flight 면 oversight wakeup 은 [B] 에 의해 지연된다.
 *   다른 oversight 사유(failure, 오너 결정 등)는 여전히 차단으로 센다.
 * - 둘 다 해당 사유가 없는 실행은 보수적으로 여전히 차단으로 센다.
 *
 * 2026-09-11 RCA: 26분간 살아 있던 정기 점검 실행이 같은 미션의 TTS 단계 승격을
 * 8m44s 지연시킨 사고로 도입(queue_promotion_blocked_by_mission_dedup 관측 치).
 * 2026-12-26 RCA(S1-42): liveness ghost 오너 wake 실행이 같은 미션·에이전트의 승격 대기
 * 단계를 12분간 50회 차단한 사고(65 wakes/7일)로 ghost 사유를 면제 목록에 추가.
 */
export const missionDedupExemptOversightReviewClause: SQL = sql`coalesce(
  heartbeat_runs.context_snapshot ->> 'wakeReason',
  ''
) not in ('mission_owner_periodic_review', 'mission_oversight_liveness_ghost')
and coalesce(
  heartbeat_runs.context_snapshot ->> 'source',
  ''
) not in ('mission_owner_periodic_review', 'mission_oversight_liveness_ghost')`;
