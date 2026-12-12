import { describe, expect, it, vi } from "vitest";
import { heartbeatRuns, issues } from "@paperwork/db";

vi.mock("../middleware/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  buildRunFailureNotification,
  composeRunFailureNotification,
  shouldSuppressRunFailure,
} from "../channel/telegram/run-failure-notification.js";

const base = { status: "failed", runId: "738a692f-2222-4222-8222-222222222222" };

describe("stale_queued run failure suppression", () => {
  it.each(["stale_queued", "STALE_QUEUED", "Stale_Queued", " stale_queued "])(
    "suppresses stale_queued error code: %s",
    (errorCode) => {
      const input = { ...base, errorCode };
      expect(shouldSuppressRunFailure(input)).toBe(true);
      expect(composeRunFailureNotification(input)).toBeNull();
    },
  );

  it.each([
    "run went stale_queued while waiting for a free queue slot",
    "queue saturation: run stale_queued after 300s",
    "RUN STALE_QUEUED after queue saturation",
    "run stale_queued_timeout: no free worker slot",
  ])("suppresses error text containing stale_queued: %s", (error) => {
    const input = { ...base, error };
    expect(shouldSuppressRunFailure(input)).toBe(true);
    expect(composeRunFailureNotification(input)).toBeNull();
  });

  it.each(["error", "errorMessage", "errorCode", "stderrExcerpt"] as const)(
    "suppresses stale_queued found in %s",
    (field) => {
      const input = { ...base, [field]: "run stale_queued: queue saturated" };
      expect(shouldSuppressRunFailure(input)).toBe(true);
    },
  );

  it.each([
    "401 Unauthorized: invalid API key",
    "Process crashed with SIGSEGV",
    "Missing tool: renderer",
    "contract violation: expected JSON object",
    "retry exhausted: stale queued run without marker",
    "exit 1529",
  ])("keeps genuine runtime failure alerts: %s", (error) => {
    const input = { ...base, error };
    expect(shouldSuppressRunFailure(input)).toBe(false);
    expect(composeRunFailureNotification(input)).toContain("런 실패");
  });

  it("suppresses heartbeat_workflow_identity_mismatch guard cancellations", () => {
    const input = { status: "cancelled", runId: base.runId, errorCode: "heartbeat_workflow_identity_mismatch" };
    expect(shouldSuppressRunFailure(input)).toBe(true);
    expect(composeRunFailureNotification(input)).toBeNull();
  });

  it("keeps genuine failure alerts when only an unrelated code is present", () => {
    const input = { ...base, errorCode: "adapter_failed" };
    expect(shouldSuppressRunFailure(input)).toBe(false);
    expect(composeRunFailureNotification(input)).toContain("런 실패");
  });
});

const unprovenCode = "heartbeat_workflow_attempt_unproven";
const cancelledUnproven = {
  status: "cancelled",
  runId: base.runId,
  startedAt: null,
  issueStatus: "done",
  error: unprovenCode,
};

function selectForRow(row: Record<string, unknown>) {
  const query = {
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([row]),
  };
  return vi.fn(() => query);
}

describe("heartbeat_workflow_attempt_unproven suppression", () => {
  it.each(["done", "cancelled", "todo", "in_progress", "blocked"])(
    "suppresses a pre-start unproven cancellation on a %s issue", (issueStatus) => {
      const input = { ...cancelledUnproven, issueStatus };
      expect(shouldSuppressRunFailure(input)).toBe(true);
      expect(composeRunFailureNotification(input)).toBeNull();
    });

  it("suppresses a payload-only pre-start unproven cancellation without issueStatus", () => {
    const { issueStatus: _omitted, ...input } = cancelledUnproven;
    expect(shouldSuppressRunFailure(input)).toBe(true);
    expect(composeRunFailureNotification(input)).toBeNull();
  });

  it.each(["error", "errorMessage", "errorCode"] as const)("matches the exact unproven code in %s", (field) => {
    const input = { ...cancelledUnproven, error: undefined, [field]: ` ${unprovenCode.toUpperCase()} ` };
    expect(shouldSuppressRunFailure(input)).toBe(true);
    expect(composeRunFailureNotification(input)).toBeNull();
  });

  it("keeps started mid-flight cancellation visible", () => {
    const input = { ...cancelledUnproven, startedAt: new Date("2026-12-09T00:00:00Z") };
    expect(shouldSuppressRunFailure(input)).toBe(false);
    expect(composeRunFailureNotification(input)).toContain("런 취소");
  });

  it("keeps control-plane cancellation visible on a done issue", () => {
    const input = { ...cancelledUnproven, error: "Cancelled by control plane" };
    expect(shouldSuppressRunFailure(input)).toBe(false);
    expect(composeRunFailureNotification(input)).toContain("런 취소");
  });

  it("keeps failed-run visibility even when other unproven-cancel inputs match", () => {
    const input = { ...cancelledUnproven, status: "failed" };
    expect(shouldSuppressRunFailure(input)).toBe(false);
    expect(composeRunFailureNotification(input)).toContain("런 실패");
  });

  it("keeps backwards-compatible cancellation alerts when startedAt is omitted", () => {
    const input = {
      status: "cancelled",
      runId: base.runId,
      issueStatus: "done",
      error: unprovenCode,
    };
    expect(shouldSuppressRunFailure(input)).toBe(false);
    expect(composeRunFailureNotification(input)).toContain("런 취소");
  });
});

describe("buildRunFailureNotification unproven cancellation enrichment", () => {
  const event = (status = "cancelled") => ({
    type: "heartbeat.run.status",
    payload: { status, runId: base.runId },
  });
  const row = {
    status: "cancelled",
    startedAt: null,
    issueStatus: "done",
    error: unprovenCode,
    agentName: "Operator",
    issueIdentifier: "RES-13921",
    issueTitle: "Already completed",
  };

  it("selects run start and issue status in the existing single query", async () => {
    const select = selectForRow(row);
    await buildRunFailureNotification({ select } as never, event());
    expect(select).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledWith(expect.objectContaining({
      startedAt: heartbeatRuns.startedAt,
      issueStatus: issues.status,
    }));
  });

  it.each(["done", "cancelled", "todo", "in_progress", "blocked"])("suppresses a durable pre-start unproven cancellation on a %s issue", async (issueStatus) => {
    const select = selectForRow({ ...row, issueStatus });
    await expect(buildRunFailureNotification({ select } as never, event())).resolves.toEqual({ message: null });
  });

  it.each([
    { name: "started run", rowOverride: { startedAt: new Date("2026-12-09T00:00:00Z") }, status: "cancelled", label: "런 취소" },
    { name: "control-plane cancellation", rowOverride: { error: "Cancelled by control plane" }, status: "cancelled", label: "런 취소" },
    { name: "failed run", rowOverride: {}, status: "failed", label: "런 실패" },
  ])("keeps the enriched alert for $name", async ({ rowOverride, status, label }) => {
    const select = selectForRow({ ...row, ...rowOverride });
    const result = await buildRunFailureNotification({ select } as never, event(status));
    expect(result?.message).toContain(label);
  });
});
