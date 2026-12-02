import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  heartbeatRuns,
  issues,
  missions,
  type Db,
} from "@paperclipai/db";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";
import {
  CHECKPOINT_BOOT_RESUME_PER_MIN,
  CHECKPOINT_MAX_STEP_ATTEMPTS,
  CHECKPOINT_PAUSE_TTL_HOURS,
  checkpointRunBlocksWakeup,
  checkpointScopeFrom,
  isCheckpointModelEnabledForMission,
} from "../services/workflow/checkpoint-model-flag.js";
import {
  promoteQueuedWakeupRequestsForAgent,
  type HeartbeatFollowupQueueDeps,
} from "../services/heartbeat-followup-queue.js";
import { enrichWakeContextSnapshot } from "../services/heartbeat-wake-context.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";

const DEFERRED_KEY = "deferredWakeContext";
let db!: Db;
let opened!: Awaited<ReturnType<typeof terminalDatabase>>;

beforeAll(async () => {
  opened = await terminalDatabase();
  db = opened.db;
}, 60_000);

afterAll(async () => {
  await opened?.close();
});

beforeEach(() => {
  vi.unstubAllEnvs();
});

function clearCheckpointEnv() {
  vi.unstubAllEnvs();
}

describe("P0-44 checkpoint model flag", () => {
  it("is OFF by default and exposes the configured outer fuse defaults", () => {
    clearCheckpointEnv();
    expect(isCheckpointModelEnabledForMission(randomUUID())).toBe(false);
    expect(isCheckpointModelEnabledForMission(null)).toBe(false);
    expect(CHECKPOINT_MAX_STEP_ATTEMPTS).toBe(5);
    expect(CHECKPOINT_PAUSE_TTL_HOURS).toBe(72);
    expect(CHECKPOINT_BOOT_RESUME_PER_MIN).toBe(3);
  });

  it("enables only normalized canary mission IDs while the global flag is absent", () => {
    const canary = randomUUID();
    const other = randomUUID();
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", ` ${canary.toUpperCase()} , ${randomUUID()} `);
    expect(isCheckpointModelEnabledForMission(` ${canary} `)).toBe(true);
    expect(isCheckpointModelEnabledForMission(canary.toUpperCase())).toBe(true);
    expect(isCheckpointModelEnabledForMission(other)).toBe(false);
    expect(isCheckpointModelEnabledForMission(null)).toBe(false);
  });

  it("enables every mission when the global flag is 1 or true", () => {
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_ENABLED", "true");
    expect(isCheckpointModelEnabledForMission(randomUUID())).toBe(true);
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_ENABLED", "1");
    expect(isCheckpointModelEnabledForMission(randomUUID())).toBe(true);
  });

  it("keeps unknown or incomparable scope fail-closed and allows comparable different scopes", () => {
    const issueA = randomUUID();
    const issueB = randomUUID();
    const wake = checkpointScopeFrom({ issueId: issueA });
    expect(checkpointRunBlocksWakeup(wake, checkpointScopeFrom({ issueId: issueA }))).toBe(true);
    expect(checkpointRunBlocksWakeup(wake, checkpointScopeFrom({ issueId: issueB }))).toBe(false);
    expect(checkpointRunBlocksWakeup(wake, checkpointScopeFrom({}))).toBe(true);
    expect(checkpointRunBlocksWakeup(checkpointScopeFrom({ stepId: "collect" }), checkpointScopeFrom({ issueId: issueB }))).toBe(true);
  });
});

type ScopeInput = { issueId: string; workflowStepRunId: string; stepId: string };

async function seedMissionWorld() {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: `P044 ${companyId.slice(0, 8)}`,
    issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
    status: "active",
    requireBoardApprovalForNewAgents: false,
  });
  const [agent] = await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "P044 worker",
    role: "engineer",
    status: "active",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  }).returning();
  await db.insert(missions).values({
    id: missionId,
    companyId,
    ownerAgentId: agentId,
    title: "P044 canary mission",
    status: "active",
  });
  const makeIssue = async (title: string) => (await db.insert(issues).values({
    id: randomUUID(),
    companyId,
    missionId,
    title,
    status: "todo",
    assigneeAgentId: agentId,
    originKind: "workflow_execution",
  }).returning())[0]!;
  const issueA = await makeIssue("step A");
  const issueB = await makeIssue("step B");
  return { companyId, agentId, missionId, agent, issueA, issueB };
}

async function insertActiveRun(world: Awaited<ReturnType<typeof seedMissionWorld>>, scope: ScopeInput) {
  const runId = randomUUID();
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId: world.companyId,
    agentId: world.agentId,
    issueId: scope.issueId,
    workflowStepRunId: scope.workflowStepRunId,
    invocationSource: "automation",
    triggerDetail: "system",
    status: "running",
    contextSnapshot: {
      missionId: world.missionId,
      issueId: scope.issueId,
      workflowStepRunId: scope.workflowStepRunId,
      stepId: scope.stepId,
      wakeReason: "workflow_step_runnable",
      source: "workflow.resume",
    },
  });
  return runId;
}

