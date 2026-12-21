import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, instanceSettings, type Db } from "@paperwork/db";
import { heartbeatService } from "../services/heartbeat.js";
import { PAUSE_CONTROL_COLUMNS, pauseControlSchema, type PauseControl } from "../services/heartbeat-pause-contract.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: Db, temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("heartbeat-pause-archive-compat-");
  db = createDb(temp.connectionString);
  await db.insert(instanceSettings).values({ singletonKey: "default",
    experimental: { enableHeartbeatFinalizationV1: false } });
}, 60_000);
afterAll(async () => {
  await db?.$client.end(); await temp?.cleanup();
}, 60_000);

function controlRow(p: PauseControl) {
  const identity = p.kind === "receipt" ? p.identity : null;
  return { ...PAUSE_CONTROL_COLUMNS, id: p.id, companyId: p.companyId, agentId: p.agentId,
    payload: p, runId: null, issueId: identity?.issueId ?? null, missionId: identity?.missionId ?? null,
    workflowRunId: identity?.workflow?.runId ?? null, workflowStepRunId: identity?.workflow?.stepRunId ?? null,
    workflowExecutionGeneration: identity?.workflow?.executionGeneration ?? null };
}

type SeedMode = "invalidated" | "delivered" | "pending" | "pending-missing-ancestor";
async function seedArchivedPauseReceipt(mode: SeedMode) {
  const delivered = mode === "delivered", invalidated = mode === "invalidated";
  const companyId = randomUUID(), agentId = randomUUID(), parentRunId = randomUUID();
  const childRunId = randomUUID(), childWakeId = randomUUID();
  const headId = randomUUID(), scopeId = randomUUID(), receiptId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Archive compat", issuePrefix: randomUUID() });
  await db.insert(agents).values({ id: agentId, companyId, name: "Archive worker", status: "idle",
    adapterType: "process", adapterConfig: {} });
  const missingAncestor = mode === "pending-missing-ancestor";
  await db.transaction(async tx => {
    if (missingAncestor) await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.insert(heartbeatRuns).values({ id: parentRunId, companyId, agentId,
      invocationSource: "on_demand", status: "cancelled", finishedAt: new Date(),
      ...(missingAncestor ? { workflowStepRunId: randomUUID(), retryOfRunId: randomUUID() } : {}) });
  });
  if (delivered) {
    await db.insert(agentWakeupRequests).values({ id: childWakeId, companyId, agentId,
      source: "automation", triggerDetail: "system", requestKind: "agent_pause_resume",
      status: "cancelled", runId: childRunId, finishedAt: new Date() });
    await db.insert(heartbeatRuns).values({ id: childRunId, companyId, agentId,
      invocationSource: "automation", triggerDetail: "system", status: "cancelled",
      wakeupRequestId: childWakeId, retryOfRunId: parentRunId, finishedAt: new Date() });
  }
  const identity = {
    companyId, agentId, heartbeatRunId: parentRunId, wakeupRequestId: null,
    issueId: null, missionId: null, workflow: null,
    execution: { scopeKind: null, epoch: null, token: null, retryOfRunId: null,
      processLossRetryCount: 0, ownerId: null, ownerLeaseEpoch: null, ownerLeaseToken: null },
    observedPermissions: {},
  };
  const head = pauseControlSchema.parse({ schemaVersion: 1, kind: "head", id: headId,
    companyId, agentId, scopeId });
  const scope = pauseControlSchema.parse({ schemaVersion: 1, kind: "scope", id: scopeId,
    companyId, agentId, previousScopeId: null, cause: "manual_pause", receiptIds: [receiptId],
    observedAgent: { status: "idle", pausedAt: null, permissions: {} } });
  const receipt = pauseControlSchema.parse({ schemaVersion: 1, kind: "receipt", id: receiptId,
    companyId, agentId, originScopeId: scopeId, ownerScopeId: scopeId, cause: "manual_pause",
    identity, resumeScopeId: scopeId, stopped: null,
    delivery: delivered ? { wakeupRequestId: childWakeId, heartbeatRunId: childRunId } : null,
    invalidated: invalidated ? { cause: "mission_terminal", at: new Date().toISOString() } : null });
  for (const p of [head, scope, receipt]) await db.insert(agentWakeupRequests).values(controlRow(p));
  if (delivered) await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, childRunId));
  if (!missingAncestor) await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, parentRunId));
  return { companyId, agentId, headId, scopeId, receiptId };
}

it("allows pause and resume when an invalidated-only receipt run was archived", async () => {
  const seed = await seedArchivedPauseReceipt("invalidated");
  const agent = await heartbeatService(db).pauseAgent(seed.agentId);
  expect(agent?.status).toBe("paused");
  const resumed = await heartbeatService(db).resumeAgent(seed.agentId);
  expect(resumed?.status).toBe("idle");
}, 30_000);

it("allows pause and resume when a delivered-only receipt and both runs were archived", async () => {
  const seed = await seedArchivedPauseReceipt("delivered");
  const agent = await heartbeatService(db).pauseAgent(seed.agentId);
  expect(agent?.status).toBe("paused");
  const resumed = await heartbeatService(db).resumeAgent(seed.agentId);
  expect(resumed?.status).toBe("idle");
  const rows = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, seed.agentId));
  const controls = rows.filter(row => row.source === PAUSE_CONTROL_COLUMNS.source)
    .map(row => pauseControlSchema.parse(row.payload));
  const head = controls.find(p => p.kind === "head");
  const next = controls.find(p => p.kind === "scope" && p.id === head?.scopeId);
  expect(next).toMatchObject({ previousScopeId: seed.scopeId, receiptIds: [] });
  expect(controls.some(p => p.kind === "scope" && p.id === seed.scopeId
    && p.receiptIds.includes(seed.receiptId))).toBe(true);
}, 30_000);

it("keeps fail-closed 409 when a pending receipt run is missing", async () => {
  const seed = await seedArchivedPauseReceipt("pending");
  await expect(heartbeatService(db).pauseAgent(seed.agentId)).rejects.toMatchObject({ status: 409 });
}, 30_000);

it("keeps fail-closed 409 on resume when a pending receipt's retry ancestor is missing", async () => {
  const seed = await seedArchivedPauseReceipt("pending-missing-ancestor");
  await expect(heartbeatService(db).resumeAgent(seed.agentId)).rejects.toMatchObject({ status: 409 });
}, 30_000);
