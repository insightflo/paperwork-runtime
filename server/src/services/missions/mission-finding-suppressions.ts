import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { createHash } from "node:crypto";
import {
  missionFindingSuppressions, missions,
  type MissionFindingSuppression, type MissionFindingSuppressionActorType,
} from "@paperwork/db";
import { badRequest, notFound } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";

export const SAFE_SUPPRESSIBLE_FINDING_CODES = new Set<string>([
  "stale_in_progress_after_failed_run",
  "repeated_no_action_waiting",
  "idle_thread_reminder",
  "stale_execution_unit",
  "workflow_run_terminal_closeout_wake_requested",
  "plan_gate_not_ready",
  "plan_decision_not_materialized",
  "owner_action_grace_default_dead_target",
  "owner_action_grace_default_waiting",
  "owner_action_grace_default_retry",
]);

const SAFE_CODES = Array.from(SAFE_SUPPRESSIBLE_FINDING_CODES);
const FINDING_CODE_RE = /^[a-z0-9_]{1,120}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FINDING_KEY_CHARS = 256;
const MAX_REASON_CHARS = 1000;
const MAX_TTL_HOURS = 720;
const LIST_LIMIT = 200;

const VOLATILE_FINDING_VALUE_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bprior\s+not_applied=\d+x?\b/gi, "prior not_applied=<count>"],
  [/\bnot_applied=\d+x?\b/gi, "not_applied=<count>"],
  [/\bage=\d+(?:ms|sec|s|min|m|hr|h|d)\b/gi, "age=<duration>"],
  [/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/g, "<timestamp>"],
];
const sha16 = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);
export function normalizeMissionSupervisionFinding(finding: string): string {
  return VOLATILE_FINDING_VALUE_PATTERNS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), finding);
}
// Display-only oversight comment markers. The dedup marker ignores volatile counters and the hour so an unchanged
// finding set is commented once; the display marker keeps the legacy hourly shape for readers of existing bodies.
export function buildMissionSupervisionDedupMarker(missionId: string, visibleFindings: string[]): string {
  return `mission-owner-supervision-dedup:${missionId}:${sha16([...new Set(visibleFindings.map(normalizeMissionSupervisionFinding))].sort().join("\n"))}`;
}
export function buildMissionSupervisionMarkers(missionId: string, now: Date, visibleFindings: string[]) {
  return {
    dedupMarker: buildMissionSupervisionDedupMarker(missionId, visibleFindings),
    displayMarker: `mission-owner-supervision:${missionId}:${now.toISOString().slice(0, 13)}:${sha16(visibleFindings.slice().sort().join("\n"))}`,
  };
}

export interface MissionFindingSuppressionActor {
  actorType: MissionFindingSuppressionActorType;
  actorId: string;
  agentId?: string | null;
  runId?: string | null;
}

export interface CreateMissionFindingSuppressionInput {
  companyId: string;
  missionId: string;
  findingCode: unknown;
  findingKey?: unknown;
  ttlHours: unknown;
  reason?: unknown;
  actor: MissionFindingSuppressionActor;
}

export interface FilterSuppressedMissionFindingsResult {
  visibleFindings: string[];
  suppressedCount: number;
}

export function extractFindingCode(finding: string): { code: string; detail: string } | null {
  const idx = finding.indexOf(":");
  if (idx <= 0) return null;
  const code = finding.slice(0, idx).trim();
  if (!FINDING_CODE_RE.test(code)) return null;
  return { code, detail: finding.slice(idx + 1).trim() };
}

function assertUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) throw badRequest(`Invalid ${field}: expected UUID`);
  return value;
}

function normalizeFindingCode(value: unknown): string {
  if (typeof value !== "string") throw badRequest("findingCode must be a string");
  const code = value.trim();
  if (!FINDING_CODE_RE.test(code)) throw badRequest("findingCode must match /^[a-z0-9_]{1,120}$/");
  if (!SAFE_SUPPRESSIBLE_FINDING_CODES.has(code)) {
    throw badRequest(`Finding code '${code}' is not suppressible; only safe operational-noise findings are allowlisted`);
  }
  return code;
}

