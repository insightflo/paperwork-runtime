import { describe, expect, it, vi } from "vitest";
import { budgetService } from "../services/budgets.ts";
import { financeService } from "../services/finance.ts";

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

function createSelectOnlyDb(selectResults: unknown[][]) {
  const pendingSelects = [...selectResults];
  const consumeRows = () => pendingSelects.shift() ?? [];
  const selectWhere = vi.fn(() => {
    let consumed = false;
    const consumeOnce = () => {
      if (consumed) return [];
      consumed = true;
      return consumeRows();
    };
    return {
      then: (
        onFulfilled: (value: unknown[]) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(consumeOnce()).then(onFulfilled, onRejected),
      orderBy: vi.fn(async () => consumeOnce()),
    };
  });
  const selectFrom = vi.fn(() => ({ where: selectWhere }));
  const select = vi.fn(() => ({ from: selectFrom }));
  return {
    db: { select },
    select,
  };
}

function createFinanceValidationDb(insertedRow: Record<string, unknown>) {
  const validationResolvers: Array<(rows: unknown[]) => void> = [];
  const selectWhere = vi.fn(() => new Promise<unknown[]>((resolve) => {
    validationResolvers.push(resolve);
  }));
  const selectFrom = vi.fn(() => ({ where: selectWhere }));
  const select = vi.fn(() => ({ from: selectFrom }));
  const insertReturning = vi.fn(async () => [insertedRow]);
  const insertValues = vi.fn(() => ({ returning: insertReturning }));
  const insert = vi.fn(() => ({ values: insertValues }));
  return {
    db: { select, insert },
    select,
    insertValues,
    validationResolvers,
  };
}

describe("cost/budget/finance read-path latency optimizations", () => {
  it("hydrates budget incident scopes in batched type queries without changing the response shape", async () => {
    const companyId = "company-1";
    const now = new Date("2026-01-15T00:00:00.000Z");
    const incidentRows = [
      {
        id: "incident-agent-1",
        companyId,
        policyId: "policy-1",
        scopeType: "agent",
        scopeId: "agent-1",
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: now,
        windowEnd: now,
        thresholdType: "hard",
        amountLimit: 100,
        amountObserved: 150,
        status: "open",
        approvalId: "approval-1",
        resolvedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "incident-agent-2",
        companyId,
        policyId: "policy-2",
        scopeType: "agent",
        scopeId: "agent-2",
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: now,
        windowEnd: now,
        thresholdType: "soft",
        amountLimit: 200,
        amountObserved: 175,
        status: "open",
        approvalId: null,
        resolvedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "incident-project-1",
        companyId,
        policyId: "policy-3",
        scopeType: "project",
        scopeId: "project-1",
        metric: "billed_cents",
        windowKind: "lifetime",
        windowStart: now,
        windowEnd: now,
        thresholdType: "hard",
        amountLimit: 300,
        amountObserved: 300,
        status: "open",
        approvalId: null,
        resolvedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const dbStub = createSelectOnlyDb([
      [],
      incidentRows,
      [{ id: "approval-1", status: "pending" }],
      [
        { id: "agent-2", companyId, name: "Agent Two", status: "running", pauseReason: null },
        { id: "agent-1", companyId, name: "Agent One", status: "paused", pauseReason: "budget" },
      ],
      [{ id: "project-1", companyId, name: "Project One", pauseReason: "budget", pausedAt: now }],
    ]);

    const overview = await budgetService(dbStub.db as any).overview(companyId);

    expect(dbStub.select).toHaveBeenCalledTimes(5);
    expect(overview.policies).toEqual([]);
    expect(overview.pausedAgentCount).toBe(0);
    expect(overview.pausedProjectCount).toBe(0);
    expect(overview.pendingApprovalCount).toBe(1);
    expect(overview.activeIncidents).toHaveLength(3);
    expect(overview.activeIncidents[0]).toEqual({
      id: "incident-agent-1",
      companyId,
      policyId: "policy-1",
      scopeType: "agent",
      scopeId: "agent-1",
      scopeName: "Agent One",
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      windowStart: now,
      windowEnd: now,
      thresholdType: "hard",
      amountLimit: 100,
      amountObserved: 150,
      status: "open",
      approvalId: "approval-1",
      approvalStatus: "pending",
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(overview.activeIncidents.map((incident) => [incident.scopeName, incident.amountLimit, incident.amountObserved])).toEqual([
      ["Agent One", 100, 150],
      ["Agent Two", 200, 175],
      ["Project One", 300, 300],
    ]);
  });

  it("starts all finance ownership validations before awaiting them and preserves insert defaults", async () => {
    const companyId = "company-1";
    const insertedRow = {
      id: "finance-event-1",
      companyId,
      amountCents: 1250,
      currency: "USD",
      direction: "debit",
      estimated: false,
    };
    const dbStub = createFinanceValidationDb(insertedRow);
    const input = {
      agentId: "agent-1",
      issueId: "issue-1",
      projectId: "project-1",
      goalId: "goal-1",
      heartbeatRunId: "run-1",
      costEventId: "cost-event-1",
      amountCents: 1250,
    };

    const createPromise = financeService(dbStub.db as any).createEvent(companyId, input as any);

    expect(dbStub.select).toHaveBeenCalledTimes(6);
    expect(dbStub.validationResolvers).toHaveLength(6);
    for (const call of dbStub.select.mock.calls) {
      expect(call[0]).toHaveProperty("companyId");
    }
    for (const resolve of dbStub.validationResolvers) {
      resolve([{ companyId }]);
    }

    await expect(createPromise).resolves.toEqual(insertedRow);
    expect(dbStub.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      ...input,
      companyId,
      currency: "USD",
      direction: "debit",
      estimated: false,
    }));
  });

  it("preserves the first validation failure order when finance checks run concurrently", async () => {
    const companyId = "company-1";
    const dbStub = createFinanceValidationDb({ id: "unused" });
    const createPromise = financeService(dbStub.db as any).createEvent(companyId, {
      agentId: "agent-1",
      issueId: "issue-1",
      amountCents: 1250,
    } as any);

    expect(dbStub.validationResolvers).toHaveLength(2);
    dbStub.validationResolvers[0]?.([]);
    dbStub.validationResolvers[1]?.([{ companyId: "other-company" }]);

    await expect(createPromise).rejects.toThrow("Agent not found");
  });
});
