import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentQueueAdmissionJobs, agents, agentTaskSessions, companies, costEvents, createDb,
  financeEvents, heartbeatRunEvents, heartbeatRunFinalizations, heartbeatRunFinalizationSteps,
  heartbeatRuns, qualityActionGroups, qualityActions, qualityOccurrences,
  qualityPolicyVersions, qualityReviewItems,
} from "@paperwork/db";
import {
  createHeartbeatRunArchiveJob, resolveHeartbeatRunArchiveConfig, runHeartbeatRunArchiveOnce,
} from "../services/heartbeat-run-archive.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-10T12:00:00.000Z");
const OLD_120D = new Date(NOW.getTime() - 120 * DAY_MS);
const RECENT_30D = new Date(NOW.getTime() - 30 * DAY_MS);
const HASH64 = "a".repeat(64);

let db: ReturnType<typeof createDb>;
let tempPg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let tempDir: string;
const companyId = randomUUID();
const agentId = randomUUID();
const policyVersionId = randomUUID();
const actionGroupId = randomUUID();
const reviewItemId = randomUUID();

async function seedRun(overrides: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
  const id = overrides.id ?? randomUUID();
  await db.insert(heartbeatRuns).values({
    id, companyId, agentId, status: "succeeded", createdAt: OLD_120D, updatedAt: OLD_120D, ...overrides,
  });
  return id;
}

beforeAll(async () => {
  tempPg = await startEmbeddedPostgresTestDatabase("hb-run-archive-p129-");
  db = createDb(tempPg.connectionString);
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pw-hb-archive-"));

  await db.insert(companies).values({ id: companyId, name: "Archive Test Co", issuePrefix: "ARCH" });
  await db.insert(agents).values({ id: agentId, companyId, name: "Archive Agent" });
  await db.insert(qualityPolicyVersions).values({
    id: policyVersionId, companyId, version: 1, definition: {} as never,
  });
  await db.insert(qualityActionGroups).values({
    id: actionGroupId, companyId, policyVersionId, rootOccurrenceSetHash: HASH64,
  });
  await db.insert(qualityReviewItems).values({
    id: reviewItemId, companyId, title: "Review Item", targetType: "issue", triggerSource: "manual",
  });
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await tempPg?.cleanup();
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
});

