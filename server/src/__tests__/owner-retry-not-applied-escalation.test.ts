import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  missions,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { missionService } from "../services/missions.js";
import { issueService } from "../services/issues.js";

// apply 트랜잭션 자체는 owner-retry race 스위트가 검증한다 — 여기서는 "적용 실패 시 감시가
//   구조화된 에스컬레이션으로 연결하는가"만 고립 검증하기 위해 영구 거부를 강제한다.
vi.mock("../services/missions/owner-retry-apply.js", async (importActual) => {
  const actual = await importActual<typeof import("../services/missions/owner-retry-apply.js")>();
  return {
    ...actual,
    applyAutomaticOwnerRetryIfClear: async () => ({ kind: "not_applied", reason: "source_not_retryable" }),
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip owner retry not-applied escalation: ${support.reason ?? "unsupported"}`);

type Base = { companyId: string; ownerAgentId: string; workerAgentId: string; missionId: string };

async function seedBase(db: ReturnType<typeof createDb>, name: string): Promise<Base> {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const workerAgentId = randomUUID();
  const missionId = randomUUID();
  await db.insert(companies).values({ id: companyId, name, status: "active" });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: "Mission Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: workerAgentId, companyId, name: "Worker Agent", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${name} mission`, status: "active" });
  return { companyId, ownerAgentId, workerAgentId, missionId };
}

async function seedOwnerAction(db: ReturnType<typeof createDb>, base: Base, sourceStatus: string) {
  const svc = missionService(db);
  const source = await issueService(db).create(base.companyId, {
    assigneeAgentId: base.workerAgentId,
    missionId: base.missionId,
    originKind: "workflow_execution",
    status: sourceStatus,
    title: `Source ${sourceStatus}`,
  });
  await svc.runMainExecutorSupervision({ missionId: base.missionId, staleAfterMinutes: 1, now: new Date() });
  const ownerAction = await issueService(db).create(base.companyId, {
    assigneeAgentId: base.ownerAgentId,
    missionId: base.missionId,
    originKind: "mission_main_executor_unblock",
    originId: source.id,
    status: "todo",
    title: "Owner recovery action",
  });
  await db.update(issues).set({ createdAt: new Date(Date.now() - 40 * 60 * 1000) })
    .where(eq(issues.id, ownerAction.id));
  return { source, ownerAction };
}

function supervise(db: ReturnType<typeof createDb>, missionId: string, now = new Date()) {
  return missionService(db).runMainExecutorSupervision({
    missionId,
    staleAfterMinutes: 1,
    now,
    applyOwnerDecisionActions: true,
    dispatchOwnerDecisionWakeups: false,
  });
}

async function escalationRows(db: ReturnType<typeof createDb>, companyId: string) {
  return db.select({
    id: workflowTransitionEvents.id,
    reason: workflowTransitionEvents.reason,
    reasonCode: workflowTransitionEvents.reasonCode,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation"),
  ));
}

async function pendingHumanCards(db: ReturnType<typeof createDb>, companyId: string) {
  return db.select({
    id: operatorDecisions.id,
    status: operatorDecisions.status,
    sourceId: operatorDecisions.sourceId,
  }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, companyId),
    eq(operatorDecisions.sourceType, "mission_owner_human_input"),
  ));
}

async function notAppliedRows(db: ReturnType<typeof createDb>, companyId: string) {
  return db.select({
    reason: workflowTransitionEvents.reason,
    reasonCode: workflowTransitionEvents.reasonCode,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.eventType, "mission_owner_decision_not_applied"),
  ));
}

describeEP("owner retry not-applied escalation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("owner-retry-not-applied-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(operatorDecisions);
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(workflowTransitionEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("escalates an in_progress grace-default source once, with the exact retry refusal and source state", async () => {
    const base = await seedBase(db, "In Progress Retry Co");
    const { source } = await seedOwnerAction(db, base, "in_progress");

    const first = await supervise(db, base.missionId);
    expect(first.findings.join("\n")).not.toContain("owner_action_grace_default_retry");

    const cards = await pendingHumanCards(db, base.companyId);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: "pending" });
    const escalations = await escalationRows(db, base.companyId);
    expect(escalations).toHaveLength(1);
    expect(cards[0]!.sourceId).toBe(escalations[0]!.id);
    expect(escalations[0]!.reason).toContain("canonical source issue is status=in_progress");
    expect(escalations[0]!.reason).toContain("sourceStatus=in_progress");
    expect(await notAppliedRows(db, base.companyId)).toEqual([
      expect.objectContaining({ reasonCode: "source_not_retryable" }),
    ]);
    expect(await db.select({ status: issues.status }).from(issues).where(eq(issues.id, source.id)))
      .toEqual([{ status: "in_progress" }]);
    expect(await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, base.companyId),
      eq(workflowTransitionEvents.eventType, "mission_owner_retry_apply"),
    ))).toHaveLength(0);

    await supervise(db, base.missionId, new Date(Date.now() + 60_000));
    expect(await pendingHumanCards(db, base.companyId)).toHaveLength(1);
    expect(await escalationRows(db, base.companyId)).toHaveLength(1);
  });

  it("turns an automatic apply rejection into a card carrying the exact apply error", async () => {
    const base = await seedBase(db, "Apply Rejection Co");
    const svc = missionService(db);
    await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "blocked", title: "Blocked apply source",
    });
    await svc.runMainExecutorSupervision({ missionId: base.missionId, staleAfterMinutes: 1, now: new Date() });
    const [ownerAction] = await db.select().from(issues).where(and(
      eq(issues.companyId, base.companyId), eq(issues.missionId, base.missionId),
      eq(issues.originKind, "mission_main_executor_unblock")));
    expect(ownerAction).toBeTruthy();
    await db.update(issues).set({ createdAt: new Date(Date.now() - 40 * 60 * 1000) })
      .where(eq(issues.id, ownerAction!.id));

    const result = await supervise(db, base.missionId);
    expect(result.findings.join("\n")).toContain("owner_action_grace_default_retry");

    const cards = await pendingHumanCards(db, base.companyId);
    expect(cards).toHaveLength(1);
    const escalations = await escalationRows(db, base.companyId);
    expect(escalations).toHaveLength(1);
    expect(cards[0]!.sourceId).toBe(escalations[0]!.id);
    expect(escalations[0]!.reason).toContain("source_not_retryable");
    expect(escalations[0]!.reason).toContain("sourceStatus=blocked");
    expect((await notAppliedRows(db, base.companyId)).some((row) => row.reason?.includes("source_not_retryable"))).toBe(true);
  });
});
