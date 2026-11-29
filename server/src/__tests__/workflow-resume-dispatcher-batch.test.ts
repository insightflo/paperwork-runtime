import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  claimPendingResumeRequests: vi.fn(),
  claimStaleResumeExecutions: vi.fn(),
  acceptInsideLock: vi.fn(),
  withResumeSerialization: vi.fn(),
}));

vi.mock("../services/workflow/resume/execution-queue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/workflow/resume/execution-queue.js")>();
  return {
    ...actual,
    claimPendingResumeRequests: h.claimPendingResumeRequests,
    claimStaleResumeExecutions: h.claimStaleResumeExecutions,
  };
});
vi.mock("../services/workflow/resume/delivery-acceptance.js", () => ({
  acceptInsideLock: h.acceptInsideLock,
}));
vi.mock("../services/workflow/resume/serialization.js", () => ({
  withResumeSerialization: h.withResumeSerialization,
}));

import { dispatchAcceptedResumeWork } from "../services/workflow/resume/dispatcher.js";

function requestRow(id: string) {
  return {
    id,
    companyId: "company-1",
    missionId: "mission-1",
    workflowRunId: `run-${id}`,
  };
}

describe("dispatchAcceptedResumeWork batch bound", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.claimPendingResumeRequests.mockResolvedValue([]);
    h.claimStaleResumeExecutions.mockResolvedValue([]);
    h.acceptInsideLock.mockResolvedValue({ kind: "skipped" });
    h.withResumeSerialization.mockImplementation(async (_db, _scope, callback) => callback({}));
  });

  it("does not claim stale executions once pending requests fill the per-tick budget", async () => {
    h.claimPendingResumeRequests.mockResolvedValue([
      requestRow("p1"), requestRow("p2"), requestRow("p3"), requestRow("p4"), requestRow("p5"),
    ]);

    const result = await dispatchAcceptedResumeWork({} as never, { maxItems: 5 });

    expect(h.claimPendingResumeRequests).toHaveBeenCalledWith({} as never, expect.objectContaining({ limit: 5 }));
    expect(h.claimStaleResumeExecutions).not.toHaveBeenCalled();
    expect(result.claimedCount).toBe(5);
  });

  it("uses only the remaining budget for stale execution claims", async () => {
    h.claimPendingResumeRequests.mockResolvedValue([requestRow("p1"), requestRow("p2")]);

    await dispatchAcceptedResumeWork({} as never, { maxItems: 5 });

    expect(h.claimStaleResumeExecutions).toHaveBeenCalledWith({} as never, expect.objectContaining({ limit: 3 }));
  });
});
