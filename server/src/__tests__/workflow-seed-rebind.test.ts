import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  heartbeatRuns,
  issues,
  issueWorkProducts,
  missions,
  toolDefinitions,
  workflowDefinitions,
  workflowRuns,
  workflowRunSeeds,
  workflowStepRuns,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { board, seedWorld } from "./helpers/workflow-seed-world.js";
import { legacyHtmlManualContract } from "./helpers/legacy-html-manual.js";
import { issueProducerRebind } from "../services/workflow/producer-rebind-issuance.js";
import { promoteDelegatedProducerProvenance } from "../services/workflow/producer-provenance-rebind.js";
import { createSeededWorkflowRun } from "../services/workflow/workflow-seed-admission.js";
import { ensureWorkflowStepRunRecords } from "../services/workflow/workflow-step-materialization.js";
import { readSeededStepProducts, verifySeedProductBytes } from "../services/workflow/workflow-seed-evidence.js";
import { selectOfficialWorkProduct } from "../services/workflow/workproduct-selector.js";
import { selectSameRunWorkProduct } from "../services/workflow/workproduct-same-run.js";
import { freezeArtifactAttempt } from "../services/workflow/artifact-contract-runtime.js";
import { resolveWorkflowToolStepArgs } from "../services/workflow/tool-step-args.js";
import { prepareQaArtifactRequest } from "../services/workflow/qa-artifact-request.js";

const sha256Of = (text: string) => createHash("sha256").update(text).digest("hex");

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let root: string;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("workflow-seed-rebind-");
  db = createDb(temp.connectionString);
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "workflow-seed-rebind-")));
}, 60000);

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
  await temp?.cleanup();
  execFileSync("chmod", ["-R", "u+w", root]);
  await rm(root, { recursive: true, force: true });
});

async function setupReboundWorld() {
  const f = await seedWorld(db, root);
  const h1 = sha256Of('{"blocks":[]}'), bytes2 = '{"blocks":["owner-rebound"]}';
  const h2 = sha256Of(bytes2), b2 = Buffer.byteLength(bytes2);
  await db.update(missions).set({ status: "active" }).where(eq(missions.id, f.sourceMission.id));
  await db.update(workflowStepRuns).set({ executionGeneration: 1 }).where(eq(workflowStepRuns.id, f.sourceStep.id));
  await writeFile(f.file, bytes2);
  const rebind = await issueProducerRebind(db, {
    companyId: f.companyId, workflowRunId: f.sourceRun.id, producerStepId: "write", productId: f.product.id,
    actor: { actorType: "mission_owner", actorId: f.agentId },
    reason: "owner_attested_producer_rework", expected: { sha256: h2, byteSize: b2 },
  });
  await db.update(missions).set({ status: "completed" }).where(eq(missions.id, f.sourceMission.id));
  expect(rebind).toMatchObject({ status: "rebound", sha256: h2, byteSize: b2 });
  const [productRow] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, f.product.id));
  expect(productRow?.metadata?.sha256).toBe(h1);
  return { f, h1, h2, b2, bytes2 };
}

async function materializeRun(runId: string, steps: Array<{ id: string }>) {
  const outcome = await ensureWorkflowStepRunRecords(db, {
    runId,
    steps,
    buildMetadata: () => ({}),
    syncControls: async (_db, rows) => rows,
  });
  expect(outcome.kind).toBe("ready");
  return outcome.kind === "ready" ? outcome.rows : [];
}

