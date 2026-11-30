import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperclipai/db";
import type { AdapterExecutionContext } from "../adapters/types.js";
import { heartbeatService } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
  runningProcesses: new Map(),
}));

const completed = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  usage: null,
  provider: "test",
  model: "test",
  resultJson: null,
  runtimeServices: [],
};

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let root: string;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("heartbeat-p019-");
  db = createDb(temp.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "heartbeat-p019-"));
  vi.stubEnv("PAPERCLIP_HOME", root);
  vi.stubEnv("PAPERCLIP_STORAGE_PROVIDER", "local_disk");
  vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(root, "storage"));
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "11".repeat(32));
}, 60_000);

beforeEach(() => {
  adapter.mockReset().mockResolvedValue(completed);
});

afterAll(async () => {
  await waitForHeartbeatExecutionsToDrain(db, 20_000).catch(() => undefined);
  await db?.$client.end();
  await temp?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
}, 60_000);

async function seedQueue(options: { closeoutDiagnostic?: boolean } = {}) {
  const closeoutDiagnostic = options.closeoutDiagnostic !== false;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P0-19 queue drain", issuePrefix: randomUUID(), status: "active" });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "P0-19 agent",
    status: "idle",
    adapterType: "codex_local",
    adapterConfig: { cwd: root, promptTemplate: "P0-19 queue drain" },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 5, sessionCompaction: { maxRawInputTokens: 0 } } },
    permissions: {},
  });
  await db.insert(missions).values({
    id: missionId,
    companyId,
    ownerAgentId: agentId,
    title: "P0-19 mission",
    status: "active",
  });
  const workflowDefinitionId = randomUUID();
  const workflowRunId = randomUUID();
  const stepRunId = randomUUID();
  await db.insert(workflowDefinitions).values({
    id: workflowDefinitionId, companyId, name: "P0-19 workflow", status: "active", stepsJson: [],
  });
  await db.insert(workflowRuns).values({
    id: workflowRunId, workflowId: workflowDefinitionId, companyId, missionId,
    status: "failed", triggeredBy: "test", startedAt: new Date(Date.now() - 7_300_000),
    completedAt: new Date(Date.now() - 6_900_000),
  });

  const makeIssue = async (title: string) => (await db.insert(issues).values({
    companyId,
    missionId,
    title,
    status: title === "retry target" ? "in_progress" : "todo",
    assigneeAgentId: agentId,
    originKind: title === "retry target" ? "mission_main_executor_oversight" : "workflow_execution",
    originRunId: title === "retry target" ? null : workflowRunId,
  }).returning())[0]!;
  const issue1 = await makeIssue("retry target");
  const issue2 = await makeIssue("older unbound W2");
  const issue3 = await makeIssue("older unbound W3");
  await db.insert(workflowStepRuns).values({
    id: stepRunId, workflowRunId, stepId: "research", issueId: issue1.id, status: "failed",
    executionGeneration: 1, dispatchAuthorityKind: "workflow", startedAt: new Date(Date.now() - 7_250_000),
    completedAt: new Date(Date.now() - 6_950_000),
  });

  const parentRunId = randomUUID();
  const parentWakeId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: parentWakeId, companyId, agentId, source: "automation", triggerDetail: "system",
    reason: "mission_terminal_run_closeout",
    payload: {
      issueId: issue1.id, missionId, mutation: "mission_terminal_run_closeout", runStatus: "failed",
      ...(closeoutDiagnostic ? { workflowRunId } : {}),
    },
    status: "failed", runId: parentRunId, requestKind: "mission_terminal_run_closeout", issueId: issue1.id, missionId,
    requestedByActorType: "system", requestedAt: new Date(Date.now() - 7_250_000),
  });
  await db.insert(heartbeatRuns).values({
    id: parentRunId,
    companyId,
    agentId,
    issueId: issue1.id,
    invocationSource: "assignment",
    triggerDetail: "system",
    status: "failed",
    errorCode: "shutdown_interrupted",
    finalizationVersion: 1,
    settledAt: new Date(Date.now() - 6_999_000),
    wakeupRequestId: parentWakeId,
    startedAt: new Date(Date.now() - 7_200_000),
    finishedAt: new Date(Date.now() - 7_000_000),
    contextSnapshot: {
      issueId: issue1.id, missionId,
      ...(closeoutDiagnostic ? { workflowRunId } : {}),
      wakeReason: "mission_terminal_run_closeout",
      source: "mission_supervision_closeout",
    },
  });

  const wake1Id = randomUUID();
  const retryRunId = randomUUID();
  const base = Date.now();
  await db.insert(agentWakeupRequests).values({
    id: wake1Id,
    companyId,
    agentId,
    source: "automation",
    triggerDetail: "system",
    reason: "process_lost_retry",
    payload: { issueId: issue1.id, retryOfRunId: parentRunId },
    status: "queued",
    runId: retryRunId,
    requestKind: "process_lost_retry",
    issueId: issue1.id,
    missionId,
    workflowRunId,
    requestedByActorType: "system",
    requestedAt: new Date(base - 3_000),
  });
  await db.insert(heartbeatRuns).values({
    id: retryRunId,
    companyId,
    agentId,
    issueId: issue1.id,
    invocationSource: "automation",
    triggerDetail: "system",
    status: "queued",
    wakeupRequestId: wake1Id,
    retryOfRunId: parentRunId,
    processLossRetryCount: 1,
    contextSnapshot: {
      issueId: issue1.id,
      missionId,
      retryOfRunId: parentRunId,
      workflowRunId,
      wakeReason: "process_lost_retry",
      wakeSource: "assignment",
      wakeTriggerDetail: "system",
      source: "mission_supervision_closeout",
      state: "FAILURE_OR_RECOVERY_NEEDED",
      runStatus: "failed",
      reasonCode: "failure_event_present",
      dispatchGeneration: 10,
    },
    createdAt: new Date(base - 3_000),
    updatedAt: new Date(base - 3_000),
  });

  await db.update(issues).set({ executionRunId: retryRunId, checkoutRunId: parentRunId }).where(eq(issues.id, issue1.id));

  const unbound = async (id: string, issueId: string, offset: number) => db.insert(agentWakeupRequests).values({
    id,
    companyId,
    agentId,
    source: "assignment",
    triggerDetail: "system",
    reason: "issue_assigned",
    payload: { issueId, missionId },
    status: "queued",
    requestKind: "issue_assigned",
    issueId,
    missionId,
    requestedAt: new Date(base - offset),
  });
  const wake2Id = randomUUID();
  const wake3Id = randomUUID();
  await unbound(wake2Id, issue2.id, 20_000);
  await unbound(wake3Id, issue3.id, 10_000);
  return { companyId, agentId, missionId, issue1, issue2, issue3, parentRunId, wake1Id, retryRunId, wake2Id, wake3Id };
}

