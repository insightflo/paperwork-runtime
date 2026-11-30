import { sql, type SQL } from "drizzle-orm";
import { issues, operatorDecisions, workflowRuns, workflowStepRuns } from "@paperclipai/db";

export const UUID_TEXT_PATTERN =
  "^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

const ASCII_UUID_EDGE_WHITESPACE = /^[ \t\n\r]+|[ \t\n\r]+$/g;

/** The single UUID edge-whitespace grammar shared by TS keys and SQL JSON predicates. */
export function trimAsciiUuidWhitespace(value: string): string {
  return value.replace(ASCII_UUID_EDGE_WHITESPACE, "");
}

/** Canonical UUID text (lowercase, hyphenated); non-UUID text is not an identifier. */
export function canonicalUuidText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = trimAsciiUuidWhitespace(value).toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(compact)) return null;
  return [compact.slice(0, 8), compact.slice(8, 12), compact.slice(12, 16), compact.slice(16, 20),
    compact.slice(20)].join("-");
}

export function missionFenceIdentity(missionId: string) {
  return canonicalUuidText(missionId) ?? trimAsciiUuidWhitespace(missionId);
}

export function uuidTextSql(expression: SQL) {
  const compact = sql`regexp_replace(btrim(${expression}, chr(32) || chr(9) || chr(10) || chr(13)), ${"-"}, ${""}, ${"g"})`;
  return sql`(case when ${compact} ~* ${"^[0-9a-f]{32}$"} then (${compact})::uuid end)`;
}


/** Compare JSON text with UUID value semantics when the probe is a UUID, preserving exact non-UUID text behavior. */
export function uuidAwareTextEqualitySql(expression: SQL, value: string): SQL {
  const canonical = canonicalUuidText(value);
  if (canonical) return sql`${uuidTextSql(expression)} = ${canonical}::uuid`;
  return sql`${expression} = ${value}`;
}

function workflowRunLinkPredicate(companyId: string, missionId: string, expression: SQL) {
  return sql`exists (select 1 from ${workflowRuns}
    where ${workflowRuns.companyId} = ${companyId}
      and ${workflowRuns.missionId} = ${missionId}
      and ${workflowRuns.id} = ${uuidTextSql(expression)})`;
}

function workflowStepLinkPredicate(companyId: string, missionId: string, expression: SQL) {
  return sql`exists (select 1 from ${workflowStepRuns}
    inner join ${workflowRuns} on ${workflowStepRuns.workflowRunId} = ${workflowRuns.id}
    where ${workflowRuns.companyId} = ${companyId}
      and ${workflowRuns.missionId} = ${missionId}
      and ${workflowStepRuns.id} = ${uuidTextSql(expression)})`;
}

function issueLinkPredicate(companyId: string, missionId: string, expression: SQL) {
  return sql`exists (select 1 from ${issues}
    where ${issues.companyId} = ${companyId}
      and ${issues.missionId} = ${missionId}
      and ${issues.id} = ${uuidTextSql(expression)})`;
}

/** Supported operator-decision JSON links to a company-scoped mission, with UUID value semantics. */
export function operatorDecisionMissionLinkPredicates(companyId: string, missionIdInput: string): SQL[] {
  const missionId = canonicalUuidText(missionIdInput) ?? missionIdInput;
  const source = operatorDecisions.sourceContext;
  const directMission = uuidTextSql(sql`${source}->>'missionId'`);
  return [
    sql`${directMission} = ${missionId}::uuid`,
    workflowRunLinkPredicate(companyId, missionId, sql`${source}->>'workflowRunId'`),
    workflowRunLinkPredicate(companyId, missionId, sql`${source}->'targetSnapshot'->>'workflowRunId'`),
    workflowStepLinkPredicate(companyId, missionId, sql`${source}->'targetSnapshot'->>'stepRunId'`),
    issueLinkPredicate(companyId, missionId, sql`${source}->'targetSnapshot'->>'issueId'`),
  ];
}
