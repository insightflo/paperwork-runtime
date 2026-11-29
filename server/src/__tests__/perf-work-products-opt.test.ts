import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  autoResealStaleProducerWorkProductsOnDone,
  type ActiveProducerIdentity,
} from "../services/work-products/auto-reseal-on-done.js";
import { workProductProducerWrite } from "../services/work-products/producer-write.js";

const { accessMock } = vi.hoisted(() => ({ accessMock: vi.fn() }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, access: accessMock };
});

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const MISSION_ID = "22222222-2222-4222-8222-222222222222";
const WORKFLOW_RUN_ID = "33333333-3333-4333-8333-333333333333";
const STEP_RUN_ID = "44444444-4444-4444-8444-444444444444";
const HB_NEW = "55555555-5555-4555-8555-555555555555";
const HB_OLD = "66666666-6666-4666-8666-666666666666";
const ISSUE_ID = "77777777-7777-4777-8777-777777777777";

const CURRENT_PRODUCER: ActiveProducerIdentity = {
  schemaVersion: "workflow.work-product-producer.v1",
  companyId: COMPANY_ID,
  missionId: MISSION_ID,
  workflowRunId: WORKFLOW_RUN_ID,
  stepRunId: STEP_RUN_ID,
  stepId: "build-service-report-content",
  executionGeneration: 4,
  retryCount: 0,
  iterationIndex: 1,
  heartbeatRunId: HB_NEW,
};

const STALE_METADATA = {
  path: "/tmp/content.json",
  workflowProducer: {
    ...CURRENT_PRODUCER,
    executionGeneration: 0,
    iterationIndex: 0,
    heartbeatRunId: HB_OLD,
    sha256: "a".repeat(64),
    byteSize: 123,
  },
};

afterEach(() => {
  vi.resetAllMocks();
});

describe("work-products local artifact validation", () => {
  it("uses non-blocking fs access before rejecting a missing local artifact path", async () => {
    const missingPath = "/tmp/paperclip-perf-work-products-missing.json";
    accessMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    const transaction = vi.fn();
    const writer = workProductProducerWrite({ transaction } as unknown as Db);

    const result = await writer.createForIssue("issue-1", "company-1", {
      type: "artifact",
      provider: "local_file",
      title: "missing artifact",
      status: "active",
      reviewState: "none",
      isPrimary: false,
      metadata: { path: missingPath },
    });

    expect(result).toBeNull();
    expect(accessMock).toHaveBeenCalledWith(missingPath);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("auto-reseal file sealing concurrency", () => {
  it("starts independent producer file seals together before applying transaction updates", async () => {
    const updatePayloads: Array<Record<string, unknown>> = [];
    const fakeProducts = [
      {
        id: "wp-1",
        companyId: COMPANY_ID,
        issueId: ISSUE_ID,
        provider: "local_file",
        status: "active",
        sourceExecutionGeneration: 0,
        metadata: STALE_METADATA,
        url: null,
      },
      {
        id: "wp-2",
        companyId: COMPANY_ID,
        issueId: ISSUE_ID,
        provider: "local_file",
        status: "active",
        sourceExecutionGeneration: 0,
        metadata: STALE_METADATA,
        url: null,
      },
    ];
    const fakeDb = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({
        select: () => ({ from: () => ({ where: async () => fakeProducts }) }),
        update: () => ({
          set: (payload: Record<string, unknown>) => {
            updatePayloads.push(payload);
            return { where: async () => {} };
          },
        }),
        insert: () => ({ values: async () => {} }),
      }),
    } as unknown as Db;

    type SealResult = {
      metadata: Record<string, unknown>;
      seal: { sha256: string; byteSize: number };
    };
    const sealResolvers: Array<(value: SealResult) => void> = [];
    const sealFn = vi.fn(() => new Promise<SealResult>((resolve) => {
      sealResolvers.push(resolve);
    })) as unknown as NonNullable<Parameters<typeof autoResealStaleProducerWorkProductsOnDone>[2]>["sealFn"];

    const pending = autoResealStaleProducerWorkProductsOnDone(
      fakeDb,
      { companyId: COMPANY_ID, issueId: ISSUE_ID, heartbeatRunId: HB_NEW },
      { resolveProducer: async () => CURRENT_PRODUCER, sealFn },
    );

    await vi.waitFor(() => {
      expect(sealFn).toHaveBeenCalledTimes(2);
    });
    expect(updatePayloads).toHaveLength(0);

    sealResolvers.forEach((resolve, index) => resolve({
      metadata: { ...STALE_METADATA, resealedIndex: index },
      seal: { sha256: "b".repeat(64), byteSize: 123 },
    }));

    const result = await pending;
    expect(result).toEqual({ resealed: 2, productIds: ["wp-1", "wp-2"] });
    expect(updatePayloads).toHaveLength(2);
    expect(updatePayloads[0]).toMatchObject({
      createdByRunId: HB_NEW,
      sourceExecutionGeneration: CURRENT_PRODUCER.executionGeneration,
    });
  });
});
