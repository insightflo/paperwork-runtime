// [purpose] P0-53 structured fail-closed cancellation of stale moi1 failure-escalation cards
//   when a failed workflow run is officially resumed. Embedded-PG positive/negative/race proof.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, companies, createDb, missions, operatorDecisions, workflowRuns, workflowStepRuns,
  workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { cleanupTerminalBoundaryTables, seedBoundaryWorld, type BoundaryWorld } from "./helpers/run-terminal-boundary-fixture.js";
import { finalizeRunTerminal } from "../services/workflow/run-terminal-boundary.js";
import { recoverTerminalRun } from "../services/workflow/run-recovery-authority.js";
import { continueCheckpointRun, rerunCheckpointStep } from "../services/workflow/checkpoint-coarse-recovery.js";
import { sweepTerminalAnchorDeadCards } from "../services/operator-decision-dead-card-sweep.js";
import { cancelRunFailureEscalationCardsForResumedRun, sweepRunFailureEscalationCardsAfterResume } from "../services/operator-decision-run-resume-cancel.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { markRunStatus } from "./helpers/workflow-frozen-execution-fixture.js";
import { withResumeSerialization } from "../services/workflow/resume/serialization.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping P0-53 tests: ${support.reason ?? "unsupported host"}`);
const cause = { policy: "recovery_deadline_hard", discovery: "stuck_diagnostic", origin: "reconciler", reason: "test" } as const;
const now = () => new Date();
const DEAD = "mission_owner_dead_target_escalation";
const REPORT = "terminal_mission_human_operator_report";
const definition = {
  options: [{ id: "yes", label: "Yes", description: null, facts: [], evidenceRefs: [] }],
  actions: [{ id: "submit", label: "Submit", outcome: "submit", tone: "primary", requiresSelection: true }],
  selection: { min: 1, max: 1 }, comment: { mode: "optional", label: null, placeholder: null, maxLength: 100 },
  approvedScope: [], forbiddenScope: [],
  humanReview: { schemaVersion: "human-review-v1", decisionSubject: "Escalation", evidence: [], interpretation: "test",
    impact: { ifApproved: "continue", ifRejected: "stop", ifWrong: "repeat" }, unresolvedFacts: [], questions: [],
    recommendedNextStep: "continue", requiredReviewer: "human-operator" },
} as const;
let db: Db;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("p053-resume-cancel-");
  db = createDb(tempDb.connectionString);
}, 60_000);
afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb.cleanup(); });
async function clean() {
  await db.delete(operatorDecisions);
  await db.delete(workflowTransitionEvents);
  await cleanupTerminalBoundaryTables(db);
}
async function seedFailed(): Promise<BoundaryWorld> {
  await clean();
  const world = await seedBoundaryWorld(db, { runStatus: "running" });
  const finalized = await finalizeRunTerminal(db, {
    runId: world.runId, companyId: world.companyId, expectedAuthorityVersion: 0,
    decision: "failed", cause: { ...cause }, gatePolicy: "immediate", now: now(), stepRuns: [],
  });
  expect(finalized.kind).toBe("finalized");
  return world;
}
async function addEvent(world: BoundaryWorld, input: { type?: string; companyId?: string; missionId?: string; runId?: string | null; payload?: Record<string, unknown> } = {}) {
  const type = input.type ?? DEAD;
  const payload = input.payload ?? (type === DEAD
    ? { kind: DEAD, loopKey: "tool_recovery_target_missing", ownerActionIssueId: randomUUID() }
    : { workflowRunId: world.runId, failedRuns: [{ id: world.runId, status: "failed", errorCode: null }], status: "reported" });
  const [row] = await db.insert(workflowTransitionEvents).values({
    companyId: input.companyId ?? world.companyId, missionId: input.missionId ?? world.missionId,
    workflowRunId: input.runId === undefined ? (type === REPORT ? world.runId : null) : input.runId,
    eventType: type, layer: "test", decision: "escalate", payload,
  }).returning();
  return row!.id;
}
async function addCard(world: BoundaryWorld, sourceId: string, over: Record<string, unknown> = {}) {
  const target = randomUUID();
  const context = {
    missionId: world.missionId, workflowId: null, workflowRunId: world.runId, artifactRefs: [],
    targetSnapshot: { workflowRunId: world.runId }, decisionKind: "p053-test", humanCardTargetKey: target,
    ...(over.sourceContext as Record<string, unknown> | undefined),
  };
  const [row] = await db.insert(operatorDecisions).values({
    companyId: world.companyId, requestKey: `moi1:${sourceId}`, requestHash: randomUUID(),
    priority: "high", interactionType: "single_select", title: "Escalation", description: "structured test",
    sourceType: "mission_owner_human_input", sourceId, sourceContext: context,
    requestedByAgentId: world.agentId, definition, continuationMode: "issue_current_assignee",
    ...over,
  }).returning();
  return row!.id;
}
async function cardRow(id: string) {
  const [row] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, id));
  return row!;
}
async function markPostCardProgress(stepRunId: string, cardId: string) {
  const afterCard = new Date((await cardRow(cardId)).createdAt.getTime() + 1_000);
  await db.update(workflowStepRuns).set({ lastDispatchAcceptedAt: afterCard }).where(eq(workflowStepRuns.id, stepRunId));
}
async function audits(id: string) {
  return await db.select().from(activityLog).where(and(eq(activityLog.entityType, "operator_decision"), eq(activityLog.entityId, id)));
}
function recoverInput(world: BoundaryWorld, requestReference?: string) {
  return { runId: world.runId, companyId: world.companyId, expectedAuthorityVersion: 0,
    expectedDecision: "failed", recoveryKind: "manual_resume" as const, requestedBy: "board", now: now(), requestReference };
}
async function expectCancelled(id: string, runId: string, trigger: string) {
  const card = await cardRow(id);
  expect(card.status).toBe("cancelled");
  const rows = await audits(id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.details).toMatchObject({
    schemaVersion: 1, workflowRunId: runId, operatorDecisionId: id, requestKey: card.requestKey,
    sourceEventId: card.sourceId, sourceEventType: expect.any(String), trigger,
    reason: `superseded_by_workflow_run_resumed:${runId}`,
  });
}
async function seedCheckpoint() {
  const world = await seedFailed();
  await db.update(workflowStepRuns).set({ status: "failed", completedAt: now(), retryCount: 0 })
    .where(eq(workflowStepRuns.id, world.stepRunId));
  const cardId = await addCard(world, await addEvent(world, { type: REPORT }));
  return { world, cardId, steps: [{ id: "step-a", name: "A", agentId: world.agentId, dependencies: [] }] };
}

