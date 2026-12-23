// server/src/services/missions/dead-target-source-state.ts
//
// [목적] dead-target 순환 판정용 소스 상태 헬퍼(DEAD-TARGET-LIVE-PROGRESS-1). 2026-12-22 라이브
//   사고(tech-scout/tech-ai-news): 종결 소스+종결 owner action 쌍에 retry_source_issue grace default
//   가 매 틱 not_applied 마커와 사람 결정 카드를 반복 발행했다. (1) isDeadTargetRecoverySatisfied 는
//   "종결 owner action 이 같은 미션의 성공 종결(done) 소스를 가리키면 회복 만족"을 구조 필드만으로
//   판정한다(실패/시간초과 step row 가 하나라도 남으면 만족하지 않는다). (2) hasLiveSourceHeartbeatRun 은
//   소스 이슈 자체의 살아있는 heartbeat run(queued, 또는 최근 갱신된 running)을 회사 스코프로
//   조회한다 — 미션 전체 liveness 를 쓰지 않아 무관한 실행이 카드를 막지 않는다.
// [외부 연결] caller: services/missions/supervision-main.ts(grace 게이트),
//   mission-owner-dead-target-loop.ts(source-run-active 연기).
// [수정시 주의] 자연어 코멘트/마커 텍스트는 판정 근거로 쓰지 않는다(구조 행/상태만). 순환 키·임계치는
//   기존 mission-owner-dead-target-loop.ts 소유 — 이 파일은 상태 판정만 담당한다.
import { and, eq, gte, or, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperwork/db";
import { uuidAwareTextEqualitySql } from "./mission-identity.js";

/** 종결 owner action 상태 — 이 회복 쌍은 더 이상 자동 회복 대상이 아니다. */
const CLOSED_OWNER_ACTION_STATUSES: ReadonlySet<string> = new Set(["done", "cancelled"]);
/** 실패로 보는 step run 상태(실행 실패/시간 초과). 성공·의도적 취소는 만족 판정을 깨지 않는다. */
const FAILED_STEP_RUN_STATUSES: ReadonlySet<string> = new Set(["failed", "timed_out"]);
/** running run 을 살아있는 것으로 보는 최근 갱신 창(dead-target-owner-liveness 15분 기준과 동일). */
export const SOURCE_RUN_ACTIVE_FRESH_WINDOW_MS = 15 * 60 * 1000;

export type DeadTargetSourceIssueState = {
  readonly status: string;
  readonly hiddenAt: Date | null;
};

/** [회복 만족] owner action 종결(done/cancelled) + 소스 done·미숨김 + 실패 step row 없음. */
export function isDeadTargetRecoverySatisfied(input: {
  readonly ownerActionStatus: string;
  readonly source: DeadTargetSourceIssueState | null;
  readonly sourceStepRunStatuses: readonly string[];
}): boolean {
  if (!CLOSED_OWNER_ACTION_STATUSES.has(input.ownerActionStatus)) return false;
  if (!input.source || input.source.status !== "done" || input.source.hiddenAt != null) return false;
  return input.sourceStepRunStatuses.every((status) => !FAILED_STEP_RUN_STATUSES.has(status));
}

/** [소스 live run] 소스 이슈(또는 contextSnapshot.issueId)에 queued/신선 running run 이 있는지. */
export async function hasLiveSourceHeartbeatRun(db: Db, input: {
  readonly companyId: string;
  readonly sourceIssueIds: readonly string[];
  readonly now?: Date;
}): Promise<boolean> {
  const issueIds = [...new Set(input.sourceIssueIds)].filter((issueId) => issueId.length > 0);
  if (issueIds.length === 0) return false;
  const freshCutoff = new Date((input.now?.getTime() ?? Date.now()) - SOURCE_RUN_ACTIVE_FRESH_WINDOW_MS);
  const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId),
    or(...issueIds.map((issueId) => or(
      eq(heartbeatRuns.issueId, issueId),
      uuidAwareTextEqualitySql(sql`${heartbeatRuns.contextSnapshot} ->> 'issueId'`, issueId),
    ))),
    or(
      eq(heartbeatRuns.status, "queued"),
      and(eq(heartbeatRuns.status, "running"), gte(heartbeatRuns.updatedAt, freshCutoff)),
    ),
  )).limit(1);
  return Boolean(run);
}
