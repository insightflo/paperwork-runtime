import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { accessService } from "../services/access.js";
import { issueApprovalService } from "../services/issue-approvals.js";

type QueryChain = Record<string, unknown>;

function createThenableQuery<T>(promise: Promise<T>, extra: Record<string, unknown> = {}): QueryChain {
  const chain: QueryChain = { ...extra };
  Object.assign(chain, {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
  });
  return chain;
}

function createResolvedQuery(rows: unknown[] = []) {
  return createThenableQuery(Promise.resolve(rows));
}

function createDeferredQuery() {
  let resolvePromise!: (rows: unknown[]) => void;
  const promise = new Promise<unknown[]>((resolve) => {
    resolvePromise = resolve;
  });
  return { chain: createThenableQuery(promise), resolve: resolvePromise };
}

function createTxHarness() {
  const insertValues: unknown[] = [];
  const insert = vi.fn(() => ({
    values: (values: unknown) => {
      insertValues.push(values);
      return createThenableQuery(Promise.resolve(undefined), {
        onConflictDoNothing: () => Promise.resolve(undefined),
      });
    },
  }));
  const deleteRows = vi.fn(() => createResolvedQuery());
  const tx = { insert, delete: deleteRows };
  type TransactionCallback = (txArg: typeof tx) => Promise<unknown>;
  const transaction = vi.fn((callback: TransactionCallback) => callback(tx));
  return { insert, insertValues, deleteRows, transaction };
}

function createAccessDb() {
  const harness = createTxHarness();
  const select = vi.fn((_projection?: unknown) => createResolvedQuery());
  return {
    ...harness,
    select,
    db: { select, transaction: harness.transaction } as unknown as Db,
  };
}

describe("perf workspace operations optimizations", () => {
  it("starts issue and approval validation reads together with narrow projections", async () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const issueId = "00000000-0000-4000-8000-000000000002";
    const approvalId = "00000000-0000-4000-8000-000000000003";
    const queries: ReturnType<typeof createDeferredQuery>[] = [];
    const select = vi.fn((_projection?: unknown) => {
      const query = createDeferredQuery();
      queries.push(query);
      return query.chain;
    });
    const deleteRows = vi.fn(() => createResolvedQuery());
    const db = { select, delete: deleteRows } as unknown as Db;

    const pending = issueApprovalService(db).unlink(issueId, approvalId);

    expect(select).toHaveBeenCalledTimes(2);
    for (const [projection] of select.mock.calls) {
      expect(Object.keys(projection as Record<string, unknown>).sort()).toEqual(["companyId", "id"]);
    }

    queries[0]?.resolve([{ id: issueId, companyId }]);
    queries[1]?.resolve([{ id: approvalId, companyId }]);

    await expect(pending).resolves.toBeUndefined();
    expect(deleteRows).toHaveBeenCalledTimes(1);
  });

  it("starts bulk approval and issue validation reads together", async () => {
    const companyId = "00000000-0000-4000-8000-000000000004";
    const issueId = "00000000-0000-4000-8000-000000000005";
    const approvalId = "00000000-0000-4000-8000-000000000006";
    const queries: ReturnType<typeof createDeferredQuery>[] = [];
    const select = vi.fn((_projection?: unknown) => {
      const query = createDeferredQuery();
      queries.push(query);
      return query.chain;
    });
    const { insert, insertValues } = createTxHarness();
    const db = { select, insert } as unknown as Db;

    const pending = issueApprovalService(db).linkManyForApproval(approvalId, [issueId]);

    expect(select).toHaveBeenCalledTimes(2);
    queries[0]?.resolve([{ id: approvalId, companyId }]);
    queries[1]?.resolve([{ id: issueId, companyId }]);

    await expect(pending).resolves.toBeUndefined();
    expect(insertValues[0]).toEqual([
      { companyId, issueId, approvalId, linkedByAgentId: null, linkedByUserId: null },
    ]);
  });

  it("batches permission-group member additions into one insert", async () => {
    const { db, insert, insertValues } = createAccessDb();
    const companyId = "00000000-0000-4000-8000-000000000011";
    const groupId = "00000000-0000-4000-8000-000000000012";
    const userIds = [
      "00000000-0000-4000-8000-000000000013",
      "00000000-0000-4000-8000-000000000014",
      "00000000-0000-4000-8000-000000000015",
    ];

    await accessService(db).updateGroupMembers(companyId, groupId, { addUserIds: userIds });

    expect(insert).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveLength(1);
    expect(insertValues[0]).toEqual(
      userIds.map((userId) => ({ companyId, groupId, userId, status: "active" })),
    );
  });

  it("chunks oversized permission-group additions instead of exceeding parameter limits", async () => {
    const { db, insert, insertValues } = createAccessDb();
    const userIds = Array.from({ length: 501 }, (_, index) => `user-${index}`);

    await accessService(db).updateGroupMembers("company-1", "group-1", { addUserIds: userIds });

    expect(insert).toHaveBeenCalledTimes(2);
    expect((insertValues[0] as unknown[]).length).toBe(500);
    expect((insertValues[1] as unknown[]).length).toBe(1);
  });

  it("batches missing company-access memberships into one insert", async () => {
    const { db, insert, insertValues, select } = createAccessDb();
    const userId = "00000000-0000-4000-8000-000000000021";
    const companyIds = [
      "00000000-0000-4000-8000-000000000022",
      "00000000-0000-4000-8000-000000000023",
      "00000000-0000-4000-8000-000000000024",
    ];

    await accessService(db).setUserCompanyAccess(userId, companyIds);

    expect(select).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveLength(1);
    expect(insertValues[0]).toEqual(
      companyIds.map((companyId) => ({
        companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: "member",
      })),
    );
  });
});