describe("P1-29 heartbeat_runs 90-day lossless archive & retention", () => {
  it("defaults to disabled/90d, clamps env values, no-ops job.start() when off, and supports dryRun", async () => {
    const def = resolveHeartbeatRunArchiveConfig({});
    expect(def).toMatchObject({ enabled: false, retentionDays: 90, batchSize: 100, maxBatchesPerCycle: 10, intervalMs: 6 * 60 * 60 * 1000 });

    const custom = resolveHeartbeatRunArchiveConfig({
      PAPERWORK_HEARTBEAT_ARCHIVE_ENABLED: "true",
      PAPERWORK_HEARTBEAT_ARCHIVE_DAYS: "10",
      PAPERWORK_HEARTBEAT_ARCHIVE_BATCH_SIZE: "999",
      PAPERWORK_HEARTBEAT_ARCHIVE_MAX_BATCHES: "200",
      PAPERWORK_HEARTBEAT_ARCHIVE_DIR: tempDir,
    });
    expect(custom).toMatchObject({ enabled: true, retentionDays: 30, batchSize: 500, maxBatchesPerCycle: 100, archiveDir: tempDir });
    expect(resolveHeartbeatRunArchiveConfig({ PAPERWORK_HEARTBEAT_ARCHIVE_ENABLED: "1" }).enabled).toBe(true);

    const runId = await seedRun({ stdoutExcerpt: "dry-run-check" });
    const dryDir = path.join(tempDir, "dry");
    const job = createHeartbeatRunArchiveJob(db, { env: {}, config: { archiveDir: dryDir }, initialDelayMs: 1 });
    job.start();
    job.stop();
    await job.drain();

    const dry = await runHeartbeatRunArchiveOnce(db, {
      now: NOW, config: { archiveDir: dryDir }, dryRun: true, isBackupActive: async () => false,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.candidateIds).toContain(runId);
    expect(dry.deletedRuns).toBe(0);
    expect(dry.archiveFiles).toHaveLength(0);
    await expect(fs.readdir(dryDir)).rejects.toThrow();

    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId))).toHaveLength(1);
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  });

  it("skips archiving and deletion when backup is active", async () => {
    const runId = await seedRun();
    const res = await runHeartbeatRunArchiveOnce(db, {
      now: NOW, config: { archiveDir: path.join(tempDir, "backup-skip") }, isBackupActive: async () => true,
    });
    expect(res).toMatchObject({ skippedBecauseBackup: true, archivedRuns: 0, deletedRuns: 0 });
    expect(res.archiveFiles).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId))).toHaveLength(1);
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  });

  it("archives lossless .ndjson.gz + .sha256 before 8-step FK-safe delete and preserves ledger rows", async () => {
    const runId = await seedRun({
      finalizationVersion: 1, settledAt: OLD_120D, resultJson: { summary: "full-payload-preserved", score: 42 },
    });
    const finId = randomUUID();
    const stepId = randomUUID();
    const costId = randomUUID();
    const finEventId = randomUUID();
    const sessionId = randomUUID();
    const actionId = randomUUID();
    const jobId = randomUUID();

    await db.insert(heartbeatRunEvents).values({
      companyId, runId, agentId, seq: 1, eventType: "stdout", message: "hello archive", payload: { chunk: 1 }, createdAt: OLD_120D,
    });
    await db.insert(heartbeatRunFinalizations).values({
      id: finId, companyId, heartbeatRunId: runId, executionEpoch: 1, executionToken: randomUUID(),
      terminalOutcome: "succeeded", terminalDecisionSource: "adapter", finalizationVersion: 1, state: "settled",
    });
    await db.insert(heartbeatRunFinalizationSteps).values({
      id: stepId, companyId, heartbeatRunId: runId, heartbeatRunFinalizationId: finId,
      stageClass: "post", stageKind: "notify", idempotencyKey: `k-${runId}`, state: "completed", payload: { ok: true },
    });
    await db.insert(costEvents).values({
      id: costId, companyId, agentId, heartbeatRunId: runId, provider: "openai", model: "gpt-5", costCents: 123, occurredAt: OLD_120D,
    });
    await db.insert(financeEvents).values({
      id: finEventId, companyId, agentId, heartbeatRunId: runId, eventKind: "usage", biller: "openai", amountCents: 123, occurredAt: OLD_120D,
    });
    await db.insert(agentTaskSessions).values({
      id: sessionId, companyId, agentId, adapterType: "codex", taskKey: `old-task-${runId}`, lastRunId: runId, createdAt: OLD_120D, updatedAt: OLD_120D,
    });
    await db.insert(qualityActions).values({
      id: actionId, companyId, groupId: actionGroupId, kind: "current_output", occurrenceSetHash: HASH64,
      policyVersionId, scopeVersion: 1, target: {} as never, targetHash: HASH64, effect: {} as never,
      effectHash: HASH64, retryEnvelope: {} as never, state: "completed", intentKey: `intent-${runId}`, firstAcceptedRunId: runId,
    });
    await db.insert(agentQueueAdmissionJobs).values({
      id: jobId, companyId, agentId, heartbeatRunId: runId, dedupeKey: `done-${runId}`, state: "completed",
    });

    const res = await runHeartbeatRunArchiveOnce(db, {
      now: NOW, config: { archiveDir: path.join(tempDir, "archive-ok"), batchSize: 10 }, isBackupActive: async () => false,
    });
    expect(res).toMatchObject({ skippedBecauseBackup: false, archivedRuns: 1, deletedRuns: 1 });
    expect(res.archiveFiles).toHaveLength(1);

    const file = res.archiveFiles[0]!;
    const gzBytes = await fs.readFile(file.archivePath);
    const actualSha = createHash("sha256").update(gzBytes).digest("hex");
    expect(file.sha256).toBe(actualSha);
    expect(await fs.readFile(file.checksumPath, "utf8")).toBe(`${actualSha}  ${path.basename(file.archivePath)}\n`);

    const records = gunzipSync(gzBytes).toString("utf8").trim().split("\n").map((l) => JSON.parse(l) as { kind: string; data: Record<string, unknown> });
    expect(records.map((r) => r.kind)).toEqual(["run", "event", "finalization", "finalization_step"]);
    expect(records[0]!.data).toMatchObject({ id: runId, resultJson: { summary: "full-payload-preserved", score: 42 } });
    expect(records[1]!.data).toMatchObject({ runId, message: "hello archive", payload: { chunk: 1 } });
    expect(records[2]!.data).toMatchObject({ id: finId, heartbeatRunId: runId });
    expect(records[3]!.data).toMatchObject({ id: stepId, heartbeatRunId: runId, payload: { ok: true } });

    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId))).toHaveLength(0);
    expect(await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId))).toHaveLength(0);
    expect(await db.select().from(heartbeatRunFinalizations).where(eq(heartbeatRunFinalizations.id, finId))).toHaveLength(0);
    expect(await db.select().from(heartbeatRunFinalizationSteps).where(eq(heartbeatRunFinalizationSteps.id, stepId))).toHaveLength(0);

    const [costRow] = await db.select().from(costEvents).where(eq(costEvents.id, costId));
    const [finRow] = await db.select().from(financeEvents).where(eq(financeEvents.id, finEventId));
    const [sessRow] = await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.id, sessionId));
    const [actRow] = await db.select().from(qualityActions).where(eq(qualityActions.id, actionId));
    const [admRow] = await db.select().from(agentQueueAdmissionJobs).where(eq(agentQueueAdmissionJobs.id, jobId));
    expect(costRow).toMatchObject({ id: costId, costCents: 123, heartbeatRunId: null });
    expect(finRow).toMatchObject({ id: finEventId, amountCents: 123, heartbeatRunId: null });
    expect(sessRow).toMatchObject({ id: sessionId, lastRunId: null });
    expect(actRow).toMatchObject({ id: actionId, firstAcceptedRunId: null });
    expect(admRow).toMatchObject({ id: jobId, state: "completed", heartbeatRunId: null });
  });

  it("preserves all ineligible runs and aborts deletion when archive write fails", async () => {
    const recentRunId = await seedRun({ createdAt: RECENT_30D, updatedAt: RECENT_30D });
    const runningRunId = await seedRun({ status: "running" });
    const unsettledRunId = await seedRun({ finalizationVersion: 1, settledAt: null });
    const qualityOccRunId = await seedRun();
    const pendingJobRunId = await seedRun();
    const recentSessionRunId = await seedRun();

    await db.insert(qualityOccurrences).values({
      companyId, reviewItemId, producerRunId: qualityOccRunId, submissionKey: `sub-${qualityOccRunId}`,
      payloadHash: HASH64, sourceBinding: {} as never, occurredAt: OLD_120D,
    });
    await db.insert(agentQueueAdmissionJobs).values({
      companyId, agentId, heartbeatRunId: pendingJobRunId, dedupeKey: `pend-${pendingJobRunId}`, state: "pending",
    });
    await db.insert(agentTaskSessions).values({
      companyId, agentId, adapterType: "codex", taskKey: `recent-${recentSessionRunId}`,
      lastRunId: recentSessionRunId, createdAt: OLD_120D, updatedAt: RECENT_30D,
    });

    const res = await runHeartbeatRunArchiveOnce(db, {
      now: NOW, config: { archiveDir: path.join(tempDir, "ineligible") }, isBackupActive: async () => false,
    });
    expect(res).toMatchObject({ candidateCount: 0, deletedRuns: 0 });
    for (const id of [recentRunId, runningRunId, unsettledRunId, qualityOccRunId, pendingJobRunId, recentSessionRunId]) {
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id))).toHaveLength(1);
    }

    const failRunId = await seedRun();
    await db.insert(heartbeatRunEvents).values({
      companyId, runId: failRunId, agentId, seq: 1, eventType: "stdout", message: "must survive", createdAt: OLD_120D,
    });
    await expect(
      runHeartbeatRunArchiveOnce(db, {
        now: NOW,
        config: { archiveDir: path.join(tempDir, "fail") },
        isBackupActive: async () => false,
        writeArchive: async () => { throw new Error("simulated disk full"); },
      }),
    ).rejects.toThrow("simulated disk full");

    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, failRunId))).toHaveLength(1);
    expect(await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, failRunId))).toHaveLength(1);
  });
});
