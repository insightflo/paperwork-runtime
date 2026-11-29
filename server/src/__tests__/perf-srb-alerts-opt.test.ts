import type { Db } from "@paperclipai/db";
import { srbDeliveryLog, srbLinks } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({
  schema: {
    srbDeliveryLog: {
      id: "delivery.id",
      linkId: "delivery.linkId",
      event: "delivery.event",
      payloadHash: "delivery.payloadHash",
      payloadJson: "delivery.payloadJson",
      idempotencyKey: "delivery.idempotencyKey",
      status: "delivery.status",
      attemptCount: "delivery.attemptCount",
      lastAttemptAt: "delivery.lastAttemptAt",
      nextRetryAt: "delivery.nextRetryAt",
      updatedAt: "delivery.updatedAt",
      createdAt: "delivery.createdAt",
    },
    srbLinks: {
      id: "link.id",
      localCompanyId: "link.localCompanyId",
      remoteServerUrl: "link.remoteServerUrl",
      sharedSecretId: "link.sharedSecretId",
    },
  },
  drizzle: {
    eq: (column: unknown, value: unknown) => ({ op: "eq", column, value }),
    and: (...conditions: unknown[]) => ({ op: "and", conditions }),
    lte: (column: unknown, value: unknown) => ({ op: "lte", column, value }),
    inArray: (column: unknown, value: unknown) => ({ op: "inArray", column, value }),
    or: (...conditions: unknown[]) => ({ op: "or", conditions }),
    asc: (column: unknown) => ({ op: "asc", column }),
    desc: (column: unknown) => ({ op: "desc", column }),
    isNull: (column: unknown) => ({ op: "isNull", column }),
  },
  resolveSecretValue: vi.fn(),
  sendSrbWebhookRequest: vi.fn(),
  retryMetric: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));

vi.mock("@paperclipai/db", () => fakes.schema);
vi.mock("drizzle-orm", () => fakes.drizzle);
vi.mock("../services/secrets.js", () => ({
  secretService: () => ({ resolveSecretValue: fakes.resolveSecretValue }),
}));
vi.mock("../services/srb/shared.js", async () => {
  const actual = await vi.importActual<typeof import("../services/srb/shared.js")>("../services/srb/shared.js");
  return { ...actual, sendSrbWebhookRequest: fakes.sendSrbWebhookRequest };
});
vi.mock("../routes/metrics.js", () => ({
  srbRetryTransitions: { inc: fakes.retryMetric },
}));
vi.mock("../middleware/logger.js", () => ({
  logger: { info: fakes.logInfo, warn: fakes.logWarn, error: fakes.logError },
}));

import { createDeliveryRetryWorker } from "../services/srb/delivery-retry-worker.js";

type DeliveryRow = {
  id: string;
  linkId: string;
  event: string;
  payloadHash: string;
  payloadJson: Record<string, unknown> | null;
  idempotencyKey: string | null;
  status: string;
  attemptCount: number;
  lastAttemptAt: Date | null;
  nextRetryAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type LinkRow = {
  id: string;
  localCompanyId: string;
  remoteServerUrl: string;
  sharedSecretId: string;
};

function deliveryRow(id: string, linkId: string): DeliveryRow {
  return {
    id,
    linkId,
    event: "issue.updated",
    payloadHash: `hash-${id}`,
    payloadJson: { title: `Retry ${id}` },
    idempotencyKey: `key-${id}`,
    status: "failed",
    attemptCount: 1,
    lastAttemptAt: null,
    nextRetryAt: new Date(Date.now() - 1_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function linkRow(id: string): LinkRow {
  return {
    id,
    localCompanyId: "company-local",
    remoteServerUrl: "https://remote.example/api/srb/webhook",
    sharedSecretId: `secret-${id}`,
  };
}

function selectRows(dueRows: DeliveryRow[], linkRows: LinkRow[]) {
  const tables: unknown[] = [];
  const select = vi.fn(() => ({
    from: vi.fn((table: unknown) => {
      tables.push(table);
      const rows = table === srbLinks ? linkRows : dueRows;
      return {
        where: vi.fn(() => ({
          orderBy: vi.fn(() => ({ limit: vi.fn(async () => rows) })),
          limit: vi.fn(async () => rows),
        })),
      };
    }),
  }));
  return { select, tables };
}

function updateRows() {
  const values: Record<string, unknown>[] = [];
  const update = vi.fn(() => ({
    set: vi.fn((value: Record<string, unknown>) => {
      values.push(value);
      return {
        where: vi.fn(() => value.status === "retrying"
          ? { returning: vi.fn(async () => [{ id: "claimed" }]) }
          : Promise.resolve()),
      };
    }),
  }));
  return { update, values };
}

function captureInterval() {
  let callback: (() => void) | undefined;
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: TimerHandler) => {
    callback = fn as () => void;
    return 73 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
  return () => callback;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

describe("SRB delivery retry performance guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fakes.resolveSecretValue.mockResolvedValue("secret-value");
    fakes.sendSrbWebhookRequest.mockResolvedValue({ ok: true, status: 200 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("batch-loads unique SRB links once per poll cycle", async () => {
    captureInterval();
    const sharedLink = linkRow("link-shared");
    const otherLink = linkRow("link-other");
    const rows = [
      deliveryRow("delivery-1", sharedLink.id),
      deliveryRow("delivery-2", sharedLink.id),
      deliveryRow("delivery-3", otherLink.id),
    ];
    const { select, tables } = selectRows(rows, [sharedLink, otherLink]);
    const { update } = updateRows();
    const worker = createDeliveryRetryWorker({ select, update } as unknown as Db);

    worker.start();
    await worker.drain();
    worker.stop();

    expect(fakes.sendSrbWebhookRequest).toHaveBeenCalledTimes(3);
    expect(tables.filter((table) => table === srbDeliveryLog)).toHaveLength(1);
    expect(tables.filter((table) => table === srbLinks)).toHaveLength(1);
  });

  it("skips overlapping poll ticks while a cycle is in flight", async () => {
    const interval = captureInterval();
    const row = deliveryRow("delivery-overlap", "link-overlap");
    const link = linkRow("link-overlap");
    const { select } = selectRows([row], [link]);
    const { update } = updateRows();
    const responseGate = deferred<{ ok: boolean; status: number }>();
    fakes.sendSrbWebhookRequest.mockImplementation(() => responseGate.promise);
    const worker = createDeliveryRetryWorker({ select, update } as unknown as Db);

    worker.start();
    await vi.waitFor(() => expect(fakes.sendSrbWebhookRequest).toHaveBeenCalledTimes(1), { timeout: 1000 });
    const inFlightSelectCalls = select.mock.calls.length;

    interval()?.();
    interval()?.();
    await flushMicrotasks();
    expect(select).toHaveBeenCalledTimes(inFlightSelectCalls);

    responseGate.resolve({ ok: true, status: 200 });
    await worker.drain();

    const completedSelectCalls = select.mock.calls.length;
    interval()?.();
    await vi.waitFor(() => expect(select.mock.calls.length).toBeGreaterThan(completedSelectCalls), { timeout: 1000 });
    await worker.drain();
    worker.stop();
  });
});
