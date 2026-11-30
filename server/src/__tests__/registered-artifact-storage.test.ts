import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  companies,
  companySecrets,
  companyWorkProductStorages,
  createDb,
  type Db,
} from "@paperclipai/db";
import { mirrorRegisteredWorkflowArtifactToCompanyStorage } from "../services/workflow/artifact-mirror.js";
import { registerWorkflowArtifactWithStorage } from "../services/workflow/registered-artifact-storage.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

function s3Row(companyId: string) {
  const accessKeySecretId = randomUUID();
  const secretAccessKeySecretId = randomUUID();
  return {
    accessKeySecretId,
    secretAccessKeySecretId,
    storage: {
      companyId,
      provider: "s3" as const,
      endpoint: "https://storage.example.test",
      region: "us-east-1",
      bucket: "work-products",
      keyPrefix: "registered",
      forcePathStyle: true,
      accessKeySecretId,
      secretAccessKeySecretId,
    },
  };
}

describeDb("registered artifact storage missing local files", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-registered-artifact-storage-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(companyWorkProductStorages);
    await db.delete(companySecrets);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("rejects a missing S3 registration file as 422 before secrets or upload", async () => {
    const companyId = randomUUID();
    const ids = s3Row(companyId);
    await db.insert(companies).values({
      id: companyId,
      name: "Storage Co",
      issuePrefix: "STO",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companySecrets).values([
      { id: ids.accessKeySecretId, companyId, name: "access", provider: "local_encrypted" },
      { id: ids.secretAccessKeySecretId, companyId, name: "secret", provider: "local_encrypted" },
    ]);
    await db.insert(companyWorkProductStorages).values(ids.storage);
    const resolveSecretValue = vi.fn(async () => "secret");
    const createS3Client = vi.fn(async () => ({ send: vi.fn() }));
    const missingPath = join(tmpdir(), `missing-${randomUUID()}.png`);

    await expect(registerWorkflowArtifactWithStorage({
      db,
      issue: {
        id: randomUUID(),
        companyId,
        missionId: null,
        projectId: null,
        originKind: "workflow_execution",
        title: "missing artifact",
        startedAt: new Date(),
        status: "in_progress",
      },
      actor: { actorType: "agent", actorId: randomUUID(), agentId: randomUUID(), runId: randomUUID() },
      data: { path: missingPath, type: "artifact" },
      artifactMirrorDeps: { resolveSecretValue, createS3Client },
    })).rejects.toMatchObject({ status: 422, message: "Workflow artifact path must point to an existing local file" });

    expect(resolveSecretValue).not.toHaveBeenCalled();
    expect(createS3Client).not.toHaveBeenCalled();
  });

  it("maps mirror readFile ENOENT to the same 422 contract", async () => {
    const config = {
      provider: "s3" as const,
      endpoint: "https://storage.example.test",
      region: "us-east-1",
      bucket: "work-products",
      forcePathStyle: true,
      accessKeySecretId: randomUUID(),
      secretAccessKeySecretId: randomUUID(),
    };

    await expect(mirrorRegisteredWorkflowArtifactToCompanyStorage(
      config,
      {
        companyId: randomUUID(),
        artifactPath: join(tmpdir(), `missing-${randomUUID()}.png`),
      },
      { resolveSecretValue: vi.fn(async () => "secret"), createS3Client: vi.fn() },
    )).rejects.toMatchObject({ status: 422 });
  });
});
