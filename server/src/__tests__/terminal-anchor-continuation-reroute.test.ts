import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { activityLog, agentWakeupRequests, agents, companies, createDb, heartbeatRuns,
  issueComments, issues, missions, operatorDecisionContinuations, operatorDecisions,
  workflowTransitionEvents, type Db } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { lockOwnerHumanRequestAuthority } from "../services/missions/owner-human-request-authority.js";
import { saveOwnerHumanRequest } from "../services/missions/owner-human-request-state.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { createMissionOwnerHumanInputDecisionCard } from "../services/missions/mission-owner-human-input-card.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { operatorDecisionContinuationWorker,
  type OperatorDecisionHeartbeatAdmission } from "../services/operator-decision-continuation-worker.js";
import { assertOwnerHumanResponseDelivery } from "../services/missions/owner-human-response.js";
import { isValidOpenOversightReroute } from "../services/missions/terminal-anchor-continuation-reroute.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type World = { companyId: string; missionId: string; agentId: string; anchorId: string;
  sourceId: string; issuingRunId: string; oversightId: string | null };
type DecisionRow = typeof operatorDecisions.$inferSelect;
type WakeOptions = Parameters<OperatorDecisionHeartbeatAdmission["wakeup"]>[1];
const approve = { actionId: "approve", selectedOptionIds: ["approve"], comment: "approved" };

