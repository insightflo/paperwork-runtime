// [파일 목적] 회사 단위 운영 자가점검(self-audit) 읽기 전용 스냅샷 서비스 — BOT-MEM-1D.
//   메모리(지식 패턴/에이전트 위키/지식 노드)·루틴·하트비트의 위생 지표 6종을 한 번에 집계한다.
// [불변식] 쓰기 없음. 단일 트랜잭션을 REPEATABLE READ + READ ONLY 로 열고(첫 문장),
//   generatedAt(now())과 모든 집계를 같은 스냅샷·같은 DB 시계(now(), make_interval)로 읽는다.
//   비밀값·프롬프트·원본 스택은 반환하지 않으며 숫자 카운터와 boolean 만 노출한다.
// [외부 연결] route: routes/dashboard.ts (GET /companies/:companyId/ops/self-audit).
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { badRequest } from "../errors.js";

export const SELF_AUDIT_DEFAULT_WINDOW_HOURS = 24;
export const SELF_AUDIT_MAX_WINDOW_HOURS = 168;
export const SELF_AUDIT_WIKI_FRESHNESS_DAYS = 14;
const STUCK_RUN_MINUTES = 30;

export interface OpsSelfAuditSnapshot {
  companyId: string;
  generatedAt: string;
  windowHours: number;
  wikiFreshnessDays: number;
  healthy: boolean;
  memory: {
    knowledgePatterns: {
      activeCount: number;
      draftCount: number;
      supersededCount: number;
      duplicateActiveTitleGroups: number;
    };
    agentWiki: { activeCount: number; resolvedCount: number; staleActiveCount: number };
    knowledgeNodes: {
      activeCount: number;
      retiredCount: number;
      duplicateActiveTitleGroups: number;
      orphanParentCount: number;
    };
  };
  routines: { failedInWindow: number; coalescedInWindow: number };
  heartbeats: { stuckRunningCount: number; contextBudgetExceededInWindow: number };
}

type Counters<T> = { [K in keyof T]: number };
type Memory = OpsSelfAuditSnapshot["memory"];

const INVALID_WINDOW = "windowHours must be an integer between 1 and 168";

/** omitted/undefined/"" -> 24; otherwise a strict integer string (or integer number) in 1..168. */
export function parseSelfAuditWindowHours(raw: unknown): number {
  if (raw === undefined || raw === "") return SELF_AUDIT_DEFAULT_WINDOW_HOURS;
  let value: number;
  if (typeof raw === "string" && /^\d+$/.test(raw)) value = Number(raw);
  else if (typeof raw === "number" && Number.isInteger(raw)) value = raw;
  else throw badRequest(INVALID_WINDOW);
  if (!Number.isSafeInteger(value) || value < 1 || value > SELF_AUDIT_MAX_WINDOW_HOURS) {
    throw badRequest(INVALID_WINDOW);
  }
  return value;
}

function firstRow(result: unknown): Record<string, unknown> {
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown } | null)?.rows;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  return row && typeof row === "object" ? (row as Record<string, unknown>) : {};
}

function counters<T extends object>(row: Record<string, unknown>, keys: Array<keyof T & string>): Counters<T> {
  const out: Record<string, number> = {};
  for (const key of keys) out[key] = Number(row[key] ?? 0);
  return out as Counters<T>;
}

