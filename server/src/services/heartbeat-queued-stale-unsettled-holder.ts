// server/src/services/heartbeat-queued-stale-unsettled-holder.ts
//
// [WAKE-STARVATION-1224 Stage A] stale_queued 실패 판정용 슬롯 규칙 하나.
// 시작 쪽 슬롯 계수(lifecycleActiveClause)는 정산되지 않은 종료 run(finalization v1,
// settled_at null)을 점유로 센다. 회수 쪽의 liveOccupiedSlots 는 그런 행을 살아있는
// 실행으로만 판정해 세지 않았다 — 그래서 자리가 없어 시작도 못한 run 이 같은 스윕에서
// stale_queued 실패로 정산됐다(2026-12-24 run eab908a3: promoteFirst=skipped_no_capacity
// 직후 실패; run 2327c511 이 정산 지연 중이었다).
// 이 규칙: 종료 후 미정산 run 은 finished_at 이 threshold 의 2 배를 넘지 않았고 정산
// 상태가 blocked_noncompensable 이 아니면 슬롯을 계속 점유한다. 그 밖(기한 초과·차단 상태·
// 플래그 꺼짐)에는 아무것도 더하지 않아 오늘의 회수 정리가 그대로 적용되고 아무것도
// 영원히 기다리지 않는다. finalization 행이 없는 미정산 run 도 점유한다(상태가
// blocked_noncompensable 이 아니므로) — recoverTerminalUnsettledRuns 가 곧 행을 만든다.
// 반드시 잠긴 트랜잭션(conn) 위에서 호출한다: 외부 커넥션(countActiveRunsForAgent)을
// 잠금 안에서 부르면 안 된다.
import { and, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { heartbeatRunFinalizations, heartbeatRuns, type Db } from "@paperwork/db";
import { BLOCKED_NONCOMPENSABLE_OUTCOME, TERMINAL_HEARTBEAT_RUN_STATUS_VALUES } from "./heartbeat-run-status.js";
import { isHeartbeatFinalizationV1Enabled } from "./heartbeat-finalization/flag.js";

/** 정산 안 된 종료 run 중 아직 슬롯을 점유하는 것의 run id 집합. 호출자가 live 점유와 run id 로 합집합한다. */
export async function unsettledFinalizationHolderRunIds(
  conn: Pick<Db, "select">,
  input: { companyId: string; agentId: string; thresholdMs: number },
): Promise<Set<string>> {
  if (!(await isHeartbeatFinalizationV1Enabled(conn))) return new Set();
  const rows = await conn
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .leftJoin(heartbeatRunFinalizations, eq(heartbeatRunFinalizations.heartbeatRunId, heartbeatRuns.id))
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
      inArray(heartbeatRuns.status, [...TERMINAL_HEARTBEAT_RUN_STATUS_VALUES]),
      eq(heartbeatRuns.finalizationVersion, 1),
      isNull(heartbeatRuns.settledAt),
      isNotNull(heartbeatRuns.finishedAt),
      gte(heartbeatRuns.finishedAt, new Date(Date.now() - 2 * input.thresholdMs)),
      sql`${heartbeatRunFinalizations.state} is distinct from ${BLOCKED_NONCOMPENSABLE_OUTCOME}`,
    ));
  return new Set(rows.map((row) => row.id));
}