function normalizeFindingKey(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw badRequest("findingKey must be a string");
  const key = value.trim();
  if (key.length > MAX_FINDING_KEY_CHARS) throw badRequest(`findingKey must be at most ${MAX_FINDING_KEY_CHARS} characters`);
  return key;
}

function normalizeTtlHours(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_TTL_HOURS) {
    throw badRequest(`ttlHours must be an integer between 1 and ${MAX_TTL_HOURS}`);
  }
  return value;
}

function normalizeReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw badRequest("reason must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_REASON_CHARS) throw badRequest(`reason must be at most ${MAX_REASON_CHARS} characters`);
  return trimmed;
}

async function assertMissionInCompany(db: Db, companyId: string, missionId: string): Promise<void> {
  const [mission] = await db.select({ id: missions.id }).from(missions)
    .where(and(eq(missions.id, missionId), eq(missions.companyId, companyId))).limit(1);
  if (!mission) throw notFound("Mission not found");
}

async function recordActivity(
  db: Db, companyId: string, actor: MissionFindingSuppressionActor, action: string, entityId: string,
  details: Record<string, unknown>,
) {
  await logActivity(db, {
    companyId, actorType: actor.actorType, actorId: actor.actorId,
    agentId: actor.agentId ?? null, runId: actor.runId ?? null,
    action, entityType: "mission_finding_suppression", entityId, details,
  });
}

export async function createOrExtendMissionFindingSuppression(
  db: Db,
  input: CreateMissionFindingSuppressionInput,
): Promise<MissionFindingSuppression> {
  const companyId = assertUuid(input.companyId, "companyId");
  const missionId = assertUuid(input.missionId, "missionId");
  const findingCode = normalizeFindingCode(input.findingCode);
  const findingKey = normalizeFindingKey(input.findingKey);
  const ttlHours = normalizeTtlHours(input.ttlHours);
  const reason = normalizeReason(input.reason);
  const { actor } = input;
  await assertMissionInCompany(db, companyId, missionId);

  const [row] = await db.insert(missionFindingSuppressions).values({
    companyId, missionId, findingCode, findingKey,
    suppressedUntil: sql<Date>`now() + make_interval(hours => ${ttlHours})`,
    reason, createdByActorType: actor.actorType, createdByActorId: actor.actorId,
  }).onConflictDoUpdate({
    target: [
      missionFindingSuppressions.companyId, missionFindingSuppressions.missionId,
      missionFindingSuppressions.findingCode, missionFindingSuppressions.findingKey,
    ],
    set: {
      suppressedUntil: sql<Date>`CASE WHEN ${missionFindingSuppressions.revokedAt} IS NOT NULL THEN excluded.suppressed_until ELSE GREATEST(${missionFindingSuppressions.suppressedUntil}, excluded.suppressed_until) END`,
      revokedAt: null,
      reason: sql<string | null>`excluded.reason`,
      createdByActorType: sql<MissionFindingSuppressionActorType>`excluded.created_by_actor_type`,
      createdByActorId: sql<string | null>`excluded.created_by_actor_id`,
      updatedAt: sql<Date>`now()`,
    },
  }).returning();
  if (!row) throw new Error("Mission finding suppression upsert returned no row");

  await recordActivity(db, companyId, actor, "mission.finding_suppression.upserted", row.id, {
    missionId, findingCode: row.findingCode, findingKey: row.findingKey,
    ttlHours, suppressedUntil: row.suppressedUntil.toISOString(), reason: row.reason,
  });
  return row;
}

