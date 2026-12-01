import { describe, expect, it } from "vitest";
import { sourceRetryEligibility } from "../services/missions/owner-retry-eligibility.js";

const base = {
  hasActiveHeartbeat: false,
  hasFailedRun: false,
  hasCorrectionEvidence: false,
  priorRetryEvidence: false,
  hasFailedWorkflowRun: false,
  isProducerRework: false,
};

describe("sourceRetryEligibility", () => {
  it("never makes producer rework reachable for in_progress or cancelled sources", () => {
    for (const status of ["in_progress", "in_review", "cancelled"]) {
      expect(sourceRetryEligibility({ ...base, status, isProducerRework: true }).eligible).toBe(false);
    }
  });

  it("treats a done producer source as status-reachable and leaves reopen evidence to producer authorization", () => {
    expect(sourceRetryEligibility({ ...base, status: "done", isProducerRework: true }).eligible).toBe(true);
    expect(sourceRetryEligibility({ ...base, status: "done" }).eligible).toBe(false);
  });

  it("keeps blocked sources and evidenced stale queues retryable", () => {
    expect(sourceRetryEligibility({ ...base, status: "blocked" }).eligible).toBe(true);
    expect(sourceRetryEligibility({ ...base, status: "todo", hasFailedRun: true }).eligible).toBe(true);
    expect(sourceRetryEligibility({ ...base, status: "todo", hasFailedRun: true, hasActiveHeartbeat: true }).eligible).toBe(false);
  });

  it("treats failed workflow-run evidence as stale-queue evidence without opening active or terminal sources", () => {
    expect(sourceRetryEligibility({ ...base, status: "todo", hasFailedWorkflowRun: true }).eligible).toBe(true);
    expect(sourceRetryEligibility({ ...base, status: "backlog", hasFailedWorkflowRun: true }).eligible).toBe(true);
    expect(sourceRetryEligibility({ ...base, status: "todo", hasFailedWorkflowRun: true, hasActiveHeartbeat: true }).eligible).toBe(false);
    expect(sourceRetryEligibility({ ...base, status: "cancelled", hasFailedWorkflowRun: true }).eligible).toBe(false);
    expect(sourceRetryEligibility({ ...base, status: "in_progress", hasFailedWorkflowRun: true }).eligible).toBe(false);
  });
});
