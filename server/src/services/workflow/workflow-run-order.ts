import { desc, sql } from "drizzle-orm";
import { workflowRuns } from "@paperclipai/db";

/**
 * Mission latest-run ordering shared with owner human-card admission:
 * database creation time descending, then UUID descending as the explicit tie-break.
 * Times are carried as epoch-microsecond strings so JS Date millisecond rounding cannot
 * reorder distinct durable rows. UUIDs compare lexicographically in canonical form.
 */
export function latestWorkflowRunOrder() {
  return [desc(workflowRuns.createdAt), desc(workflowRuns.id)] as const;
}

export type DurableOrderTuple = {
  createdAtUs: string | null;
  id: string | null;
};

/** 1 = left newer, -1 = right newer, 0 = same durable tuple, null = not comparable. */
export function compareDurableOrderTuple(
  left: DurableOrderTuple,
  right: DurableOrderTuple,
): -1 | 0 | 1 | null {
  if (!left.createdAtUs || !right.createdAtUs || !left.id || !right.id) return null;
  const leftUs = BigInt(left.createdAtUs);
  const rightUs = BigInt(right.createdAtUs);
  if (leftUs !== rightUs) return leftUs > rightUs ? 1 : -1;
  if (left.id === right.id) return 0;
  return left.id > right.id ? 1 : -1;
}

/** Lossless epoch-microsecond projection for a timestamp column. */
export function durableTimestampUsSql(column: unknown) {
  return sql<string>`(extract(epoch from ${column}) * 1000000)::bigint::text`;
}
