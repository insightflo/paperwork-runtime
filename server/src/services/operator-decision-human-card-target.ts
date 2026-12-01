const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;

/** Logical target identity; workflowRunId is evidence/order, not target identity when an issue or step exists. */
export function missionHumanCardTargetKey(sourceContext: unknown): string {
  const ctx = isRecord(sourceContext) ? sourceContext : {};
  const stamped = text(ctx.humanCardTargetKey);
  if (stamped) return stamped;
  const snap = isRecord(ctx.targetSnapshot) ? ctx.targetSnapshot : {};
  const step = text(snap.stepRunId);
  if (step) return `step:${step}`;
  const decisionPoint = text(ctx.decisionPoint);
  const issue = text(snap.issueId);
  if (issue) return decisionPoint ? `issue:${issue}:choice:${decisionPoint}` : `issue:${issue}`;
  const run = text(snap.workflowRunId) ?? text(ctx.workflowRunId);
  if (run) return decisionPoint ? `run:${run}:choice:${decisionPoint}` : `run:${run}`;
  if (decisionPoint) return `choice:${decisionPoint}`;
  return "mission";
}
