import type { Db } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuditLogCleanupJob } from "../services/audit-log-cleanup.js";
import { createNonceCleanupJob } from "../services/srb/nonce-cleanup.js";

const fakes = vi.hoisted(() => ({
  schema: {
    srbNonces: { idempotencyKey: "nonce.idempotencyKey", receivedAt: "nonce.receivedAt" },
    worktreeAuditLog: { id: "worktree.id", createdAt: "worktree.createdAt" },
    toolAuditLog: { id: "tool.id", createdAt: "tool.createdAt" },
    srbDeliveryLog: { id: "delivery.id", createdAt: "delivery.createdAt" },
  },
  logInfo: vi.fn(),
  logError: vi.fn(),
}));

vi.mock("@paperclipai/db", () => fakes.schema);
vi.mock("drizzle-orm", () => ({
  lt: (column: unknown, value: unknown) => ({ op: "lt", column, value }),
}));
vi.mock("../middleware/logger.js", () => ({
  logger: { info: fakes.logInfo, error: fakes.logError },
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = () => done(); });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

function captureInterval() {
  let callback: (() => void) | undefined;
  const unref = vi.fn();
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: TimerHandler) => {
    callback = fn as () => void;
    return { unref } as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
  return { tick: () => callback?.(), unref };
}

function cleanupDb(entered: { resolve: () => void }, firstRunGate: Promise<void>) {
  const deletes = vi.fn(() => ({
    where: () => ({
      returning: async () => {
        entered.resolve();
        await firstRunGate;
        return [{ id: "deleted" }];
      },
    }),
  }));
  return { db: { delete: deletes } as unknown as Db, deletes };
}

function failingCleanupDb() {
  let failing = true;
  const deletes = vi.fn(() => ({
    where: () => ({
      returning: async () => {
        if (failing) throw new Error("delete failed");
        return [];
      },
    }),
  }));
  return {
    db: { delete: deletes } as unknown as Db,
    deletes,
    recover: () => { failing = false; },
  };
}

function jobFor(kind: "nonce" | "audit", db: Db) {
  return kind === "nonce" ? createNonceCleanupJob(db) : createAuditLogCleanupJob(db);
}

describe("maintenance cleanup timer overlap guards", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { kind: "nonce" as const, deletesPerRun: 1 },
    { kind: "audit" as const, deletesPerRun: 3 },
  ])("skips overlapping $kind cleanup ticks and unrefs the interval", async ({ kind, deletesPerRun }) => {
    const timer = captureInterval();
    const entered = deferred();
    const gate = deferred();
    const { db, deletes } = cleanupDb(entered, gate.promise);
    const job = jobFor(kind, db);

    job.start();
    await entered.promise;
    await flushMicrotasks();
    expect(deletes).toHaveBeenCalledTimes(deletesPerRun);
    expect(timer.unref).toHaveBeenCalledTimes(1);

    timer.tick();
    await flushMicrotasks();
    expect(deletes).toHaveBeenCalledTimes(deletesPerRun);

    gate.resolve();
    await job.drain();
    timer.tick();
    await flushMicrotasks();
    expect(deletes).toHaveBeenCalledTimes(deletesPerRun * 2);

    await job.drain();
    job.stop();
  });

  it.each([
    { kind: "nonce" as const, deletesPerRun: 1 },
    { kind: "audit" as const, deletesPerRun: 3 },
  ])("releases the $kind cleanup guard after a rejected sweep", async ({ kind, deletesPerRun }) => {
    const timer = captureInterval();
    const { db, deletes, recover } = failingCleanupDb();
    const job = jobFor(kind, db);

    job.start();
    await flushMicrotasks();
    expect(deletes).toHaveBeenCalledTimes(deletesPerRun);
    expect(fakes.logError).toHaveBeenCalledTimes(1);

    recover();
    timer.tick();
    await flushMicrotasks();
    expect(deletes).toHaveBeenCalledTimes(deletesPerRun * 2);

    await job.drain();
    job.stop();
  });
});
