import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, missions, operatorDecisions, type Db } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { lockOwnerHumanRequestAuthority } from "../services/missions/owner-human-request-authority.js";
import { saveOwnerHumanRequest, type OwnerHumanCurrentRecord } from "../services/missions/owner-human-request-state.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { createMissionOwnerHumanInputDecisionCard, type MissionOwnerHumanInputCardSpec } from "../services/missions/mission-owner-human-input-card.js";
import { readExactOwnerRetryHumanWait, type OwnerRetryHumanWaitContext } from "../services/missions/owner-retry-human-wait.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type World = { companyId: string; missionId: string; ownerAgentId: string; sourceIssueId: string;
  ownerActionIssueId: string; heartbeatRunId: string };

describeDb("cancelled owner human-input cards fail closed", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("owner-cancelled-card-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function world(): Promise<World> {
    const w = { companyId: randomUUID(), missionId: randomUUID(), ownerAgentId: randomUUID(),
      sourceIssueId: randomUUID(), ownerActionIssueId: randomUUID(), heartbeatRunId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "Cancelled card", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.ownerAgentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId,
      ownerAgentId: w.ownerAgentId, title: "Cancelled card", status: "active" });
    await db.insert(issues).values([
      { id: w.sourceIssueId, companyId: w.companyId, missionId: w.missionId, title: "Source", status: "blocked" },
      { id: w.ownerActionIssueId, companyId: w.companyId, missionId: w.missionId, title: "Owner action",
        status: "in_progress", assigneeAgentId: w.ownerAgentId, originKind: "mission_main_executor_unblock",
        originId: w.sourceIssueId },
    ]);
    await db.insert(heartbeatRuns).values({ id: w.heartbeatRunId, companyId: w.companyId,
      agentId: w.ownerAgentId, issueId: w.ownerActionIssueId, status: "running" });
    return w;
  }

  async function submit(w: World, key: string, decision: "request_input" | "escalate") {
    const submission = { decision, recoveryTarget: { kind: "issue" as const, issueId: w.sourceIssueId },
      reason: "사람 방향 결정이 필요합니다", nextAction: "사람 확인", evidence: "원천 근거" };
    return db.transaction(async (tx) => {
      const auth = await lockOwnerHumanRequestAuthority(tx, { companyId: w.companyId, missionId: w.missionId,
        ownerActionIssueId: w.ownerActionIssueId, agentId: w.ownerAgentId, heartbeatRunId: w.heartbeatRunId,
        recoveryTarget: submission.recoveryTarget });
      const original = await recordMissionOwnerDecision({ db: tx,
        issue: { id: w.ownerActionIssueId, companyId: w.companyId, missionId: w.missionId },
        submission, sourceIssueId: w.sourceIssueId, heartbeatRunId: w.heartbeatRunId });
      return saveOwnerHumanRequest(auth, { schemaVersion: 1, requestKey: key,
        expectedCurrentLifetimeId: null, identityMode: "keyed", decisionEventId: original.eventId, submission });
    });
  }
  const spec = (saved: OwnerHumanCurrentRecord): MissionOwnerHumanInputCardSpec => ({
    ...saved.lifetime.cardInput, lifetimeId: saved.lifetime.lifetimeId,
  });
  const createCurrent = (saved: OwnerHumanCurrentRecord) =>
    createMissionOwnerHumanInputDecisionCard(db, spec(saved));
  const cancelCard = async (id: string) => {
    const now = new Date();
    await db.update(operatorDecisions).set({ status: "cancelled", cancelledAt: now, updatedAt: now })
      .where(eq(operatorDecisions.id, id));
  };
  const context = (w: World): OwnerRetryHumanWaitContext => ({ companyId: w.companyId, missionId: w.missionId,
    ownerActionIssueId: w.ownerActionIssueId, originalSourceIssueId: w.sourceIssueId, retryIssueId: w.sourceIssueId });
  async function inspect(w: World) {
    return db.transaction(async (tx) => {
      await tx.select({ id: missions.id }).from(missions).where(and(eq(missions.id, w.missionId),
        eq(missions.companyId, w.companyId))).for("update");
      return readExactOwnerRetryHumanWait(tx, context(w));
    });
  }

  it("rejects re-submitting an escalate request whose bound current card was cancelled", async () => {
    const w = await world(), saved = await submit(w, "cancelled:escalate", "escalate");
    const created = await createCurrent(saved);
    expect(created.replayed).toBe(false);
    await cancelCard(created.decision.id);
    await expect(createCurrent(saved)).rejects.toMatchObject({
      status: 409, message: "owner_human_request_card_cancelled",
    });
    const rows = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: created.decision.id, status: "cancelled" });
  });

  it("does not keep owner retry waiting when the bound card is cancelled and no pending card remains", async () => {
    const w = await world(), saved = await submit(w, "cancelled:wait", "request_input");
    const created = await createCurrent(saved);
    expect(await inspect(w)).toMatchObject({ kind: "waiting", bindingIds: [saved.lifetime.lifetimeId] });
    await cancelCard(created.decision.id);
    const pending = await db.select({ id: operatorDecisions.id }).from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, w.companyId), eq(operatorDecisions.status, "pending")));
    expect(pending).toHaveLength(0);
    expect(await inspect(w)).toMatchObject({ kind: "clear" });
  });

  it("rejects a cancelled legacy human-input card instead of replaying it as success", async () => {
    const w = await world();
    const original = await recordMissionOwnerDecision({ db,
      issue: { id: w.ownerActionIssueId, companyId: w.companyId, missionId: w.missionId },
      submission: { decision: "escalate", reason: "자동 복구가 멈췄습니다", nextAction: "방향 선택", evidence: "실패 근거" },
      sourceIssueId: w.sourceIssueId, heartbeatRunId: w.heartbeatRunId });
    const legacy: MissionOwnerHumanInputCardSpec = { companyId: w.companyId, missionId: w.missionId,
      decisionEventId: original.eventId, decision: "escalate", ownerActionIssueId: w.ownerActionIssueId,
      ownerActionIssueStatus: "in_progress", requestedByAgentId: w.ownerAgentId, sourceIssueId: w.sourceIssueId };
    const created = await createMissionOwnerHumanInputDecisionCard(db, legacy);
    expect(created.replayed).toBe(false);
    await cancelCard(created.decision.id);
    await expect(createMissionOwnerHumanInputDecisionCard(db, legacy)).rejects.toMatchObject({
      status: 409, message: "owner_human_request_card_cancelled",
    });
  });
});