export async function listMissionFindingSuppressions(
  db: Db, companyIdInput: string, missionIdInput: string, opts?: { includeInactive?: boolean },
): Promise<MissionFindingSuppression[]> {
  const companyId = assertUuid(companyIdInput, "companyId");
  const missionId = assertUuid(missionIdInput, "missionId");
  await assertMissionInCompany(db, companyId, missionId);

  const conditions = [
    eq(missionFindingSuppressions.companyId, companyId),
    eq(missionFindingSuppressions.missionId, missionId),
    inArray(missionFindingSuppressions.findingCode, SAFE_CODES),
  ];
  if (!opts?.includeInactive) {
    conditions.push(isNull(missionFindingSuppressions.revokedAt), gt(missionFindingSuppressions.suppressedUntil, sql`now()`));
  }
  return db.select().from(missionFindingSuppressions).where(and(...conditions))
    .orderBy(desc(missionFindingSuppressions.updatedAt), desc(missionFindingSuppressions.createdAt))
    .limit(LIST_LIMIT);
}

export async function revokeMissionFindingSuppression(
  db: Db, companyIdInput: string, missionIdInput: string, suppressionIdInput: string,
  actor: MissionFindingSuppressionActor,
): Promise<MissionFindingSuppression> {
  const companyId = assertUuid(companyIdInput, "companyId");
  const missionId = assertUuid(missionIdInput, "missionId");
  const suppressionId = assertUuid(suppressionIdInput, "suppressionId");

  const scope = and(
    eq(missionFindingSuppressions.id, suppressionId),
    eq(missionFindingSuppressions.companyId, companyId),
    eq(missionFindingSuppressions.missionId, missionId),
  );
  const [revoked] = await db.update(missionFindingSuppressions)
    .set({ revokedAt: sql<Date>`now()`, updatedAt: sql<Date>`now()` })
    .where(and(scope, isNull(missionFindingSuppressions.revokedAt)))
    .returning();
  if (revoked) {
    await recordActivity(db, companyId, actor, "mission.finding_suppression.revoked", revoked.id, {
      missionId, findingCode: revoked.findingCode, findingKey: revoked.findingKey,
    });
    return revoked;
  }

  const [existing] = await db.select().from(missionFindingSuppressions).where(scope).limit(1);
  if (!existing) throw notFound("Mission finding suppression not found");
  return existing;
}

export async function filterSuppressedMissionFindings(
  db: Db, companyId: string, missionId: string, findings: readonly string[],
): Promise<FilterSuppressedMissionFindingsResult> {
  if (findings.length === 0) return { visibleFindings: [], suppressedCount: 0 };

  let activeRows: Array<{ findingCode: string; findingKey: string }>;
  try {
    activeRows = await db.select({
      findingCode: missionFindingSuppressions.findingCode,
      findingKey: missionFindingSuppressions.findingKey,
    }).from(missionFindingSuppressions).where(and(
      eq(missionFindingSuppressions.companyId, companyId),
      eq(missionFindingSuppressions.missionId, missionId),
      isNull(missionFindingSuppressions.revokedAt),
      gt(missionFindingSuppressions.suppressedUntil, sql`now()`),
      inArray(missionFindingSuppressions.findingCode, SAFE_CODES),
    ));
  } catch (err) {
    logger.warn({ err, companyId, missionId }, "mission finding suppression lookup failed; failing open");
    return { visibleFindings: [...findings], suppressedCount: 0 };
  }
  if (activeRows.length === 0) return { visibleFindings: [...findings], suppressedCount: 0 };

  const visibleFindings: string[] = [];
  let suppressedCount = 0;
  for (const finding of findings) {
    const parsed = extractFindingCode(finding);
    const suppressed = parsed !== null
      && SAFE_SUPPRESSIBLE_FINDING_CODES.has(parsed.code)
      && activeRows.some((r) => SAFE_SUPPRESSIBLE_FINDING_CODES.has(r.findingCode)
        && r.findingCode === parsed.code
        && (r.findingKey === "" || parsed.detail === r.findingKey));
    if (suppressed) suppressedCount += 1;
    else visibleFindings.push(finding);
  }
  return { visibleFindings, suppressedCount };
}
