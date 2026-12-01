import { sql } from "drizzle-orm";
import { operatorDecisions } from "@paperclipai/db";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "./operator-decision-currentness.js";

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** humanCardExpiryAtMs 의 explicit-expiry 규칙과 같은 판정 — malformed 는 fallback 대상이자 row 오류다. */
export function hasMalformedHumanCardExpiry(sourceContext: unknown): boolean {
  const ctx = sourceContext && typeof sourceContext === "object" ? sourceContext as Record<string, unknown> : {};
  const explicit = readString(ctx.expiresAt);
  return explicit !== null && !Number.isFinite(Date.parse(explicit));
}

/**
 * SQL 은 후보를 넓게 고르는 프리필터일 뿐 수명 판정 권한이 아니다. 특히 legacy kind 누락 행은
 * 이벤트 조회로 kind 를 복원할 수 있으므로 같은 미션의 새 admitted 카드가 있으면 반드시 후보에 포함한다.
 * expiresAt 은 절대 SQL timestamptz 로 캐스트하지 않는다 — malformed legacy 문자열은 evaluator fallback 이 처리한다.
 */
export function retireEligibilitySql(now: Date) {
  const nowIso = now.toISOString();
  const missionId = sql`${operatorDecisions.sourceContext}->>'missionId'`;
  const terminalMission = sql`exists (select 1 from missions terminal_mission where terminal_mission.company_id = ${operatorDecisions.companyId} and (terminal_mission.id)::text = ${missionId} and terminal_mission.status in ('completed', 'cancelled'))`;
  const explicitExpiryPresent = sql`nullif(${operatorDecisions.sourceContext}->>'expiresAt', '') is not null`;
  const ttlSeconds = sql`case when (${operatorDecisions.sourceContext}->>'ttlMs') ~ '^[0-9]+(\.[0-9]+)?$' then (${operatorDecisions.sourceContext}->>'ttlMs')::numeric / 1000.0 when nullif(${operatorDecisions.sourceContext}->>'decisionKind', '') is null then 7200 when lower(${operatorDecisions.sourceContext}->>'decisionKind') = 'choice' then 7200 else 86400 end`;
  const ttlExpired = sql`((${explicitExpiryPresent}) or (${operatorDecisions.createdAt} + make_interval(secs => (${ttlSeconds})::float8)) <= ${nowIso})`;
  const anchorDoneOrMissing = sql`${operatorDecisions.issueId} is null or not exists (select 1 from issues anchor where anchor.company_id = ${operatorDecisions.companyId} and anchor.id = ${operatorDecisions.issueId}) or exists (select 1 from issues anchor where anchor.company_id = ${operatorDecisions.companyId} and anchor.id = ${operatorDecisions.issueId} and anchor.status = 'done')`;
  const newerAdmittedSameMission = sql`exists (select 1 from operator_decisions newer where newer.company_id = ${operatorDecisions.companyId} and newer.id <> ${operatorDecisions.id} and newer.status in ('pending', 'resolved') and newer.source_type = ${MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE} and newer.source_context->>'missionId' = ${missionId})`;
  return sql`(${terminalMission} or ((${ttlExpired}) and (${anchorDoneOrMissing})) or (${newerAdmittedSameMission}))`;
}
