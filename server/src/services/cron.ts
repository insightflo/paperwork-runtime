/**
 * Thin Rust SSOT adapter for standard 5-field cron expressions.
 * Implementation lives exclusively in crates/schedule-core; the original TS
 * implementation is archived at tag archive/ts-engines-pre-rust-removal-20261129.
 *
 *   ┌────────────── minute (0–59)
 *   │ ┌──────────── hour   (0–23)
 *   │ │ ┌────────── day of month (1–31)
 *   │ │ │ ┌──────── month  (1–12)
 *   │ │ │ │ ┌────── day of week (0–6, Sun=0)
 *   │ │ │ │ │
 *   * * * * *
 *
 * @module
 */

import {
  nextRunViaRust,
  parseCronViaRust,
  validateCronViaRust,
} from "./schedule-core-client.js";

/**
 * A parsed cron schedule. Each field is a sorted array of valid integer values
 * for that field.
 */
export interface ParsedCron {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
}

/**
 * Re-encode a contract-valid ParsedCron as the equivalent list expression.
 * ParsedCron is already a set of valid integer values, so the round trip
 * preserves the exact minute/hour/day/month/weekday sets evaluated by Rust.
 */
function expressionFromParsedCron(cron: ParsedCron): string {
  return [
    cron.minutes,
    cron.hours,
    cron.daysOfMonth,
    cron.months,
    cron.daysOfWeek,
  ].map((values) => values.join(",")).join(" ");
}

/**
 * Parse a cron expression string into a structured {@link ParsedCron}.
 *
 * @param expression — A standard 5-field cron expression.
 * @returns Parsed cron with sorted valid values for each field.
 * @throws {Error} on invalid syntax or Rust SSOT execution failure.
 */
export function parseCron(expression: string): ParsedCron {
  return parseCronViaRust(expression);
}

/**
 * Validate a cron expression string. Returns `null` if valid, or an error
 * message string if invalid.
 *
 * @param expression — A cron expression string to validate.
 * @returns `null` on success, error message on failure.
 */
export function validateCron(expression: string): string | null {
  try {
    return validateCronViaRust(expression).error;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function throwIfInvalidCron(expression: string): void {
  const { error } = validateCronViaRust(expression);
  if (error !== null) throw new Error(error);
}

/**
 * Calculate the next run time after `after` for the given parsed cron schedule.
 *
 * @param cron  — Parsed cron schedule.
 * @param after — The reference date. The returned date will be strictly after this.
 * @returns The next matching `Date`, or `null` if no match found within the search window.
 */
export function nextCronTick(cron: ParsedCron, after: Date): Date | null {
  const expression = expressionFromParsedCron(cron);
  const afterMs = after.getTime();
  if (!Number.isFinite(afterMs)) {
    throwIfInvalidCron(expression);
    return null;
  }
  const { nextMs } = nextRunViaRust(expression, afterMs);
  return nextMs === null ? null : new Date(nextMs);
}

/**
 * Convenience: parse a cron expression and compute the next run time.
 *
 * @param expression — 5-field cron expression string.
 * @param after — Reference date (defaults to `new Date()`).
 * @returns The next matching Date, or `null` if no match within 4 years.
 * @throws {Error} if the cron expression is invalid or Rust SSOT execution fails.
 */
export function nextCronTickFromExpression(
  expression: string,
  after: Date = new Date(),
): Date | null {
  const afterMs = after.getTime();
  if (!Number.isFinite(afterMs)) {
    throwIfInvalidCron(expression);
    return null;
  }
  const { nextMs } = nextRunViaRust(expression, afterMs);
  return nextMs === null ? null : new Date(nextMs);
}