async function insertQueuedWake(world: Awaited<ReturnType<typeof seedMissionWorld>>, scope: ScopeInput) {
  const wakeId = randomUUID();
  const contextSnapshot = {
    missionId: world.missionId,
    issueId: scope.issueId,
    workflowStepRunId: scope.workflowStepRunId,
    stepId: scope.stepId,
    wakeReason: "workflow_step_runnable",
    source: "workflow.resume",
  };
  await db.insert(agentWakeupRequests).values({
    id: wakeId,
    companyId: world.companyId,
    agentId: world.agentId,
    source: "automation",
    triggerDetail: "system",
    reason: "workflow_step_runnable",
    payload: {
      kind: "workflow_resume",
      mutation: "workflow_resume",
      missionId: world.missionId,
      issueId: scope.issueId,
      workflowStepRunId: scope.workflowStepRunId,
      stepId: scope.stepId,
      [DEFERRED_KEY]: contextSnapshot,
    },
    status: "queued",
    requestKind: "workflow_resume",
    issueId: scope.issueId,
    missionId: world.missionId,
    workflowStepRunId: scope.workflowStepRunId,
    requestedByActorType: "system",
  });
  return wakeId;
}

function makeQueueDeps() {
  const promote = vi.fn(async () => ({ id: randomUUID() }) as never);
  const deps = {
    db,
    deferredWakeContextKey: DEFERRED_KEY,
    promotedRejectIssueStatuses: new Set(["done", "cancelled"]),
    enrichWakeContextSnapshot,
    isWorkflowStepResumeWake,
    getInvocationBlock: async () => null,
    promote,
  } as unknown as HeartbeatFollowupQueueDeps;
  return { deps, promote };
}

async function readWake(wakeId: string) {
  return db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)).then((rows) => rows[0] ?? null);
}

async function promotionScenario(options: { canaryEnv?: string; canary?: boolean; sameScope: boolean }) {
  const world = await seedMissionWorld();
  const stepRunA = randomUUID();
  const stepRunB = randomUUID();
  const activeScope = { issueId: world.issueA.id, workflowStepRunId: stepRunA, stepId: "collect" };
  const wakeScope = options.sameScope
    ? activeScope
    : { issueId: world.issueB.id, workflowStepRunId: stepRunB, stepId: "report" };
  await insertActiveRun(world, activeScope);
  const wakeId = await insertQueuedWake(world, wakeScope);
  if (options.canary) vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", world.missionId);
  else if (options.canaryEnv) vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", options.canaryEnv);
  const { deps, promote } = makeQueueDeps();
  const promoted = await promoteQueuedWakeupRequestsForAgent(deps, world.agent, 1);
  return { world, wakeId, promote, promoted };
}

describe("P0-44 contract 4 step/issue wakeup dedup", () => {
  it("flag OFF preserves mission-wide dedup even for a different issue/step", async () => {
    const scenario = await promotionScenario({ sameScope: false });
    expect(scenario.promote).not.toHaveBeenCalled();
    expect(scenario.promoted).toHaveLength(0);
    expect(await readWake(scenario.wakeId)).toMatchObject({ status: "queued", runId: null, coalescedCount: 1 });
  });

  it("flag ON in the canary mission promotes a different issue/step in the same mission", async () => {
    const scenario = await promotionScenario({ sameScope: false, canary: true });
    expect(scenario.promote).toHaveBeenCalledTimes(1);
    expect(scenario.promoted).toHaveLength(1);
    expect(await readWake(scenario.wakeId)).toMatchObject({ status: "queued", runId: null, coalescedCount: 0 });
  });

  it("flag ON still deduplicates the same issue/step", async () => {
    const world = await seedMissionWorld();
    const scope = { issueId: world.issueA.id, workflowStepRunId: randomUUID(), stepId: "collect" };
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", world.missionId);
    await insertActiveRun(world, scope);
    const wakeId = await insertQueuedWake(world, scope);
    const { deps, promote } = makeQueueDeps();
    const promoted = await promoteQueuedWakeupRequestsForAgent(deps, world.agent, 1);
    expect(promote).not.toHaveBeenCalled();
    expect(promoted).toHaveLength(0);
    expect(await readWake(wakeId)).toMatchObject({ status: "queued", runId: null, coalescedCount: 1 });
  });

  it("a non-canary mission remains on mission-wide dedup when another canary is configured", async () => {
    const scenario = await promotionScenario({ sameScope: false, canaryEnv: randomUUID() });
    expect(scenario.promote).not.toHaveBeenCalled();
    expect(scenario.promoted).toHaveLength(0);
    expect(await readWake(scenario.wakeId)).toMatchObject({ status: "queued", runId: null, coalescedCount: 1 });
  });
});
