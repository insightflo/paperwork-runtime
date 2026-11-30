import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  issues,
  missionPlanArtifacts,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanMissionServiceFixture } from "./helpers/mission-service-cleanup-fixture.js";
import { issueService } from "../services/issues.js";
import { missionService } from "../services/missions.js";
import { listMissionExecutionSourceSnapshots } from "../services/missions/mission-execution-sources.js";
import {
  buildMissionTerminalCloseoutFingerprint,
  buildMissionTerminalCloseoutWakeKey,
  missionTerminalCloseoutFingerprintHash,
  skipWakeupWhenMissionBlocksWork,
} from "../services/missions/mission-wake-guards.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEP = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping terminal closeout wake guard tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

async function seedCloseoutFixture(db: ReturnType<typeof createDb>) {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const workerAgentId = randomUUID();
  const missionId = randomUUID();
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  const completedAt = new Date("2026-08-15T14:40:52.000Z");

  await db.insert(companies).values({
    id: companyId,
    name: "Closeout Guard Company",
    issuePrefix: `CG${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: "Mission Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: workerAgentId, companyId, name: "Worker Agent", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({
    id: missionId,
    companyId,
    ownerAgentId,
    title: "Closeout guard mission",
    status: "active",
    startedAt: new Date("2026-08-14T08:00:00.000Z"),
  });
  await db.insert(workflowDefinitions).values({
    id: workflowId,
    companyId,
    name: "closeout-guard",
    stepsJson: [{ id: "produce", name: "Produce report", agentId: workerAgentId, dependencies: [] }],
  });
  await db.insert(workflowRuns).values({
    id: workflowRunId,
    workflowId,
    companyId,
    missionId,
    triggeredBy: "system",
    status: "completed",
    startedAt: new Date("2026-08-14T08:00:00.000Z"),
    completedAt,
  });
  const producerIssue = await issueService(db).create(companyId, {
    assigneeAgentId: workerAgentId,
    missionId,
    originKind: "workflow_execution",
    originId: workflowRunId,
    originRunId: workflowRunId,
    status: "done",
    title: "Produce report",
  });
  await db.update(issues).set({ completedAt }).where(eq(issues.id, producerIssue.id));
  await db.insert(workflowStepRuns).values({
    workflowRunId,
    stepId: "produce",
    issueId: producerIssue.id,
    status: "completed",
    startedAt: new Date("2026-08-14T08:00:00.000Z"),
    completedAt,
  });
  await issueService(db).create(companyId, {
    assigneeAgentId: ownerAgentId,
    missionId,
    originKind: "mission_main_executor_oversight",
    status: "todo",
    title: "[OVERSIGHT] closeout-guard",
  });
  await issueService(db).create(companyId, {
    assigneeAgentId: workerAgentId,
    missionId,
    originKind: "workflow_execution",
    originId: workflowRunId,
    originRunId: workflowRunId,
    status: "todo",
    title: "Residual open work",
  });
  await db.insert(missionPlanArtifacts).values({
    companyId,
    missionId,
    revision: 1,
    status: "active",
    ownerAgentId,
    missionGoal: "Closeout guard plan",
    refs: { executionUnits: [{ sourceRef: { type: "native_workflow_run", id: workflowRunId }, status: "running" }] },
    assumptions: [],
    requiredInputs: [],
    successCriteria: [],
    risks: [],
    steps: [],
  });
  return { companyId, ownerAgentId, workerAgentId, missionId, workflowId, workflowRunId };
}

describeEP("mission terminal closeout wake guard", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-closeout-guard-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await cleanMissionServiceFixture(db);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("wakes once for an unchanged fingerprint and wakes again after a structured state change", async () => {
    const fixture = await seedCloseoutFixture(db);
    const onMissionTerminalRunCloseoutWakeRequested = vi.fn();
    const svc = missionService(db, { onMissionTerminalRunCloseoutWakeRequested });
    const input = {
      missionId: fixture.missionId,
      staleAfterMinutes: 1,
      now: new Date("2026-08-15T14:50:00.000Z"),
      applySafeActions: true,
      applyOwnerDecisionActions: true,
      dispatchOwnerDecisionWakeups: true,
    };

    const first = await svc.runMainExecutorSupervision(input);
    expect(first.findings.join("\n")).toContain("workflow_run_terminal_closeout_wake_requested");
    expect(onMissionTerminalRunCloseoutWakeRequested).toHaveBeenCalledTimes(1);
    const firstKey = onMissionTerminalRunCloseoutWakeRequested.mock.calls[0]![0].idempotencyKey as string;
    expect(firstKey).toContain(`mission-terminal-closeout:${fixture.missionId}:${fixture.workflowRunId}:`);

    const second = await svc.runMainExecutorSupervision({ ...input, now: new Date("2026-08-15T14:55:00.000Z") });
    expect(second.findings.join("\n")).not.toContain("workflow_run_terminal_closeout_wake_requested");
    expect(onMissionTerminalRunCloseoutWakeRequested).toHaveBeenCalledTimes(1);

    await db.insert(workflowRuns).values({
      id: randomUUID(),
      workflowId: fixture.workflowId,
      companyId: fixture.companyId,
      missionId: fixture.missionId,
      triggeredBy: "system",
      status: "running",
      startedAt: new Date("2026-08-15T14:56:00.000Z"),
    });
    const third = await svc.runMainExecutorSupervision({ ...input, now: new Date("2026-08-15T15:00:00.000Z") });
    expect(third.findings.join("\n")).toContain("workflow_run_terminal_closeout_wake_requested");
    expect(onMissionTerminalRunCloseoutWakeRequested).toHaveBeenCalledTimes(2);
    const changedKey = onMissionTerminalRunCloseoutWakeRequested.mock.calls[1]![0].idempotencyKey as string;
    expect(changedKey).not.toBe(firstKey);
  });

  it("suppresses the first duplicate while the same closeout wake is already in flight", async () => {
    const fixture = await seedCloseoutFixture(db);
    const snapshots = await listMissionExecutionSourceSnapshots(db, {
      companyId: fixture.companyId,
      missionIds: [fixture.missionId],
    });
    const executionUnits = snapshots[fixture.missionId]?.units ?? [];
    const fingerprint = buildMissionTerminalCloseoutFingerprint({
      missionId: fixture.missionId,
      planId: (await db.select({ id: missionPlanArtifacts.id }).from(missionPlanArtifacts)
        .where(eq(missionPlanArtifacts.missionId, fixture.missionId)).then((rows) => rows[0]!.id)),
      terminalRunId: fixture.workflowRunId,
      terminalRunStatus: "completed",
      executionUnits,
    });
    const idempotencyKey = buildMissionTerminalCloseoutWakeKey({
      missionId: fixture.missionId,
      terminalRunId: fixture.workflowRunId,
      fingerprintHash: missionTerminalCloseoutFingerprintHash(fingerprint),
      sequence: 1,
    });
    await db.insert(agentWakeupRequests).values({
      companyId: fixture.companyId,
      agentId: fixture.ownerAgentId,
      missionId: fixture.missionId,
      source: "assignment",
      triggerDetail: "system",
      reason: "mission_terminal_run_closeout",
      status: "queued",
      idempotencyKey,
      payload: { missionId: fixture.missionId, mutation: "mission_terminal_run_closeout" },
    });

    const onMissionTerminalRunCloseoutWakeRequested = vi.fn();
    const svc = missionService(db, { onMissionTerminalRunCloseoutWakeRequested });
    const result = await svc.runMainExecutorSupervision({
      missionId: fixture.missionId,
      staleAfterMinutes: 1,
      now: new Date("2026-08-15T14:50:00.000Z"),
      applySafeActions: true,
      applyOwnerDecisionActions: true,
      dispatchOwnerDecisionWakeups: true,
    });

    expect(result.findings.join("\n")).not.toContain("workflow_run_terminal_closeout_wake_requested");
    expect(onMissionTerminalRunCloseoutWakeRequested).not.toHaveBeenCalled();
  });
});

describe("mission terminal wake admission guard", () => {
  it("skips completed, cancelled and paused mission wake callbacks while allowing active missions", () => {
    const handler = vi.fn((input: { mission: { status: string } }) => input.mission.status);
    const wrapped = skipWakeupWhenMissionBlocksWork(handler)!;

    expect(wrapped({ mission: { status: "completed" } })).toBeNull();
    expect(wrapped({ mission: { status: "cancelled" } })).toBeNull();
    expect(wrapped({ mission: { status: "paused" } })).toBeNull();
    expect(handler).not.toHaveBeenCalled();

    expect(wrapped({ mission: { status: "active" } })).toBe("active");
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