describeEP("operator decision run-resume failure escalation cancellation", () => {
  it("recoverTerminalRun atomically cancels a dead-target escalation card with one structured audit row", async () => {
    const world = await seedFailed();
    const cardId = await addCard(world, await addEvent(world));
    const result = await recoverTerminalRun(db, recoverInput(world));
    expect(result.kind).toBe("recovered");
    await expectCancelled(cardId, world.runId, "recoverTerminalRun");
  });

  it("checkpoint continue and rerun_step cancel terminal-report cards in the same commit", async () => {
    const continued = await seedCheckpoint();
    const out = await continueCheckpointRun(db, { runId: continued.world.runId, companyId: continued.world.companyId, steps: continued.steps });
    expect(out.reopenedStepRunIds).toEqual([continued.world.stepRunId]);
    await expectCancelled(continued.cardId, continued.world.runId, "recoverTerminalRun");
    const rerun = await seedCheckpoint();
    const out2 = await rerunCheckpointStep(db, { runId: rerun.world.runId, companyId: rerun.world.companyId,
      stepRunId: rerun.world.stepRunId, stepId: "step-a", steps: rerun.steps });
    expect(out2?.retryCount).toBe(1);
    await expectCancelled(rerun.cardId, rerun.world.runId, "recoverTerminalRun");
  });

  it("helper and recovery-key retries are idempotent and never duplicate audit rows", async () => {
    const world = await seedFailed();
    const cardId = await addCard(world, await addEvent(world));
    expect((await recoverTerminalRun(db, recoverInput(world, "p053-key"))).kind).toBe("recovered");
    await db.transaction(async (tx) => {
      const input = { companyId: world.companyId, missionId: world.missionId, workflowRunId: world.runId, trigger: "test", now: now() };
      expect((await cancelRunFailureEscalationCardsForResumedRun(tx, input)).cancelled).toBe(0);
      expect((await cancelRunFailureEscalationCardsForResumedRun(tx, input)).cancelled).toBe(0);
    });
    expect((await recoverTerminalRun(db, recoverInput(world, "p053-key"))).kind).toBe("already_consumed");
    expect(await audits(cardId)).toHaveLength(1);
  });

  it("sweep backfills a legacy already-running resume using structured event and run evidence", async () => {
    const world = await seedFailed();
    const cardId = await addCard(world, await addEvent(world));
    await markRunStatus(db, world.runId, "running");
    await db.update(workflowRuns).set({ completedAt: null }).where(eq(workflowRuns.id, world.runId));
    await markPostCardProgress(world.stepRunId, cardId);
    await expect(sweepTerminalAnchorDeadCards(db, now())).resolves.toEqual({ checked: 1, cancelled: 1 });
    await expectCancelled(cardId, world.runId, "dead_card_sweep");
  });

  it("terminal-report event with no corroborating run id is preserved as pending", async () => {
    const world = await seedFailed();
    const eventId = await addEvent(world, { type: REPORT, runId: null, payload: { status: "reported" } });
    const cardId = await addCard(world, eventId);
    expect((await recoverTerminalRun(db, recoverInput(world))).kind).toBe("recovered");
    await expect(sweepRunFailureEscalationCardsAfterResume(db, { now: now(), batchLimit: 25 })).resolves.toMatchObject({ checked: 0, cancelled: 0, errors: 0 });
    expect((await cardRow(cardId)).status).toBe("pending");
    expect(await audits(cardId)).toHaveLength(0);
  });

  it("sweep keyset-pages past 26 non-eligible moi1 cards to cancel a later stale escalation", async () => {
    const world = await seedFailed();
    const preserved: string[] = [];
    for (let i = 1; i <= 26; i += 1) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      preserved.push(await addCard(world, randomUUID(), { id }));
    }
    const staleId = await addCard(world, await addEvent(world), { id: "ffffffff-ffff-4fff-bfff-ffffffffffff" });
    await markRunStatus(db, world.runId, "running");
    await db.update(workflowRuns).set({ completedAt: null }).where(eq(workflowRuns.id, world.runId));
    await markPostCardProgress(world.stepRunId, staleId);
    const result = await sweepRunFailureEscalationCardsAfterResume(db, { now: now(), batchLimit: 25 });
    expect(result).toMatchObject({ checked: 1, cancelled: 1, cancelledIds: [staleId], errors: 0 });
    for (const id of preserved) expect((await cardRow(id)).status).toBe("pending");
    await expectCancelled(staleId, world.runId, "dead_card_sweep");
  });

  it("fails closed for non-escalation events, malformed provenance, natural-language-only run ids, and sibling bindings", async () => {
    const world = await seedFailed();
    const validEvent = await addEvent(world);
    const otherMission = randomUUID();
    await db.insert(missions).values({ id: otherMission, companyId: world.companyId, ownerAgentId: world.agentId, title: "other" });
    const crossMissionEvent = await addEvent(world, { missionId: otherMission });
    const missingEvent = randomUUID();
    const ids: string[] = [];
    for (const type of ["mission_owner_choice", "mission_owner_request_input", "approval_required", "workflow_restart", "workflow_qa", "budget_hard_stop"]) {
      ids.push(await addCard(world, await addEvent(world, { type }), { title: `${type} ${world.runId}` }));
    }
    ids.push(await addCard(world, await addEvent(world), { sourceType: "terminal_mission_report_v1" }));
    ids.push(await addCard(world, await addEvent(world), { title: `run ${world.runId}`, description: `only prose ${world.runId}`,
      sourceContext: { missionId: world.missionId, workflowRunId: null, targetSnapshot: {}, decisionKind: "p053-test", humanCardTargetKey: randomUUID() } }));
    ids.push(await addCard(world, missingEvent));
    ids.push(await addCard(world, crossMissionEvent));
    const otherCompany = randomUUID();
    await db.insert(companies).values({ id: otherCompany, name: "Other Co", issuePrefix: `OC${otherCompany.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    ids.push(await addCard(world, await addEvent(world, { companyId: otherCompany, missionId: otherMission })));
    ids.push(await addCard(world, await addEvent(world, { payload: { kind: "wrong_kind", loopKey: "x" } })));
    ids.push(await addCard(world, await addEvent(world, { payload: { kind: DEAD, loopKey: "" } })));
    ids.push(await addCard(world, await addEvent(world, { type: REPORT, payload: { workflowRunId: randomUUID(), failedRuns: [{ id: randomUUID() }] } })));
    ids.push(await addCard(world, await addEvent(world), { sourceContext: { missionId: world.missionId, workflowRunId: world.runId,
      targetSnapshot: { workflowRunId: randomUUID() }, decisionKind: "p053-test", humanCardTargetKey: randomUUID() } }));
    ids.push(await addCard(world, await addEvent(world), { sourceContext: { missionId: world.missionId, workflowRunId: randomUUID(),
      targetSnapshot: {}, decisionKind: "p053-test", humanCardTargetKey: randomUUID() } }));
    ids.push(await addCard(world, validEvent, { requestKey: `not-moi:${validEvent}` }));
    expect((await recoverTerminalRun(db, recoverInput(world))).kind).toBe("recovered");
    for (const id of ids) {
      expect((await cardRow(id)).status).toBe("pending");
      expect(await audits(id)).toHaveLength(0);
    }
  });

  it("resolved and already-cancelled cards remain unchanged with no additional cancellation audit", async () => {
    const world = await seedFailed();
    const eventId = await addEvent(world);
    const cancelled = await addCard(world, eventId);
    const resolved = await addCard(world, await addEvent(world));
    await db.update(operatorDecisions).set({ status: "cancelled", cancelledAt: now() }).where(eq(operatorDecisions.id, cancelled));
    await db.update(operatorDecisions).set({ status: "resolved", result: { actionId: "submit", outcome: "submit", selectedOptionIds: ["yes"], comment: null },
      resolvedByUserId: "user", resolvedAt: now() }).where(eq(operatorDecisions.id, resolved));
    expect((await recoverTerminalRun(db, recoverInput(world))).kind).toBe("recovered");
    expect((await cardRow(cancelled)).status).toBe("cancelled");
    expect((await cardRow(resolved)).status).toBe("resolved");
    expect(await audits(cancelled)).toHaveLength(0);
    expect(await audits(resolved)).toHaveLength(0);
  });

  it("outer transaction rollback rolls back card cancellation, authority, and run resume together", async () => {
    const world = await seedFailed();
    const cardId = await addCard(world, await addEvent(world));
    const marker = new Error("p053-rollback");
    await expect(db.transaction(async (tx) => {
      const result = await recoverTerminalRun(tx as unknown as Db, recoverInput(world));
      expect(result.kind).toBe("recovered");
      const [inTxCard] = await tx.select().from(operatorDecisions).where(eq(operatorDecisions.id, cardId));
      expect(inTxCard!.status).toBe("cancelled");
      throw marker;
    })).rejects.toBe(marker);
    expect((await cardRow(cardId)).status).toBe("pending");
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, world.runId));
    expect(run!.status).toBe("failed");
    expect(await audits(cardId)).toHaveLength(0);
  });

  it("concurrent human resolve versus recovery has one pending-CAS winner and no double cancellation audit", async () => {
    const world = await seedFailed();
    const cardId = await addCard(world, await addEvent(world));
    const resolving = operatorDecisionWriteService(db).resolve(cardId, { actionId: "submit", selectedOptionIds: ["yes"], comment: null }, "board-user");
    const recovering = recoverTerminalRun(db, recoverInput(world));
    const settled = await Promise.allSettled([resolving, recovering]);
    const deadlock = settled.find((row) => row.status === "rejected" && String(row.reason).includes("40P01"));
    expect(deadlock).toBeUndefined();
    expect(["resolved", "cancelled"]).toContain((await cardRow(cardId)).status);
    expect((await audits(cardId)).filter((row) => row.action === "operator_decision.cancelled").length).toBeLessThanOrEqual(1);
  });

  it("opposite-arrival-order recovery/resolve stress serializes without SQLSTATE 40P01", async () => {
    for (const order of ["resolve-first", "recover-first"]) {
      const world = await seedFailed();
      const cardId = await addCard(world, await addEvent(world));
      const resolve = () => withResumeSerialization(db, { companyId: world.companyId, missionId: world.missionId, runId: world.runId }, async ({ tx }) => {
        await tx.update(operatorDecisions).set({ status: "resolved", result: { actionId: "submit", outcome: "submit", selectedOptionIds: ["yes"], comment: null },
          resolvedByUserId: "board-user", resolvedAt: now(), updatedAt: now() })
          .where(and(eq(operatorDecisions.id, cardId), eq(operatorDecisions.status, "pending")));
      });
      const recover = () => recoverTerminalRun(db, recoverInput(world));
      const settled = await Promise.allSettled(order === "resolve-first" ? [resolve(), recover()] : [recover(), resolve()]);
      for (const row of settled) if (row.status === "rejected") expect(String(row.reason)).not.toContain("40P01");
    }
  });

  it("terminal-report card stays pending for timed_out and is cancelled only after leaving failed/timed_out", async () => {
    // workflow_runs currently excludes timed_out for new rows; this disposable embedded clone drops
    // the check only to emulate legacy terminal-report rows that the sweep contract still handles.
    await db.$client`alter table workflow_runs drop constraint if exists workflow_runs_status_check`;
    const world = await seedFailed();
    const cardId = await addCard(world, await addEvent(world, { type: REPORT }));
    await markRunStatus(db, world.runId, "timed_out");
    await expect(sweepTerminalAnchorDeadCards(db, now())).resolves.toEqual({ checked: 1, cancelled: 0 });
    expect((await cardRow(cardId)).status).toBe("pending");
    await markRunStatus(db, world.runId, "running");
    await markPostCardProgress(world.stepRunId, cardId);
    await expect(sweepTerminalAnchorDeadCards(db, now())).resolves.toEqual({ checked: 1, cancelled: 1 });
    await expectCancelled(cardId, world.runId, "dead_card_sweep");
  });
});
