import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { documentService } from "../services/documents.js";
import { secretService } from "../services/secrets.js";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";

function thenableRows(rows: unknown[]) {
  const promise = Promise.resolve(rows);
  return {
    then: promise.then.bind(promise),
    orderBy: vi.fn(() => Promise.resolve(rows)),
  };
}

function createDocumentPayloadDb(planRows: unknown[], summaryRows: unknown[]) {
  const selectFields: Record<string, unknown>[] = [];
  const select = vi.fn((fields: Record<string, unknown>) => {
    selectFields.push(fields);
    const rows = selectFields.length === 1 ? planRows : summaryRows;
    return {
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => thenableRows(rows)),
        })),
      })),
    };
  });
  return { db: { select } as unknown as Db, select, selectFields };
}

function issueDocumentRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-03-17T00:00:00.000Z");
  return {
    id: "document-1",
    companyId: "company-1",
    issueId: "issue-1",
    key: "plan",
    title: "Plan",
    format: "markdown",
    latestBody: "plan body",
    latestRevisionId: "revision-1",
    latestRevisionNumber: 3,
    createdByAgentId: null,
    createdByUserId: null,
    updatedByAgentId: null,
    updatedByUserId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createSecretResolutionDb(secretRows: unknown[], versionRows: unknown[]) {
  const select = vi.fn()
    .mockImplementationOnce(() => ({
      from: vi.fn(() => ({ where: vi.fn(async () => secretRows) })),
    }))
    .mockImplementationOnce(() => ({
      from: vi.fn(() => ({ where: vi.fn(async () => versionRows) })),
    }));
  return { db: { select } as unknown as Db, select };
}

async function encryptedMaterial(value: string) {
  const prepared = await localEncryptedProvider.createVersion({ value, externalRef: null });
  return prepared.material;
}

describe("performance-focused service reads", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps document bodies out of issue-detail summary rows while preserving the payload shape", async () => {
    const row = issueDocumentRow();
    const { db, select, selectFields } = createDocumentPayloadDb([row], [{ ...row, latestBody: undefined }]);

    const payload = await documentService(db).getIssueDocumentPayload({ id: "issue-1", description: null });

    expect(select).toHaveBeenCalledTimes(2);
    expect(selectFields[0]).toHaveProperty("latestBody");
    expect(selectFields[1]).not.toHaveProperty("latestBody");
    expect((payload.planDocument as { body?: string } | null)?.body).toBe("plan body");
    expect(payload.documentSummaries).toHaveLength(1);
    expect(payload.documentSummaries[0]).not.toHaveProperty("body");
    expect(payload.documentSummaries[0]).toMatchObject({
      id: "document-1",
      issueId: "issue-1",
      key: "plan",
      latestRevisionId: "revision-1",
      latestRevisionNumber: 3,
    });
    expect(payload.legacyPlanDocument).toBeNull();
  });

  it("batches secret and version lookups when resolving multiple env secret refs", async () => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "0".repeat(64));
    const companyId = "company-1";
    const secretOne = {
      id: "11111111-1111-4111-8111-111111111111",
      companyId,
      provider: "local_encrypted",
      externalRef: null,
      latestVersion: 2,
    };
    const secretTwo = { ...secretOne, id: "22222222-2222-4222-8222-222222222222", latestVersion: 1 };
    const versionRows = [
      { secretId: secretOne.id, version: 1, material: await encryptedMaterial("first-old") },
      { secretId: secretOne.id, version: 2, material: await encryptedMaterial("first-new") },
      { secretId: secretTwo.id, version: 1, material: await encryptedMaterial("second-value") },
    ];
    const { db, select } = createSecretResolutionDb([secretOne, secretTwo], versionRows);

    const result = await secretService(db).resolveEnvBindings(companyId, {
      FIRST: { type: "secret_ref", secretId: secretOne.id, version: "latest" },
      PLAIN: "plain text",
      SECOND: { type: "secret_ref", secretId: secretTwo.id, version: 1 },
      FIRST_V1: { type: "secret_ref", secretId: secretOne.id, version: 1 },
    });

    expect(select).toHaveBeenCalledTimes(2);
    expect(result.env).toEqual({
      FIRST: "first-new",
      PLAIN: "plain text",
      SECOND: "second-value",
      FIRST_V1: "first-old",
    });
    expect([...result.secretKeys]).toEqual(["FIRST", "SECOND", "FIRST_V1"]);
  });
});
