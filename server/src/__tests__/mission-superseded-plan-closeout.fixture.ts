import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { expect } from "vitest";
import {
  activityLog, agents, companies, createDb, issueComments, issues,
  missionPlanArtifacts, missionPlanDecisionSubmissions, missionPlanQaVerdicts, missions,
  operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns,
} from "@paperclipai/db";
import { createOwnerActions } from "../services/missions/owner-actions.js";
import { missionFenceIdentity } from "../services/missions/mission-identity.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";

export const OLD = new Date("2026-01-01T00:00:00.000Z");
export const OLDER = new Date("2025-12-31T23:00:00.000Z");
export type CloseoutDb = ReturnType<typeof createDb>;
export type Seed = Awaited<ReturnType<typeof seedCloseoutMission>>;

/** `db` seeds and reconciles through a caller-chosen pool, so a race test can attribute the closeout
 * backend by `application_name` (see sessionDb); `connectionString` only builds the default handle.
 */
export async function seedCloseoutMission(
  connectionString: string,
  workflowCreated = false,
  db: CloseoutDb = createDb(connectionString),
) {
  const companyId = randomUUID(); const missionId = randomUUID(); const ownerAgentId = randomUUID();
  const workflowId = randomUUID(); const runId = randomUUID(); const stepRunId = randomUUID();
  const candidateIssueId = randomUUID(); const replacementIssueId = randomUUID(); const oversightIssueId = randomUUID();
  const qaIssueId = randomUUID(); const supersededArtifactId = randomUUID(); const activeArtifactId = randomUUID();
  const oldHash = `old-${randomUUID()}`; const newHash = `new-${randomUUID()}`;
  await db.insert(companies).values({ id: companyId, name: "Closeout Co", issuePrefix: `C${companyId.slice(0, 5)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "Closeout mission",
    description: workflowCreated ? `Created automatically for workflow run: ${runId}` : "ordinary mission",
    status: "active", startedAt: OLDER, createdAt: OLDER, updatedAt: OLDER });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "paqo", stepsJson: [], createdAt: OLDER, updatedAt: OLDER });
  await db.insert(workflowRuns).values({ id: runId, workflowId, companyId, missionId, status: "completed", triggeredBy: "test", createdAt: OLDER, startedAt: OLDER, completedAt: OLD });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: runId, stepId: "step-1", status: "completed", startedAt: OLDER, completedAt: OLD });
  const issueRows = [
    { id: candidateIssueId, title: "[PLAN] old", status: "todo", completedAt: null, originKind: "mission_main_executor_plan" },
    { id: replacementIssueId, title: "[PLAN] replacement", status: "done", completedAt: OLD, originKind: "mission_main_executor_plan" },
    { id: oversightIssueId, title: "oversight", status: "todo", completedAt: null, originKind: "mission_main_executor_oversight" },
    { id: qaIssueId, title: "[PLAN-QA] replacement", status: "done", completedAt: OLD, originKind: "mission_plan_qa" },
  ] as const;
  for (const row of issueRows) await db.insert(issues).values({ id: row.id, companyId, missionId, title: row.title,
    status: row.status, originKind: row.originKind, assigneeAgentId: ownerAgentId, createdAt: OLDER, updatedAt: OLDER, completedAt: row.completedAt });
  const ownerRef = (planningIssueId: string, decisionHash: string) => ({ planningIssueId, commentId: null, decisionHash });
  await db.insert(missionPlanArtifacts).values([
    { id: supersededArtifactId, companyId, missionId, revision: 1, status: "superseded", ownerAgentId, missionGoal: "goal", refs: { ownerPlanDecision: ownerRef(candidateIssueId, oldHash) }, createdAt: OLDER, updatedAt: OLDER },
    { id: activeArtifactId, companyId, missionId, revision: 2, status: "active", ownerAgentId, missionGoal: "goal", refs: {
      ownerPlanDecision: ownerRef(replacementIssueId, newHash), paqoWorkflow: { decisionHash: newHash, workflowRunId: runId },
      planQa: { issueId: qaIssueId, decisionHash: newHash, status: "pass", verdict: "pass" } }, createdAt: OLDER, updatedAt: OLDER },
  ]);
  await db.insert(missionPlanQaVerdicts).values({ companyId, missionId, missionPlanArtifactId: activeArtifactId, planQaIssueId: qaIssueId,
    decisionHash: newHash, verdict: "pass", sourceCommentId: null, createdAt: OLDER, updatedAt: OLDER });
  for (const [planningIssueId, decisionHash] of [[candidateIssueId, oldHash], [replacementIssueId, newHash]] as const) {
    await db.insert(missionPlanDecisionSubmissions).values({ companyId, missionId, planningIssueId, decisionHash, decision: {}, status: "recorded",
      sourceCommentId: null, createdAt: OLDER, updatedAt: OLDER });
  }
  return { db, companyId, missionId, ownerAgentId, workflowId, runId, stepRunId, candidateIssueId, replacementIssueId,
    oversightIssueId, qaIssueId, activeArtifactId, oldHash, newHash };
}

export async function reconcile(seed: Seed) {
  const mission = await seed.db.select().from(missions).where(eq(missions.id, seed.missionId)).then((rows) => rows[0]);
  return createOwnerActions({ db: seed.db, deps: {} }).reconcileMissionStatusFromWorkflowRuns(mission);
}
export async function state(seed: Seed) {
  const [mission] = await seed.db.select().from(missions).where(eq(missions.id, seed.missionId));
  const issueRows = await seed.db.select().from(issues).where(eq(issues.missionId, seed.missionId));
  const comments = await seed.db.select().from(issueComments).where(eq(issueComments.companyId, seed.companyId));
  const activity = await seed.db.select().from(activityLog).where(and(eq(activityLog.companyId, seed.companyId), eq(activityLog.action, "mission.superseded_executor_plan_closed")));
  return { mission, issueRows, comments, activity };
}
export async function expectNoCloseout(seed: Seed) {
  await reconcile(seed);
  const after = await state(seed);
  expect(after.mission.status).toBe("active");
  expect(after.issueRows.find((row) => row.id === seed.candidateIssueId)?.status).toBe("todo");
  expect(after.comments).toHaveLength(0);
  expect(after.activity).toHaveLength(0);
}
export async function expectOnlyAuditCommentAndMissionActive(seed: Seed, expectedComments = 1) {
  await reconcile(seed); const after = await state(seed);
  expect(after.mission.status).toBe("active");
  expect(after.issueRows.find((row) => row.id === seed.candidateIssueId)?.status).toBe("todo");
  expect(after.comments).toHaveLength(expectedComments); expect(after.activity).toHaveLength(0);
}

export const definition = {
  options: [], selection: null,
  actions: [{ id: "approve", label: "Approve", outcome: "approve" as const, tone: "primary" as const, requiresSelection: false }],
  comment: { mode: "disabled" as const, label: null, placeholder: null, maxLength: 0 }, approvedScope: [], forbiddenScope: [],
  humanReview: { schemaVersion: "human-review-v1" as const, decisionSubject: "Race decision",
    evidence: [{ label: "Mission", href: "/missions/x", location: "Mission detail" }], interpretation: "A human decision is requested.",
    impact: { ifApproved: "Approved.", ifRejected: "Rejected.", ifWrong: "Wrong work may continue." }, unresolvedFacts: [],
    questions: ["Approve?"], recommendedNextStep: "Review and decide.", requiredReviewer: "Human Operator" },
};
export function cardInput(missionId: string, requestKey = `race-${randomUUID()}`) {
  return { schemaVersion: 1 as const, requestKey, priority: "medium" as const, interactionType: "action" as const,
    title: "Race card", description: "Competing card", sourceType: "test", sourceId: requestKey,
    sourceContext: { missionId, workflowId: null, workflowRunId: null, artifactRefs: [] }, definition, issueId: null, continuationMode: "none" as const };
}
export function writeCard(db: CloseoutDb, companyId: string, missionId: string, agentId: string, key?: string) {
  return operatorDecisionWriteService(db).create(companyId, cardInput(missionId, key), { type: "agent", id: agentId });
}
export function agentWakeupValues(seed: Seed, at: Date, overrides: Record<string, unknown> = {}) {
  return { companyId: seed.companyId, agentId: seed.ownerAgentId, source: "test", reason: "closeout-test", payload: {},
    requestedAt: at, createdAt: at, updatedAt: at, ...overrides };
}
export async function installSleepTrigger(db: CloseoutDb, table: "issues" | "operator_decisions", key: string, seconds: number) {
  const fn = table === "issues" ? "p020_sleep_plan_close" : "p020_sleep_card_insert";
  const pred = table === "issues" ? `NEW.id = '${key}'::uuid and NEW.status = 'done'` : `NEW.request_key = '${key}'`;
  await db.$client.unsafe(`create or replace function ${fn}() returns trigger language plpgsql as $$
    begin if ${pred} then perform pg_sleep(${seconds}); end if; return NEW; end $$;
    drop trigger if exists ${fn} on ${table}; create trigger ${fn} before ${table === "issues" ? "update" : "insert"} on ${table} for each row execute function ${fn}();`);
  return async () => db.$client.unsafe(`drop trigger if exists ${fn} on ${table}; drop function if exists ${fn}()`);
}

/** Mission fence key the product locks: `mission-terminal-fence:<company>:<mission>` (terminal-cleanup-fence.ts:49-53),
 * with both UUID components canonicalized by the same helper the product uses (mission-identity.ts:21-23).
 */
export function missionFenceKey(companyId: string, missionId: string) {
  return `mission-terminal-fence:${missionFenceIdentity(companyId)}:${missionFenceIdentity(missionId)}`;
}

/** A separate pool whose backends are identifiable in pg_stat_activity by `applicationName`. */
export function sessionDb(connectionString: string, applicationName: string) {
  const separator = connectionString.includes("?") ? "&" : "?";
  return createDb(`${connectionString}${separator}application_name=${encodeURIComponent(applicationName)}`);
}

export type FenceLockRow = {
  pid: number; granted: boolean; applicationName: string; state: string;
  waitEventType: string | null; waitEvent: string | null; query: string;
};

/** Holder/waiter identity: a session's `application_name`, or one exact backend PID. */
export type FenceSession = string | number;

function matchesFenceSession(row: FenceLockRow, session: FenceSession) {
  return typeof session === "number" ? row.pid === session : row.applicationName === session;
}

/** pg_locks x pg_stat_activity for one exact advisory key: the 64-bit key's two halves with objsubid = 1
 * are evaluated by PostgreSQL itself, so the key text is hashed exactly as the product hashes it.
 */
export async function fenceLockRows(db: CloseoutDb, key: string): Promise<FenceLockRow[]> {
  const rows = await db.$client.unsafe(`with target as (select hashtextextended($1, 0) as key)
    select l.pid, l.granted, a.application_name, a.state, a.wait_event_type, a.wait_event, a.query
    from pg_locks l join pg_stat_activity a on a.pid = l.pid, target t
    where l.locktype = 'advisory' and l.objsubid = 1
      and l.classid::text = ((t.key >> 32) & 4294967295)::text
      and l.objid::text = (t.key & 4294967295)::text`, [key]) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    pid: Number(row.pid), granted: row.granted === true, applicationName: String(row.application_name),
    state: String(row.state),
    waitEventType: row.wait_event_type == null ? null : String(row.wait_event_type),
    waitEvent: row.wait_event == null ? null : String(row.wait_event), query: String(row.query),
  }));
}

export async function waitForFenceLock(
  db: CloseoutDb, key: string, predicate: (rows: FenceLockRow[]) => boolean, label: string,
): Promise<FenceLockRow[]> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const rows = await fenceLockRows(db, key);
    if (predicate(rows)) return rows;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for advisory fence state: ${label}; key=${key}; rows=${JSON.stringify(rows)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The exact advisory key held by `session`, identified by application name or backend PID. */
export const isFenceHeldBy = (session: FenceSession) => (rows: FenceLockRow[]) => {
  const holders = rows.filter((row) => row.granted);
  return holders.length === 1 && matchesFenceSession(holders[0], session);
};

/** Exactly one holder and exactly one waiter, and the waiter is currently blocked on the advisory lock. */
export const isFenceBlockingPair = (holder: FenceSession, waiter: FenceSession) => (rows: FenceLockRow[]) => {
  const holders = rows.filter((row) => row.granted);
  const waiters = rows.filter((row) => !row.granted);
  return holders.length === 1 && matchesFenceSession(holders[0], holder)
    && waiters.length === 1 && matchesFenceSession(waiters[0], waiter)
    && waiters[0].waitEventType === "Lock" && waiters[0].waitEvent === "advisory"
    && waiters[0].pid !== holders[0].pid;
};
