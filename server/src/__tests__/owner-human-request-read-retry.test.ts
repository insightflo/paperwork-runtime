import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { readOwnerHumanRequest } from "../services/missions/owner-human-request-read.js";

const ACTOR = {
  actorType: "agent" as const,
  actorId: "agent-1",
  agentId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
};

function sqlStateError(code: string) {
  const error = new Error("database error") as Error & { code: string };
  error.code = code;
  return error;
}

function mockDb(transaction: unknown): Db {
  return { transaction } as unknown as Db;
}

describe("readOwnerHumanRequest serialization retry", () => {
  it("retries a repeatable-read serialization failure and returns the later read result", async () => {
    const serialization = sqlStateError("40001");
    const transaction = vi.fn()
      .mockRejectedValueOnce(serialization)
      .mockRejectedValueOnce(serialization)
      .mockResolvedValueOnce({ retried: true });

    const result = await readOwnerHumanRequest({
      db: mockDb(transaction),
      companyId: "33333333-3333-4333-8333-333333333333",
      issueId: "44444444-4444-4444-8444-444444444444",
      actor: ACTOR,
    });

    expect(transaction).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ retried: true });
  });

  it("does not retry non-serialization database errors", async () => {
    const failure = sqlStateError("55P03");
    const transaction = vi.fn().mockRejectedValue(failure);

    await expect(readOwnerHumanRequest({
      db: mockDb(transaction),
      companyId: "33333333-3333-4333-8333-333333333333",
      issueId: "44444444-4444-4444-8444-444444444444",
      actor: ACTOR,
    })).rejects.toBe(failure);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("stops after the bounded serialization retry budget", async () => {
    const serialization = sqlStateError("40001");
    const transaction = vi.fn().mockRejectedValue(serialization);

    await expect(readOwnerHumanRequest({
      db: mockDb(transaction),
      companyId: "33333333-3333-4333-8333-333333333333",
      issueId: "44444444-4444-4444-8444-444444444444",
      actor: ACTOR,
    })).rejects.toBe(serialization);
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it("recognizes SQLSTATE 40001 through a bounded cause chain", async () => {
    const root = sqlStateError("40001");
    const wrapped = new Error("outer", { cause: new Error("middle", { cause: root }) });
    const transaction = vi.fn()
      .mockRejectedValueOnce(wrapped)
      .mockResolvedValueOnce({ retried: true });

    const result = await readOwnerHumanRequest({
      db: mockDb(transaction),
      companyId: "33333333-3333-4333-8333-333333333333",
      issueId: "44444444-4444-4444-8444-444444444444",
      actor: ACTOR,
    });

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ retried: true });
  });
});