describe("WORKFLOW-SEED-REBIND-1: authoritative rebind/promotion digest on seed spine", () => {
  it("1. admits, materializes, selects, and runs fresh QA over an owner-rebound (H1->H2) seeded product", async () => {
    const { f, h1, h2, b2 } = await setupReboundWorld();
    const contract = legacyHtmlManualContract("check.mjs");
    const adapterConfig = { artifactContract: contract };
    await db.insert(toolDefinitions).values({
      companyId: f.companyId, name: "inspection", adapterType: "builtin", adapterConfig,
    });
    const qaStep = {
      ...f.steps[1],
      workProductSelectors: { write: { type: "document" as const, title: "content.json" } },
      toolArtifactContract: { schemaVersion: contract.resultSchemaVersion, role: "qa" as const, inputStepId: "write" },
      toolArgs: {
        [contract.inputParams.content ?? "content"]: "{$steps.write.workProductPath}",
        [contract.inputParams.assetsDir ?? "assets"]: "{$steps.write.siblingAssetsDir}",
      },
    };
    const nextSteps = [f.steps[0], qaStep];
    await db.update(workflowDefinitions).set({ stepsJson: nextSteps }).where(eq(workflowDefinitions.id, f.definition.id));

    const run2 = await createSeededWorkflowRun(db, f.input, board);
    const [seedRow] = await db.select().from(workflowRunSeeds).where(eq(workflowRunSeeds.targetRunId, run2.id));
    const savedProducts = (seedRow?.evidence as { products?: Array<{ sha256?: string }> })?.products ?? [];
    expect(savedProducts).toHaveLength(1);
    expect(savedProducts[0]?.sha256).toBe(h2);
    expect(savedProducts[0]?.sha256).not.toBe(h1);

    const rows = await materializeRun(run2.id, nextSteps);
    expect(rows.find(r => r.stepId === "write")).toMatchObject({ status: "completed", issueId: null });
    const selected = await selectOfficialWorkProduct(db, {
      companyId: f.companyId, workflowRunId: run2.id, stepId: "write",
      selector: { type: "document", title: "content.json" },
    });
    expect(selected.verifiedDigest).toEqual({ sha256: h2, byteSize: b2 });

    const useRow = rows.find(r => r.stepId === "use");
    expect(useRow).toBeDefined();
    const requestId = randomUUID();
    await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, run2.id));
    await db.update(workflowStepRuns).set({
      status: "running",
      lastDispatchRequestId: requestId,
      metadata: {
        ...(useRow?.metadata ?? {}),
        artifactExecution: freezeArtifactAttempt({
          adapterConfig, step: qaStep, executionGeneration: useRow?.executionGeneration ?? 0, requestId,
        }),
      },
    }).where(eq(workflowStepRuns.id, useRow?.id ?? ""));
    await mkdir(path.join(root, "missions", f.revision.id), { recursive: true });
    const parameters = await resolveWorkflowToolStepArgs({
      db, run: { ...run2, status: "running" }, step: qaStep, workflowSteps: nextSteps, consumerStepRunId: useRow?.id,
    });
    const qaReq = await prepareQaArtifactRequest({
      db, companyId: f.companyId, workflowRunId: run2.id, stepRunId: useRow?.id,
      stepId: "use", requestId, parameters,
    });
    expect(qaReq?.snapshot.input).toMatchObject({
      workProductId: f.product.id, path: f.file, sha256: h2, byteSize: b2,
      producer: { workflowRunId: f.sourceRun.id, stepRunId: f.sourceStep.id },
    });
  });

  it("2. supports 2-hop inherited seeding (Run 1 -> Run 2 -> Run 3) of a rebound product", async () => {
    const { f, h2, b2 } = await setupReboundWorld();
    const run2 = await createSeededWorkflowRun(db, f.input, board);
    await materializeRun(run2.id, f.steps);
    await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, run2.id));
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, f.revision.id));

    const [revision2] = await db.insert(missions).values({
      companyId: f.companyId, ownerAgentId: f.agentId, title: "Revision 2", status: "active",
      sourceMissionId: f.revision.id, sourceWorkflowRunId: run2.id,
    }).returning();
    const run3 = await createSeededWorkflowRun(db, {
      companyId: f.companyId, workflowId: f.definition.id, missionId: revision2.id, triggeredBy: "board",
      seedFromRun: { sourceWorkflowRunId: run2.id, stepIds: ["write"] },
    }, board);
    const [seed3] = await db.select().from(workflowRunSeeds).where(eq(workflowRunSeeds.targetRunId, run3.id));
    const saved3 = (seed3?.evidence as { products?: Array<{ sha256?: string }> })?.products ?? [];
    expect(saved3[0]?.sha256).toBe(h2);

    await materializeRun(run3.id, f.steps);
    const inherited = await readSeededStepProducts(db, {
      companyId: f.companyId, workflowRunId: run3.id, stepId: "write",
    });
    expect(inherited).toHaveLength(1);
    expect(inherited?.[0]?.verifiedDigest).toEqual({ sha256: h2, byteSize: b2 });
  });

  it("3. admits and verifies a delegated producer promotion product with metadata.sha256 absent", async () => {
    const f = await seedWorld(db, root);
    const promoBytes = '{"blocks":["delegated-promoted"]}';
    const hPromo = sha256Of(promoBytes);
    const bPromo = Buffer.byteLength(promoBytes);
    await writeFile(f.file, promoBytes);
    const [unblockIssue] = await db.insert(issues).values({
      companyId: f.companyId, missionId: f.sourceMission.id, title: "[Unblock] Write", status: "done",
    }).returning();
    const delegatedHeartbeatId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: delegatedHeartbeatId, companyId: f.companyId, agentId: f.agentId,
      issueId: unblockIssue.id, status: "succeeded", startedAt: new Date(),
    });
    const delegated = {
      schemaVersion: "workflow.delegated-work-product-producer.v1" as const,
      kind: "mission_owner_unblock_source" as const,
      companyId: f.companyId, missionId: f.sourceMission.id,
      sourceIssueId: f.sourceStep.issueId, delegatedFromIssueId: unblockIssue.id,
      heartbeatRunId: delegatedHeartbeatId, executionGeneration: null,
    };
    await db.update(issueWorkProducts).set({
      createdByRunId: delegatedHeartbeatId,
      metadata: { path: f.file, workflowProducer: delegated },
    }).where(eq(issueWorkProducts.id, f.product.id));

    await db.update(missions).set({ status: "active" }).where(eq(missions.id, f.sourceMission.id));
    const promo = await promoteDelegatedProducerProvenance(db, {
      companyId: f.companyId, workflowRunId: f.sourceRun.id, producerStepId: "write",
      productId: f.product.id, actor: { actorType: "board", actorId: "local-board" },
    });
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, f.sourceMission.id));
    expect(promo).toMatchObject({ status: "promoted" });
    const [promotedRow] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, f.product.id));
    expect(promotedRow?.metadata?.sha256).toBeUndefined();

    const run2 = await createSeededWorkflowRun(db, f.input, board);
    await materializeRun(run2.id, f.steps);
    const seeded = await readSeededStepProducts(db, {
      companyId: f.companyId, workflowRunId: run2.id, stepId: "write",
    });
    expect(seeded).toHaveLength(1);
    expect(seeded?.[0]?.verifiedDigest).toEqual({ sha256: hPromo, byteSize: bPromo });
  });

  it("4a. legacy unsealed product without promotion/rebind marker still fails closed with workflow_seed_sha_missing", async () => {
    const f = await seedWorld(db, root);
    const [row] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, f.product.id));
    const meta = { ...(row?.metadata ?? {}) };
    delete meta.sha256;
    const producer = { ...(meta.workflowProducer as Record<string, unknown>) };
    delete producer.sha256;
    delete producer.byteSize;
    meta.workflowProducer = producer;
    await db.update(issueWorkProducts).set({ metadata: meta }).where(eq(issueWorkProducts.id, f.product.id));

    const selected = await selectSameRunWorkProduct(db, {
      companyId: f.companyId, workflowRunId: f.sourceRun.id, stepId: "write",
      selector: { type: "document", title: "content.json" },
    });
    // checkpoint-artifact-adoption populates verifiedDigest from disk even for legacy unsealed rows
    expect(selected.verifiedDigest?.sha256).toMatch(/^[a-f0-9]{64}$/);
    await expect(verifySeedProductBytes(db, selected)).rejects.toThrow("workflow_seed_sha_missing");
    await expect(createSeededWorkflowRun(db, f.input, board)).rejects.toThrow("workflow_seed_sha_missing");
  });

  it("4b. post-rebind disk tamper (H2 -> H3) fails closed with workflow_seed_sha_mismatch", async () => {
    const { f } = await setupReboundWorld();
    const run2 = await createSeededWorkflowRun(db, f.input, board);
    await materializeRun(run2.id, f.steps);
    const selectedBefore = await selectSameRunWorkProduct(db, {
      companyId: f.companyId, workflowRunId: f.sourceRun.id, stepId: "write",
      selector: { type: "document", title: "content.json" },
    });
    await writeFile(f.file, '{"blocks":["tampered-h3"]}');
    await expect(verifySeedProductBytes(db, selectedBefore)).rejects.toThrow("workflow_seed_sha_mismatch");
    await expect(readSeededStepProducts(db, {
      companyId: f.companyId, workflowRunId: run2.id, stepId: "write",
    })).rejects.toThrow("workflow_seed_sha_mismatch");
  });

  it("4c. mismatched rebind marker (fromHeartbeatRunId mismatch) falls through and throws workflow_seed_sha_mismatch", async () => {
    const { f } = await setupReboundWorld();
    const selected = await selectSameRunWorkProduct(db, {
      companyId: f.companyId, workflowRunId: f.sourceRun.id, stepId: "write",
      selector: { type: "document", title: "content.json" },
    });
    const badMeta = {
      ...(selected.product.metadata ?? {}),
      workflowProducerRebind: {
        ...(selected.product.metadata?.workflowProducerRebind as Record<string, unknown>),
        fromHeartbeatRunId: randomUUID(),
      },
    };
    await db.update(issueWorkProducts).set({ metadata: badMeta }).where(eq(issueWorkProducts.id, f.product.id));
    await expect(verifySeedProductBytes(db, { ...selected, product: { ...selected.product, metadata: badMeta } }))
      .rejects.toThrow("workflow_seed_sha_mismatch");
    await expect(createSeededWorkflowRun(db, f.input, board)).rejects.toThrow("workflow_seed_sha_mismatch");
  });
});