describeDb("terminal anchor continuation reroute", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("terminal-anchor-reroute-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await database?.cleanup(); });
  beforeEach(async () => {
    await db.delete(operatorDecisionContinuations); await db.delete(operatorDecisions);
    await db.delete(activityLog); await db.delete(workflowTransitionEvents);
    await db.delete(heartbeatRuns); await db.delete(agentWakeupRequests);
    await db.delete(issueComments); await db.delete(issues); await db.delete(missions);
    await db.delete(agents); await db.delete(companies);
  });

  async function world(oversight = true): Promise<World> {
    const w = { companyId: randomUUID(), missionId: randomUUID(), agentId: randomUUID(),
      anchorId: randomUUID(), sourceId: randomUUID(), issuingRunId: randomUUID(),
      oversightId: oversight ? randomUUID() : null };
    await db.insert(companies).values({ id: w.companyId, name: "Reroute", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId,
      ownerAgentId: w.agentId, title: "Reroute", status: "active" });
    await db.insert(issues).values([
      { id: w.sourceId, companyId: w.companyId, missionId: w.missionId, title: "Source", status: "blocked" },
      { id: w.anchorId, companyId: w.companyId, missionId: w.missionId, title: "Owner action",
        status: "in_progress", assigneeAgentId: w.agentId,
        originKind: "mission_main_executor_unblock", originId: w.sourceId },
      ...(w.oversightId ? [{ id: w.oversightId, companyId: w.companyId, missionId: w.missionId,
        title: "Oversight", status: "todo", assigneeAgentId: w.agentId,
        originKind: "mission_main_executor_oversight" }] : []),
    ]);
    await db.insert(heartbeatRuns).values({ id: w.issuingRunId, companyId: w.companyId,
      agentId: w.agentId, issueId: w.anchorId, status: "succeeded", finishedAt: new Date() });
    return w;
  }

  async function createCard(w: World, identityMode: "keyed" | "legacy_exact" = "keyed") {
    const saved = await db.transaction(async tx => {
      const auth = await lockOwnerHumanRequestAuthority(tx, { companyId: w.companyId,
        missionId: w.missionId, ownerActionIssueId: w.anchorId, agentId: w.agentId,
        heartbeatRunId: w.issuingRunId });
      const submission = { decision: "request_input" as const, reason: "Need human",
        nextAction: "Choose", evidence: "Evidence" };
      const original = await recordMissionOwnerDecision({ db: tx,
        issue: { id: w.anchorId, companyId: w.companyId, missionId: w.missionId },
        submission, sourceIssueId: w.sourceId, heartbeatRunId: w.issuingRunId });
      return saveOwnerHumanRequest(auth, { schemaVersion: 1, requestKey: randomUUID(),
        expectedCurrentLifetimeId: null, identityMode, decisionEventId: original.eventId, submission });
    });
    return createMissionOwnerHumanInputDecisionCard(db, { ...saved.lifetime.cardInput,
      ...(identityMode === "keyed" ? { lifetimeId: saved.lifetime.lifetimeId } : {}) });
  }

  async function resolveDone(w: World, decisionId: string, cancelMission = false) {
    const before = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, decisionId))
      .then(rows => rows[0] ?? null);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, w.anchorId));
    if (cancelMission) await db.update(missions).set({ status: "cancelled" }).where(eq(missions.id, w.missionId));
    await operatorDecisionWriteService(db).resolve(decisionId, approve, "board");
    const after = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, decisionId))
      .then(rows => rows[0] ?? null);
    return { before, after };
  }

  const continuationFor = (decisionId: string) => db.select().from(operatorDecisionContinuations)
    .where(eq(operatorDecisionContinuations.operatorDecisionId, decisionId)).then(rows => rows[0] ?? null);
  const activityFor = (decisionId: string, action: string) => db.select().from(activityLog).where(and(
    eq(activityLog.entityId, decisionId), eq(activityLog.action, action)));

  function deliveryInput(w: World, decision: DecisionRow, issueId: string) {
    const selected = decision.result?.selectedOptionIds ?? [];
    const byId = new Map(decision.definition.options.map(option => [option.id, option]));
    const resolution = { operatorDecisionId: decision.id, options: selected.map(id => {
      const option = byId.get(id);
      return option ? { id: option.id, label: option.label, description: option.description }
        : { id, label: id, description: null };
    }) };
    return { companyId: w.companyId, agentId: w.agentId, issueId, missionId: w.missionId,
      contextSnapshot: { issueId, missionId: w.missionId, wakeReason: "operator_decision_resolved",
        operatorDecisionId: decision.id, paperclipOperatorDecisionResolution: resolution },
      wakeupRequestId: randomUUID(), idempotencyKey: `operator-decision-wake:${decision.id}:g1:a0`,
      source: "automation", reason: "operator_decision_resolved",
      payload: { kind: "operator_decision_resolution", operatorDecisionId: decision.id, issueId,
        actionId: decision.result?.actionId, selectedOptionIds: selected,
        paperclipOperatorDecisionResolution: resolution },
      requestedByActorType: "user", requestedByActorId: decision.resolvedByUserId,
      operatorDecisionStoredAdmission: true };
  }

  it("reroutes keyed and legacy cards and delivers the keyed response on open oversight", async () => {
    const w = await world(), created = await createCard(w);
    const { before, after } = await resolveDone(w, created.decision.id);
    expect(after?.issueId).toBe(w.anchorId); expect(after?.requestHash).toBe(before?.requestHash);
    const continuation = await continuationFor(created.decision.id);
    expect(continuation).toMatchObject({ issueId: w.oversightId, state: "pending", errorCode: null });
    const resolved = await activityFor(created.decision.id, "operator_decision.resolved");
    expect(resolved[0]?.details).toMatchObject({ reroutedFromTerminalAnchorIssueId: w.anchorId,
      continuationIssueId: w.oversightId });
    expect(await activityFor(created.decision.id, "operator_decision.approved_revision_skipped"))
      .toHaveLength(1);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, w.oversightId!));
    expect(comments).toHaveLength(1); expect(comments[0]?.body).toContain(created.decision.id);

    const calls: { agentId: string; options: WakeOptions; wakeId: string }[] = [];
    const wakeup: OperatorDecisionHeartbeatAdmission["wakeup"] = async (agentId, options) => {
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId: w.companyId,
        agentId, issueId: options.payload.issueId, missionId: options.contextSnapshot.missionId ?? null,
        source: options.source, triggerDetail: options.triggerDetail, reason: options.reason,
        status: "queued", requestedByActorType: options.requestedByActorType,
        requestedByActorId: options.requestedByActorId, idempotencyKey: options.idempotencyKey,
        payload: options.payload }).returning();
      if (wake) calls.push({ agentId, options, wakeId: wake.id });
    };
    await operatorDecisionContinuationWorker(db, { wakeup, workerId: "reroute-test" }).pollOnce(new Date());
    expect(calls).toHaveLength(1);
    expect(await continuationFor(created.decision.id)).toMatchObject({ state: "accepted",
      issueId: w.oversightId, targetAgentId: w.agentId });
    const call = calls[0]!;
    await expect(assertOwnerHumanResponseDelivery(db, { companyId: w.companyId,
      agentId: call.agentId, issueId: w.oversightId, missionId: w.missionId,
      contextSnapshot: call.options.contextSnapshot, wakeupRequestId: call.wakeId,
      idempotencyKey: call.options.idempotencyKey, source: "automation",
      reason: "operator_decision_resolved", payload: call.options.payload,
      requestedByActorType: "user", requestedByActorId: "board",
      operatorDecisionStoredAdmission: true })).resolves.toMatchObject({
      operatorDecisionId: created.decision.id, lifetimeId: after?.requestKey.slice("moi2:".length) });

    const legacyWorld = await world(), legacy = await createCard(legacyWorld, "legacy_exact");
    const legacyResolved = await resolveDone(legacyWorld, legacy.decision.id);
    expect(legacyResolved.after?.requestKey).toMatch(/^moi1:/);
    expect(await continuationFor(legacy.decision.id)).toMatchObject({
      issueId: legacyWorld.oversightId, state: "pending", errorCode: null });
  });

  it.each([
    { name: "missing oversight", oversight: false, cancel: false, identity: "keyed" as const },
    { name: "cancelled mission", oversight: true, cancel: true, identity: "legacy_exact" as const },
  ])("keeps the terminal fallback for $name", async scenario => {
    const w = await world(scenario.oversight), created = await createCard(w, scenario.identity);
    const { after } = await resolveDone(w, created.decision.id, scenario.cancel);
    expect(await continuationFor(created.decision.id)).toMatchObject({ issueId: w.anchorId,
      state: "blocked", errorCode: "issue_terminal" });
    const blocked = await activityFor(created.decision.id, "operator_decision.continuation_blocked");
    expect(blocked[0]?.details).toMatchObject({ errorCode: "issue_terminal", blockedAtResolve: true });
    if (scenario.identity === "keyed" && after) {
      await expect(assertOwnerHumanResponseDelivery(db, deliveryInput(w, after, w.anchorId)))
        .rejects.toMatchObject({ status: 409 });
    }
  });

  it("accepts only an open same-mission oversight target in the strict predicate", async () => {
    const w = await world(), created = await createCard(w);
    const [decision] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, created.decision.id));
    const valid = (issueId: string | null) => isValidOpenOversightReroute(db, {
      companyId: w.companyId, decision: decision!, continuationIssueId: issueId });
    expect(await valid(w.oversightId)).toBe(true); expect(await valid(w.anchorId)).toBe(false);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, w.oversightId!));
    expect(await valid(w.oversightId)).toBe(false);
    await db.update(issues).set({ status: "todo", hiddenAt: new Date() }).where(eq(issues.id, w.oversightId!));
    expect(await valid(w.oversightId)).toBe(false);
    const otherMissionId = randomUUID(), otherOversightId = randomUUID();
    await db.insert(missions).values({ id: otherMissionId, companyId: w.companyId,
      ownerAgentId: w.agentId, title: "Other", status: "active" });
    await db.insert(issues).values({ id: otherOversightId, companyId: w.companyId,
      missionId: otherMissionId, title: "Other oversight", status: "todo",
      originKind: "mission_main_executor_oversight" });
    expect(await valid(otherOversightId)).toBe(false);
  });
});
