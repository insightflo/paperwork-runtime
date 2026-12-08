import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, issues, missions, operatorDecisions,
  recoveryAnalyses, workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { lockOwnerHumanRequestAuthority } from "../services/missions/owner-human-request-authority.js";
import { saveOwnerHumanRequest, type OwnerHumanCurrentRecord } from "../services/missions/owner-human-request-state.js";
import { renewOwnerHumanRequestWithCard } from "../services/missions/owner-human-request-renew.js";
import { createMissionScopedDecisionInTs } from "../services/paperwork-engine-decision-admission.js";
import { runWithRecoveryPostCommitScope } from "../services/recovery/recovery-post-commit.js";
import { triggerRecoveryAnalysisLive } from "../services/recovery/recovery-analyst-run.js";
import { logger } from "../middleware/logger.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/recovery/recovery-analyst-run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/recovery/recovery-analyst-run.js")>();
  return { ...actual, triggerRecoveryAnalysisLive: vi.fn(actual.triggerRecoveryAnalysisLive) };
});

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const triggerMock = vi.mocked(triggerRecoveryAnalysisLive);
const warnSpy = vi.spyOn(logger, "warn");
const submission = { decision: "request_input" as const, reason: "Original blocker",
  nextAction: "human check", evidence: "seed evidence" };

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("recovery-post-commit-callers-");
  db = createDb(temp.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });
beforeEach(() => { triggerMock.mockClear(); warnSpy.mockClear(); });

type OwnerWorld = {
  companyId: string; missionId: string; agentId: string; sourceId: string; oldId: string;
  heartbeatId: string; runId: string; original: OwnerHumanCurrentRecord;
  mission: typeof missions.$inferSelect; source: typeof issues.$inferSelect;
};

async function seedOwnerWorld(): Promise<OwnerWorld> {
  const companyId = randomUUID(), missionId = randomUUID(), agentId = randomUUID();
  const sourceId = randomUUID(), oldId = randomUUID(), heartbeatId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "CARD-1d1", issuePrefix: randomUUID() });
  await db.insert(agents).values({ id: agentId, companyId, name: "Owner", status: "active" });
  const [mission] = await db.insert(missions).values({ id: missionId, companyId,
    ownerAgentId: agentId, title: "Recovery caller mission", status: "active" }).returning();
  const [source] = await db.insert(issues).values({ id: sourceId, companyId, missionId,
    title: "Blocked source", status: "blocked", assigneeAgentId: agentId }).returning();
  await db.insert(issues).values({ id: oldId, companyId, missionId, title: "Original anchor",
    status: "in_progress", assigneeAgentId: agentId,
    originKind: "mission_main_executor_unblock", originId: sourceId });
  await db.insert(heartbeatRuns).values({ id: heartbeatId, companyId, agentId, issueId: oldId, status: "running" });
  const original = await db.transaction(async (tx) => {
    const auth = await lockOwnerHumanRequestAuthority(tx, { companyId, missionId, agentId,
      ownerActionIssueId: oldId, heartbeatRunId: heartbeatId });
    const decision = await recordMissionOwnerDecision({ db: tx,
      issue: { id: oldId, companyId, missionId }, submission, sourceIssueId: sourceId, heartbeatRunId: heartbeatId });
    return saveOwnerHumanRequest(auth, { schemaVersion: 1, requestKey: randomUUID(),
      expectedCurrentLifetimeId: null, identityMode: "keyed",
      decisionEventId: decision.eventId, submission });
  });
  await db.update(issues).set({ status: "cancelled", updatedAt: new Date() }).where(eq(issues.id, oldId));
  const [workflow] = await db.insert(workflowDefinitions).values({ companyId, missionId,
    name: "Failure context", stepsJson: [{ id: "publish", type: "tool" }] }).returning();
  const [run] = await db.insert(workflowRuns).values({ workflowId: workflow!.id, companyId,
    missionId, status: "failed", triggeredBy: "test" }).returning();
  await db.insert(workflowStepRuns).values({ workflowRunId: run!.id, stepId: "publish",
    issueId: sourceId, status: "failed", lastDispatchErrorSummary: "publish failed" });
  return { companyId, missionId, agentId, sourceId, oldId, heartbeatId, runId: run!.id,
    original, mission: mission!, source: source! };
}

async function waitForLiveAnalysis(missionId: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows = await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, missionId));
    const live = rows.find((row) => row.shadow === false);
    if (live && live.status !== "running") return live;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for live recovery analysis");
}

function postCommitWarnings() {
  return warnSpy.mock.calls.filter((call) => call.some((part) => typeof part === "string"
    && (part.includes("unwrapped PgTransaction") || part.includes("dropped in transaction"))));
}

function admissionParams(w: OwnerWorld, requestKey: string, sourceType = "mission_owner_human_input") {
  return { company_id: w.companyId, request_key: requestKey, request_hash: `hash-${requestKey}`,
    priority: "medium" as const, interaction_type: "action" as const, title: "card", description: "desc",
    source_type: sourceType, source_id: randomUUID(),
    source_context: { missionId: w.missionId, workflowRunId: w.runId },
    definition: {}, continuation_mode: "none" as const };
}