export function opsSelfAuditService(db: Db) {
  return {
    async snapshot(
      companyId: string,
      opts: { windowHours?: number } = {},
    ): Promise<OpsSelfAuditSnapshot> {
      const windowHours = opts.windowHours ?? SELF_AUDIT_DEFAULT_WINDOW_HOURS;
      return db.transaction(async (tx) => {
        await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
        const read = async (query: SQL) => firstRow(await tx.execute(query));

        const nowRow = await read(sql`SELECT now() AS "now"`);
        const generatedAt = new Date(nowRow.now as string | number | Date).toISOString();

        const patterns = await read(sql`
          SELECT
            count(*) FILTER (WHERE status = 'active')::int AS "activeCount",
            count(*) FILTER (WHERE status = 'draft')::int AS "draftCount",
            count(*) FILTER (WHERE status = 'superseded' OR superseded_by_id IS NOT NULL)::int AS "supersededCount",
            (SELECT count(*)::int FROM (
              SELECT 1 FROM company_knowledge_patterns d
              WHERE d.company_id = ${companyId} AND d.status = 'active'
                AND d.title IS NOT NULL AND length(trim(d.title)) > 0
              GROUP BY lower(trim(d.title)) HAVING count(*) > 1
            ) g) AS "duplicateActiveTitleGroups"
          FROM company_knowledge_patterns WHERE company_id = ${companyId}`);

        const wiki = await read(sql`
          SELECT
            count(*) FILTER (WHERE status = 'active')::int AS "activeCount",
            count(*) FILTER (WHERE status IN ('resolved', 'closed'))::int AS "resolvedCount",
            count(*) FILTER (
              WHERE status = 'active'
                AND last_seen_at < now() - make_interval(days => ${SELF_AUDIT_WIKI_FRESHNESS_DAYS}::int)
            )::int AS "staleActiveCount"
          FROM agent_wiki_entries WHERE company_id = ${companyId}`);

        const nodes = await read(sql`
          SELECT
            count(*) FILTER (WHERE n.status = 'active')::int AS "activeCount",
            count(*) FILTER (WHERE n.status = 'retired')::int AS "retiredCount",
            (SELECT count(*)::int FROM (
              SELECT 1 FROM knowledge_nodes d
              WHERE d.company_id = ${companyId} AND d.status = 'active'
                AND d.title IS NOT NULL AND length(trim(d.title)) > 0
              GROUP BY d.kb_id, lower(trim(d.title)) HAVING count(*) > 1
            ) g) AS "duplicateActiveTitleGroups",
            count(*) FILTER (
              WHERE n.status = 'active' AND n.parent_id IS NOT NULL AND p.id IS NULL
            )::int AS "orphanParentCount"
          FROM knowledge_nodes n
          LEFT JOIN knowledge_nodes p
            ON p.id = n.parent_id AND p.company_id = n.company_id
           AND p.kb_id = n.kb_id AND p.status = 'active'
          WHERE n.company_id = ${companyId}`);

        const routineRow = await read(sql`
          SELECT
            count(*) FILTER (WHERE status = 'failed')::int AS "failedInWindow",
            count(*) FILTER (WHERE coalesced_into_run_id IS NOT NULL)::int AS "coalescedInWindow"
          FROM routine_runs
          WHERE company_id = ${companyId}
            AND coalesce(triggered_at, created_at) >= now() - make_interval(hours => ${windowHours}::int)`);

        const heartbeatRow = await read(sql`
          SELECT
            count(*) FILTER (
              WHERE status = 'running' AND (
                (executor_owner_lease_expires_at IS NOT NULL AND executor_owner_lease_expires_at < now())
                OR (executor_owner_lease_expires_at IS NULL
                    AND coalesce(started_at, created_at) < now() - make_interval(mins => ${STUCK_RUN_MINUTES}::int))
              )
            )::int AS "stuckRunningCount",
            count(*) FILTER (
              WHERE error_code = 'context_budget_exceeded'
                AND created_at >= now() - make_interval(hours => ${windowHours}::int)
            )::int AS "contextBudgetExceededInWindow"
          FROM heartbeat_runs WHERE company_id = ${companyId}`);

        const memory: Memory = {
          knowledgePatterns: counters<Memory["knowledgePatterns"]>(patterns, [
            "activeCount", "draftCount", "supersededCount", "duplicateActiveTitleGroups",
          ]),
          agentWiki: counters<Memory["agentWiki"]>(wiki, ["activeCount", "resolvedCount", "staleActiveCount"]),
          knowledgeNodes: counters<Memory["knowledgeNodes"]>(nodes, [
            "activeCount", "retiredCount", "duplicateActiveTitleGroups", "orphanParentCount",
          ]),
        };
        const routines = counters<OpsSelfAuditSnapshot["routines"]>(routineRow, ["failedInWindow", "coalescedInWindow"]);
        const heartbeats = counters<OpsSelfAuditSnapshot["heartbeats"]>(heartbeatRow, [
          "stuckRunningCount", "contextBudgetExceededInWindow",
        ]);
        const healthy =
          heartbeats.stuckRunningCount === 0 &&
          heartbeats.contextBudgetExceededInWindow === 0 &&
          routines.failedInWindow === 0 &&
          memory.knowledgePatterns.duplicateActiveTitleGroups === 0 &&
          memory.knowledgeNodes.duplicateActiveTitleGroups === 0 &&
          memory.knowledgeNodes.orphanParentCount === 0;

        return {
          companyId,
          generatedAt,
          windowHours,
          wikiFreshnessDays: SELF_AUDIT_WIKI_FRESHNESS_DAYS,
          healthy,
          memory,
          routines,
          heartbeats,
        };
      });
    },
  };
}
