import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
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

const completed = { exitCode: 0, signal: null, timedOut: false, usage: null, provider: "test", model: "test", resultJson: null, runtimeServices: [] };

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let root: string;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("heartbeat-p019-afr-");
  db = createDb(temp.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "heartbeat-p019-afr-"));
  vi.stubEnv("PAPERCLIP_HOME", root);
  vi.stubEnv("PAPERCLIP_STORAGE_PROVIDER", "local_disk");
  vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(root, "storage"));
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "11".repeat(32));
}, 60_000);
beforeEach(() => { adapter.mockReset().mockResolvedValue(completed); });
afterAll(async () => {
  await waitForHeartbeatExecutionsToDrain(db, 20_000).catch(() => undefined);
  await db?.$client.end();
  await temp?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
}, 60_000);

function invocationRunIds() {
  return adapter.mock.calls.map(([ctx]) => (ctx as AdapterExecutionContext).runId);
}

it("claims and starts a verified adapter_failed_retry closeout child exactly once", async () => {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const workflowRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P0-19 afr", issuePrefix: randomUUID(), status: "active" });
  await db.insert(agents).values({
    id: agentId, companyId, name: "P0-19 afr agent", status: "idle", adapterType: "codex_local",
    adapterConfig: { cwd: root, promptTemplate: "P0-19 afr" },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 5, sessionCompaction: { maxRawInputTokens: 0 } } },
    permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "P0-19 afr mission", status: "active" });
  const workflowDefinitionId = randomUUID();
  await db.insert(workflowDefinitions).values({ id: workflowDefinitionId, companyId, name: "P0-19 afr workflow", status: "active", stepsJson: [] });
  await db.insert(workflowRuns).values({
    id: workflowRunId, workflowId: workflowDefinitionId, companyId, missionId,
    status: "failed", triggeredBy: "test", startedAt: new Date(Date.now() - 7_300_000), completedAt: new Date(Date.now() - 6_900_000),
  });
  const issue = (await db.insert(issues).values({
    companyId, missionId, title: "retry target", status: "in_progress", assigneeAgentId: agentId,
    originKind: "mission_main_executor_oversight",
  }).returning())[0]!;
  const stepRunId = randomUUID();
  await db.insert(workflowStepRuns).values({
    id: stepRunId, workflowRunId, stepId: "research", issueId: issue.id, status: "failed",
    executionGeneration: 1, dispatchAuthorityKind: "workflow",
    startedAt: new Date(Date.now() - 7_250_000), completedAt: new Date(Date.now() - 6_950_000),
  });
  const parentRunId = randomUUID();
  await db.insert(heartbeatRuns).values({
    id: parentRunId, companyId, agentId, issueId: issue.id, invocationSource: "assignment", triggerDetail: "system",
    status: "failed", errorCode: "turn_budget_exceeded", finalizationVersion: 1, settledAt: new Date(Date.now() - 6_999_000),
    startedAt: new Date(Date.now() - 7_200_000), finishedAt: new Date(Date.now() - 7_000_000),
    contextSnapshot: {
      issueId: issue.id, missionId, workflowRunId,
      wakeReason: "mission_terminal_run_closeout", source: "mission_supervision_closeout",
    },
  });
  const wakeId = randomUUID();
  const retryRunId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: wakeId, companyId, agentId, source: "automation", triggerDetail: "system",
    reason: "adapter_failed_retry", payload: { issueId: issue.id, retryOfRunId: parentRunId },
    status: "queued", runId: retryRunId, requestKind: "adapter_failed_retry",
    issueId: issue.id, missionId, workflowRunId, requestedByActorType: "system",
  });
  await db.insert(heartbeatRuns).values({
    id: retryRunId, companyId, agentId, issueId: issue.id, invocationSource: "automation", triggerDetail: "system",
    status: "queued", wakeupRequestId: wakeId, retryOfRunId: parentRunId, processLossRetryCount: 1,
    contextSnapshot: {
      issueId: issue.id, missionId, retryOfRunId: parentRunId, workflowRunId,
      wakeReason: "adapter_failed_retry", wakeSource: "assignment", wakeTriggerDetail: "system",
      source: "mission_supervision_closeout", state: "FAILURE_OR_RECOVERY_NEEDED",
      runStatus: "failed", reasonCode: "failure_event_present", dispatchGeneration: 10,
    },
  });
  await db.update(issues).set({ executionRunId: retryRunId, checkoutRunId: parentRunId }).where(eq(issues.id, issue.id));

  await heartbeatService(db).resumeQueuedRuns();
  await vi.waitFor(() => {
    expect(invocationRunIds().filter((id) => id === retryRunId)).toHaveLength(1);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const bindings = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, wakeId));
  expect(bindings.map((row) => row.id)).toEqual([retryRunId]);
  expect(bindings.filter((row) => row.startedAt !== null)).toHaveLength(1);
  const descendants = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, parentRunId));
  expect(descendants.map((row) => row.id)).toEqual([retryRunId]);
  expect(invocationRunIds().filter((id) => id === retryRunId)).toHaveLength(1);
}, 20_000);