async function installAdmissionRollbackTrigger() {
  await db.execute(sql.raw("CREATE OR REPLACE FUNCTION card_1d1_admission_rollback() RETURNS trigger LANGUAGE plpgsql AS $c$ BEGIN IF NEW.request_key LIKE 'card-1d1-rollback-%' THEN RAISE EXCEPTION 'card-1d1 forced rollback'; END IF; RETURN NEW; END $c$"));
  await db.execute(sql.raw("DROP TRIGGER IF EXISTS card_1d1_admission_rollback ON operator_decisions"));
  await db.execute(sql.raw("CREATE CONSTRAINT TRIGGER card_1d1_admission_rollback AFTER INSERT ON operator_decisions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION card_1d1_admission_rollback()"));
}
async function removeAdmissionRollbackTrigger() {
  await db.execute(sql.raw("DROP TRIGGER IF EXISTS card_1d1_admission_rollback ON operator_decisions"));
  await db.execute(sql.raw("DROP FUNCTION IF EXISTS card_1d1_admission_rollback()"));
}

describe("recovery post-commit human-card callers", () => {
  it("owner-unblock renewal triggers one live analysis after commit and none on pending-card reuse", async () => {
    const w = await seedOwnerWorld();
    const anchor = await createOwnerActions({ db, deps: {} }).ensureMainExecutorUnblockIssue(w.mission, w.source);

    expect(anchor.id).not.toBe(w.oldId);
    expect(triggerMock).toHaveBeenCalledTimes(1);
    expect(triggerMock.mock.calls[0]?.[1]).toEqual({ companyId: w.companyId, missionId: w.missionId });
    expect((await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId)))).toHaveLength(1);
    expect((await waitForLiveAnalysis(w.missionId)).workflowRunId).toBe(w.runId);
    expect(postCommitWarnings()).toHaveLength(0);

    triggerMock.mockClear();
    const retry = await createOwnerActions({ db, deps: {} }).ensureMainExecutorUnblockIssue(w.mission, w.source);
    expect(retry.id).toBe(anchor.id);
    expect(triggerMock).not.toHaveBeenCalled();
    expect(postCommitWarnings()).toHaveLength(0);
  });

  it("direct renewal never fires the post-commit trigger when its transaction rolls back", async () => {
    const w = await seedOwnerWorld();
    const nextId = randomUUID(), requestKey = randomUUID();
    await db.insert(issues).values({ id: nextId, companyId: w.companyId, missionId: w.missionId,
      title: "Renewal target", status: "todo", assigneeAgentId: w.agentId,
      originKind: "mission_main_executor_unblock", originId: w.sourceId });

    await expect(runWithRecoveryPostCommitScope(db, () => db.transaction(async (tx) => {
      const renewed = await renewOwnerHumanRequestWithCard(tx, { companyId: w.companyId,
        previousLifetimeId: w.original.lifetime.lifetimeId, anchorIssueId: nextId, requestKey });
      expect(renewed.cardCreated).toBe(true);
      throw new Error("forced renewal rollback");
    }))).rejects.toThrow("forced renewal rollback");

    expect(triggerMock).not.toHaveBeenCalled();
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId))).toHaveLength(0);
    expect(await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, w.missionId))).toHaveLength(0);
    expect(postCommitWarnings()).toHaveLength(0);
  });

  it("engine admission triggers for a new mission human card, not for replay or other source types", async () => {
    const w = await seedOwnerWorld();
    const key = `admission-${randomUUID()}`;
    const params = admissionParams(w, key);
    const created = await createMissionScopedDecisionInTs(db, params);

    expect(created.created).toBe(true);
    expect(triggerMock).toHaveBeenCalledTimes(1);
    expect(triggerMock).toHaveBeenCalledWith(db, { companyId: w.companyId, missionId: w.missionId, workflowRunId: w.runId });
    expect((await waitForLiveAnalysis(w.missionId)).workflowRunId).toBe(w.runId);
    expect(postCommitWarnings()).toHaveLength(0);

    triggerMock.mockClear();
    expect((await createMissionScopedDecisionInTs(db, params)).created).toBe(false);
    const otherKey = `admission-other-${randomUUID()}`;
    expect((await createMissionScopedDecisionInTs(db, admissionParams(w, otherKey, "test"))).created).toBe(true);
    expect(triggerMock).not.toHaveBeenCalled();
    expect(postCommitWarnings()).toHaveLength(0);
  });

  it("engine admission drops the queued trigger when commit fails after insertion", async () => {
    const w = await seedOwnerWorld();
    const key = `card-1d1-rollback-${randomUUID()}`;
    await installAdmissionRollbackTrigger();
    try {
      await expect(createMissionScopedDecisionInTs(db, admissionParams(w, key)))
        .rejects.toThrow("card-1d1 forced rollback");
    } finally {
      await removeAdmissionRollbackTrigger();
    }

    expect(triggerMock).not.toHaveBeenCalled();
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.requestKey, key))).toHaveLength(0);
    expect(await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, w.missionId))).toHaveLength(0);
    expect(postCommitWarnings()).toHaveLength(0);
  });
});
