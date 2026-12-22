import type { Db } from "@paperwork/db";
import { companies, workflowDefinitions, workflowRuns } from "@paperwork/db";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { parseCron, type ParsedCron } from "../cron.js";
import { recordWorkflowScheduleFailure } from "./workflow-store.js";
import { logger } from "../../middleware/logger.js";

export interface ScheduledWorkflowCandidateSource {
  id: string;
  companyId: string;
  name: string;
  status: string;
  schedule: string | null;
  timezone: string | null;
  companyTimezone: string | null;
  lastScheduledRunAt: Date | null;
  maxDailyRuns?: number | null;
  maxConcurrentRuns?: number | null;
}

export interface ScheduledWorkflowCandidate {
  workflowId: string;
  companyId: string;
  workflowName: string;
  schedule: string;
  timezone: string;
  scheduledAt: Date;
  runDate: string;
}

export interface ComputeDueScheduledWorkflowCandidatesOptions {
  now?: Date;
  defaultTimezone?: string;
  lookbackMinutes?: number;
  /** Active scheduler only: persist a display-only `concurrency_blocked` schedule error. Shadow/read-only callers leave it off. */
  recordConcurrencyBlockFailure?: boolean;
}

interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

function readDateTimePart(
  parts: Intl.DateTimeFormatPart[],
  type: "year" | "month" | "day" | "hour" | "minute" | "second",
): number | null {
  const part = parts.find((candidate) => candidate.type === type);
  if (!part) return null;
  const parsed = Number(part.value);
  return Number.isFinite(parsed) ? parsed : null;
}

function getZonedDateTimeParts(date: Date, timezone: string): ZonedDateTimeParts | null {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const parts = formatter.formatToParts(date);
    const year = readDateTimePart(parts, "year");
    const month = readDateTimePart(parts, "month");
    const day = readDateTimePart(parts, "day");
    const hour = readDateTimePart(parts, "hour");
    const minute = readDateTimePart(parts, "minute");
    const second = readDateTimePart(parts, "second");

    if (
      year === null ||
      month === null ||
      day === null ||
      hour === null ||
      minute === null ||
      second === null
    ) {
      return null;
    }

    return {
      year,
      month,
      day,
      hour,
      minute,
      second,
      weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    };
  } catch {
    return null;
  }
}

function formatDateKeyInTimezone(date: Date, timezone: string): string | null {
  const parts = getZonedDateTimeParts(date, timezone);
  if (!parts) return null;
  return [
    String(parts.year).padStart(4, "0"),
    String(parts.month).padStart(2, "0"),
    String(parts.day).padStart(2, "0"),
  ].join("-");
}

function cronMatchesInTimezone(cron: ParsedCron, at: Date, timezone: string): boolean {
  const parts = getZonedDateTimeParts(at, timezone);
  if (!parts) return false;

  return (
    cron.minutes.includes(parts.minute) &&
    cron.hours.includes(parts.hour) &&
    cron.daysOfMonth.includes(parts.day) &&
    cron.months.includes(parts.month) &&
    cron.daysOfWeek.includes(parts.weekday)
  );
}

export function findRecentScheduledSlot(
  cronExpression: string,
  now: Date,
  timezone = "UTC",
  lookbackMinutes = 15,
): Date | null {
  let cron: ParsedCron;
  try {
    cron = parseCron(cronExpression);
  } catch {
    return null;
  }

  const normalized = new Date(now);
  normalized.setUTCSeconds(0, 0);

  for (let delta = 0; delta <= lookbackMinutes; delta += 1) {
    const candidate = new Date(normalized.getTime() - delta * 60_000);
    if (cronMatchesInTimezone(cron, candidate, timezone)) {
      return candidate;
    }
  }

  return null;
}

export function computeDueScheduledWorkflowCandidates(
  sources: ScheduledWorkflowCandidateSource[],
  options: ComputeDueScheduledWorkflowCandidatesOptions = {},
): ScheduledWorkflowCandidate[] {
  const now = options.now ?? new Date();
  const defaultTimezone = options.defaultTimezone ?? "UTC";
  const lookbackMinutes = options.lookbackMinutes ?? 15;
  const candidates: ScheduledWorkflowCandidate[] = [];

  for (const source of sources) {
    if (source.status !== "active") continue;

    const schedule = source.schedule?.trim();
    if (!schedule) continue;

    const timezone = source.timezone?.trim() || source.companyTimezone?.trim() || defaultTimezone;
    const scheduledAt = findRecentScheduledSlot(schedule, now, timezone, lookbackMinutes);
    if (!scheduledAt) continue;

    const lastScheduledRunAtMs = source.lastScheduledRunAt?.getTime();
    if (lastScheduledRunAtMs !== undefined && Number.isFinite(lastScheduledRunAtMs)) {
      if (lastScheduledRunAtMs >= scheduledAt.getTime()) continue;
    }

    candidates.push({
      workflowId: source.id,
      companyId: source.companyId,
      workflowName: source.name,
      schedule,
      timezone,
      scheduledAt,
      runDate: formatDateKeyInTimezone(scheduledAt, timezone) ?? scheduledAt.toISOString().slice(0, 10),
    });
  }

  return candidates;
}

