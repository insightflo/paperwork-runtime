// server/src/__tests__/helpers/promoted-step-fixture.ts
//
// [purpose] S1-10 검증용 공용 fixture. 대기(queued/deferred) 웨이크가 run 으로 승격될 때
//   workflow step 이 pending → running 으로 옮는지 확인하는 두 통합 스위트
//   (heartbeat-promoted-step-running / heartbeat-promoted-step-settle)가 공유한다.
//   실제 승격 함수·실제 wake 삽입 경로(insertWorkflowWakeRequest)만 쓰고 모킹이 없다.
import { randomUUID } from "node:crypto";
import os from "node:os";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, instanceSettings, issues,
  missions, workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";
import { budgetService } from "../../services/budgets.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "../../services/heartbeat.js";
import {
  promoteQueuedWakeupRequest, type HeartbeatFollowupPromotionDeps, type QueuedWakeupPromotionInput,
} from "../../services/heartbeat-followup-promotion.js";
import { ISSUE_RUN_START_STATUSES, PROMOTED_REJECT_ISSUE_STATUSES } from "../../services/heartbeat-queue-lifecycle.js";
import type { HeartbeatFollowupQueueDeps } from "../../services/heartbeat-followup-queue.js";
import { isWorkflowStepResumeWake } from "../../services/heartbeat-workflow-resume-wake.js";
import { insertWorkflowWakeRequest } from "../../services/heartbeat-workflow-wake.js";
import type { WorkflowStep } from "../../services/workflow/dag-engine.js";

type WakeRow = typeof agentWakeupRequests.$inferSelect;

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("s1-10-promoted-step-");
  const url = new URL(temp.connectionString);
  if (url.hostname !== "127.0.0.1" || ["54329", "5432", "55439"].includes(url.port)) throw new Error("unsafe test DB");
  db = createDb(temp.connectionString);
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
}, 60_000);

export const database = (): Db => db;

/** Canonical system workflow-step wake identity, same shape the engine issues. */
export const CANON = {
  source: "assignment", triggerDetail: "system", reason: "workflow_step_runnable",
  requestKind: "workflow_resume", requestedByActorType: "system",
} as const;

export async function seedStepWorld(opts: {
  stepStatus?: string; stepGeneration?: number; iterationIndex?: number; retryCount?: number;
  stepMetadata?: Record<string, unknown>; stepCompletedAt?: Date | null;
} = {}) {
  const [company] = await db.insert(companies).values({
    name: `s110-${randomUUID().slice(0, 6)}`, issuePrefix: `S${randomUUID().slice(0, 5)}`,
  }).returning();
  const [agent] = await db.insert(agents).values({
    companyId: company.id, name: "writer", status: "active", role: "engineer",
    adapterType: "pi_local", adapterConfig: { cwd: os.tmpdir() }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
  }).returning();
  const [mission] = await db.insert(missions).values({
    companyId: company.id, ownerAgentId: agent.id, title: "m", status: "active",
  }).returning();
  const step: WorkflowStep = { id: "action-4", name: "Action 4", type: "agent", agentId: agent.id, dependencies: [] };
  const [definition] = await db.insert(workflowDefinitions).values({
    companyId: company.id, name: "dynamic-plan", executionMode: "dynamic_owner_plan", stepsJson: [step],
  }).returning();
  const [run] = await db.insert(workflowRuns).values({
    companyId: company.id, workflowId: definition.id, missionId: mission.id,
    status: "running", triggeredBy: "test", startedAt: new Date(), metadata: {},
  }).returning();
  const [issue] = await db.insert(issues).values({
    companyId: company.id, missionId: mission.id, identifier: `S-${randomUUID().slice(0, 6)}`, title: "Action 4",
    status: "todo", priority: "medium", assigneeAgentId: agent.id,
    createdByAgentId: agent.id, originKind: "workflow_execution", originRunId: run.id,
  }).returning();
  const [stepRun] = await db.insert(workflowStepRuns).values({
    workflowRunId: run.id, stepId: step.id, issueId: issue.id, status: opts.stepStatus ?? "pending",
    retryCount: opts.retryCount ?? 1, executionGeneration: opts.stepGeneration ?? 3,
    iterationIndex: opts.iterationIndex ?? 0, metadata: opts.stepMetadata ?? {},
    ...(opts.stepCompletedAt !== undefined ? { completedAt: opts.stepCompletedAt } : {}),
  }).returning();
  return { company, agent, mission, definition, run, issue, stepRun, step };
}
export type StepWorld = Awaited<ReturnType<typeof seedStepWorld>>;

/** Real wake insertion path for a queued step wake (runId stays null: the agent was busy). */
export async function insertQueuedStepWake(w: StepWorld, patch: Partial<typeof agentWakeupRequests.$inferInsert> = {}) {
  const [wake] = await insertWorkflowWakeRequest(db, {
    companyId: w.company.id, agentId: w.agent.id, issueId: w.issue.id, missionId: w.mission.id,
    workflowRunId: w.run.id, workflowStepRunId: w.stepRun.id, workflowExecutionGeneration: w.stepRun.executionGeneration,
    ...CANON, requestedByActorId: `workflow:${w.definition.id}`, idempotencyKey: null, status: "queued",
    payload: { issueId: w.issue.id, mutation: "workflow_resume", workflowRunId: w.run.id, workflowStepRunId: w.stepRun.id },
    ...patch,
  });
  return wake!;
}

export const promotionDeps: HeartbeatFollowupPromotionDeps = {
  deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
  issueRunStartStatuses: ISSUE_RUN_START_STATUSES,
  enrichWakeContextSnapshot: ({ contextSnapshot }) => ({
    contextSnapshot, issueIdFromPayload: null, commentIdFromPayload: null, taskKey: null, wakeCommentId: null,
  }),
  resolveSessionBeforeForWakeup: async () => null,
};

/** Real queue-level deps (admission, budget, mission gates) around the shared promotion function. */
export function queueDeps(): HeartbeatFollowupQueueDeps {
  return {
    db, deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    promotedRejectIssueStatuses: PROMOTED_REJECT_ISSUE_STATUSES,
    enrichWakeContextSnapshot: promotionDeps.enrichWakeContextSnapshot,
    isWorkflowStepResumeWake,
    getInvocationBlock: budgetService(db).getInvocationBlock,
    promote: (tx, input) => promoteQueuedWakeupRequest(promotionDeps, tx, input),
  };
}

/** Direct promotion call for cases the real queue path refuses before promoting. */
export function promoteQueuedDirect(w: StepWorld, request: WakeRow) {
  const input: QueuedWakeupPromotionInput = {
    agent: w.agent, request, promotedContextSnapshot: {}, promotedSource: "assignment",
    promotedTriggerDetail: null, promotedIssueId: w.issue.id, promotedTaskKey: null,
    missionIdForWake: w.mission.id, promotedIssue: w.issue,
    isWorkflowStepResume: false, isPlanReworkPromotion: false,
  };
  return db.transaction(tx => promoteQueuedWakeupRequest(promotionDeps, tx, input));
}

export async function readStep(id: string) {
  return (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, id)))[0]!;
}
export async function readIssueRow(id: string) {
  return (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
}
export async function readWakeRow(id: string) {
  return (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0]!;
}