async function runRow(id: string) {
  return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0] ?? null;
}
async function wakeRow(id: string) {
  return (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0] ?? null;
}

function invocationRunIds() {
  return adapter.mock.calls.map(([ctx]) => (ctx as AdapterExecutionContext).runId);
}

it("automatic untargeted drain orders the bound retry before older unbound wakes", async () => {
  const world = await seedQueue();
  let releaseW1!: () => void;
  const w1Gate = new Promise<typeof completed>((resolve) => {
    releaseW1 = () => resolve(completed);
  });
  adapter.mockImplementation((ctx: AdapterExecutionContext) =>
    ctx.runId === world.retryRunId ? w1Gate : Promise.resolve(completed));

  await heartbeatService(db).resumeQueuedRuns();
  await vi.waitFor(() => {
    expect(invocationRunIds().filter((id) => id === world.retryRunId)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  const runningW1 = await runRow(world.retryRunId);
  if (!runningW1 || runningW1.status !== "running") throw new Error("W1 did not reach running before the adapter hold");

  await heartbeatService(db).resumeQueuedRuns();
  const heldW2 = await wakeRow(world.wake2Id);
  const heldW3 = await wakeRow(world.wake3Id);
  if (!heldW2 || !heldW3) throw new Error("competing drain lost an unbound wake row");
  expect(heldW2.runId).toBeNull();
  expect(heldW3.runId).toBeNull();

  releaseW1();
  await vi.waitFor(async () => {
    const wake2 = await wakeRow(world.wake2Id);
    if (!wake2) throw new Error("W2 wake row missing");
    if (!wake2.runId) throw new Error("W2 is still unbound");
    const bindings = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, world.wake2Id));
    if (bindings.length !== 1) throw new Error(`W2 binding count is ${bindings.length}`);
    if (!bindings[0]!.startedAt) throw new Error("W2 is bound but not started");
    if (invocationRunIds().filter((id) => id === wake2.runId).length !== 1) {
      throw new Error("W2 adapter invocation count is not one");
    }
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);

  const retryBindings = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, world.wake1Id));
  const retryDescendants = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, world.parentRunId));
  expect(retryBindings.map((row) => row.id)).toEqual([world.retryRunId]);
  expect(retryDescendants.map((row) => row.id)).toEqual([world.retryRunId]);
  expect(retryBindings.filter((row) => row.startedAt !== null)).toHaveLength(1);
  expect(invocationRunIds().filter((id) => id === world.retryRunId)).toHaveLength(1);

  const wake2 = await wakeRow(world.wake2Id);
  if (!wake2) throw new Error("W2 wake row missing after drain");
  if (!wake2.runId) throw new Error("W2 missing after drain");
  const promotedBindings = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, world.wake2Id));
  expect(promotedBindings.map((row) => row.id)).toEqual([wake2.runId]);
  expect(promotedBindings.map((row) => row.startedAt !== null)).toEqual([true]);
  expect(invocationRunIds().filter((id) => id === wake2.runId)).toHaveLength(1);
}, 20_000);

it("keeps an issue-derived workflowRunId fail-closed without closeout diagnostic lineage", async () => {
  const world = await seedQueue({ closeoutDiagnostic: false });
  await heartbeatService(db).resumeQueuedRuns();
  const retry = await runRow(world.retryRunId);
  expect(retry?.status).toBe("queued");
  expect(invocationRunIds()).not.toContain(world.retryRunId);
  const wake2 = await wakeRow(world.wake2Id);
  expect(wake2?.runId).toBeNull();
}, 20_000);