async function countScheduledRunsForDay(
  db: Db,
  input: { workflowId: string; companyId: string; runDate: string },
): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(workflowRuns)
    .where(and(
      eq(workflowRuns.workflowId, input.workflowId),
      eq(workflowRuns.companyId, input.companyId),
      eq(workflowRuns.triggerSource, "schedule"),
      eq(workflowRuns.runDate, input.runDate),
    ));

  return Number(rows[0]?.count ?? 0);
}

async function hasBlockingSameDayRun(
  db: Db,
  input: { workflowId: string; companyId: string; runDate: string },
): Promise<boolean> {
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(workflowRuns)
    .where(and(
      eq(workflowRuns.workflowId, input.workflowId),
      eq(workflowRuns.companyId, input.companyId),
      eq(workflowRuns.runDate, input.runDate),
      inArray(workflowRuns.status, ["running", "completed"]),
    ));

  return Number(rows[0]?.count ?? 0) > 0;
}

// Returns the running count plus the oldest running run id, so a concurrency block can name its blocker.
async function countRunningWorkflowRuns(
  db: Db,
  input: { workflowId: string; companyId: string },
): Promise<{ runningCount: number; blockingRunId: string | null }> {
  const rows = await db
    .select({ id: workflowRuns.id, count: sql<number>`count(*) over ()` })
    .from(workflowRuns)
    .where(and(
      eq(workflowRuns.workflowId, input.workflowId),
      eq(workflowRuns.companyId, input.companyId),
      eq(workflowRuns.status, "running"),
    ))
    .orderBy(asc(workflowRuns.createdAt), asc(workflowRuns.id))
    .limit(1);

  return { runningCount: Number(rows[0]?.count ?? 0), blockingRunId: rows[0]?.id ?? null };
}

async function passesScheduledRunGuards(
  db: Db,
  source: ScheduledWorkflowCandidateSource,
  candidate: ScheduledWorkflowCandidate,
): Promise<boolean | { concurrencyBlockedByRunId: string | null }> {
  const maxConcurrentRuns = source.maxConcurrentRuns ?? null;
  if (typeof maxConcurrentRuns === "number" && maxConcurrentRuns > 0) {
    const { runningCount, blockingRunId } = await countRunningWorkflowRuns(db, {
      workflowId: candidate.workflowId,
      companyId: candidate.companyId,
    });
    if (runningCount >= maxConcurrentRuns) return { concurrencyBlockedByRunId: blockingRunId };
  }

  const maxDailyRuns = source.maxDailyRuns ?? null;
  if (maxDailyRuns === 0) return true;

  if (typeof maxDailyRuns === "number" && maxDailyRuns > 0) {
    const scheduledRunsToday = await countScheduledRunsForDay(db, {
      workflowId: candidate.workflowId,
      companyId: candidate.companyId,
      runDate: candidate.runDate,
    });
    return scheduledRunsToday < maxDailyRuns;
  }

  return !(await hasBlockingSameDayRun(db, {
    workflowId: candidate.workflowId,
    companyId: candidate.companyId,
    runDate: candidate.runDate,
  }));
}

export async function listDueScheduledWorkflowCandidates(
  db: Db,
  options: ComputeDueScheduledWorkflowCandidatesOptions = {},
): Promise<ScheduledWorkflowCandidate[]> {
  const rows = await db
    .select({
      workflow: workflowDefinitions,
      companyTimezone: companies.timezone,
    })
    .from(workflowDefinitions)
    .innerJoin(companies, eq(workflowDefinitions.companyId, companies.id))
    .where(and(
      eq(workflowDefinitions.status, "active"),
      isNotNull(workflowDefinitions.schedule),
    ));

  const sources = rows.map((row) => ({
    id: row.workflow.id,
    companyId: row.workflow.companyId,
    name: row.workflow.name,
    status: row.workflow.status,
    schedule: row.workflow.schedule,
    timezone: row.workflow.timezone,
    companyTimezone: row.companyTimezone,
    lastScheduledRunAt: row.workflow.lastScheduledRunAt,
    maxDailyRuns: row.workflow.maxDailyRuns,
    maxConcurrentRuns: row.workflow.maxConcurrentRuns,
  }));
  const sourceByWorkflowId = new Map(sources.map((source) => [source.id, source]));
  const candidates = computeDueScheduledWorkflowCandidates(sources, options);
  const allowedCandidates: ScheduledWorkflowCandidate[] = [];

  for (const candidate of candidates) {
    const source = sourceByWorkflowId.get(candidate.workflowId);
    if (!source) continue;
    const guard = await passesScheduledRunGuards(db, source, candidate);
    if (guard === true) {
      allowedCandidates.push(candidate);
    } else if (guard && options.recordConcurrencyBlockFailure) {
      // Display-only error; lastScheduledRunAt stays untouched so the slot is still claimable within the lookback.
      const error = `concurrency_blocked: maxConcurrentRuns=${source.maxConcurrentRuns} reached (running workflow run ${guard.concurrencyBlockedByRunId ?? "unknown"})`;
      await recordWorkflowScheduleFailure(db, { workflowDefinitionId: source.id, error, failedAt: options.now })
        .catch((err) => logger.warn({ err, workflowId: source.id }, "Failed to record concurrency_blocked schedule error"));
    }
  }

  return allowedCandidates;
}
