// [purpose] CP2 Stage 3 + S1-17 (Bug C1 + C2) embedded-PG regression tests:
//   C1: a running stepRun with an orphaned workflowRetry.state='dispatching' is reverted
//       to pending+waiting (re-dispatchable, CAS-fenced) whenever its issue still exists:
//       todo/in_progress directly, and done/cancelled/blocked/in_review after the run sync
//       settles them first (a step the sync cannot move is reverted too — fk_e729c12a28a4).
//       Only a running step without an issue keeps `cleared`.
//   C2: dead_card_sweep requires post-card execution progress on active (running/pending) runs.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog, agentWakeupRequests, createDb, heartbeatRuns, operatorDecisions,
  workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { cleanupTerminalBoundaryTables, seedBoundaryWorld, type BoundaryWorld } from "./helpers/run-terminal-boundary-fixture.js";
import { markRunStatus } from "./helpers/workflow-frozen-execution-fixture.js";
import { reconcileDueWorkflowStepRetries, isStepRunAwaitingRetry } from "../services/workflow/retry-reconciler.js";
import { ORPHAN_DISPATCHING_GRACE_MS } from "../services/workflow/retry-metadata.js";
import { hasPendingWorkflowRetryAuthority } from "../services/workflow/workflow-retry-in-flight.js";
import { sweepTerminalAnchorDeadCards } from "../services/operator-decision-dead-card-sweep.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
const DEAD = "mission_owner_dead_target_escalation";
const REPORT = "terminal_mission_human_operator_report";
const definition = {
  options: [{ id: "yes", label: "Yes", description: null, facts: [], evidenceRefs: [] }],
  actions: [{ id: "submit", label: "Submit", outcome: "submit", tone: "primary", requiresSelection: true }],
  selection: { min: 1, max: 1 }, comment: { mode: "optional", label: null, placeholder: null, maxLength: 100 },
  approvedScope: [], forbiddenScope: [],
} as const;

const dispatchingMetadata = (dispatchingAt: Date) => ({
  keep: true,
  workflowRetryDispatchingAt: dispatchingAt.toISOString(),
  workflowRetry: {
    state: "dispatching" as const, retryNumber: 1, maxRetries: 2,
    nextEligibleAt: dispatchingAt.toISOString(), sourceRequestId: "req-prev",
    sourceCompletedAt: dispatchingAt.toISOString(), lastErrorSummary: "timeout",
  },
});

describeEP("Bug C: running orphan dispatching cleanup and dead_card_sweep post-card progress", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("cp2-bug-c-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb.cleanup(); });
  beforeEach(async () => {
    await db.delete(operatorDecisions);
    await db.delete(workflowTransitionEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await cleanupTerminalBoundaryTables(db);
  });

  async function seedRunningDispatchingStep(dispatchingAt: Date) {
    const world = await seedBoundaryWorld(db, { runStatus: "running" });
    await db.update(workflowStepRuns).set({
      status: "running", retryCount: 1, executionGeneration: 2, startedAt: new Date(),
      metadata: dispatchingMetadata(dispatchingAt), lastDispatchAcceptedAt: dispatchingAt,
    }).where(eq(workflowStepRuns.id, world.stepRunId));
    return world;
  }

  // [S1-17 spec 3, fk_e729c12a28a4] issue states settled through the run sync before the
  // revert; only a missing issue ("none") keeps the legacy `cleared` outcome on a running step.
  async function seedRunningDispatchingStepWithIssue(dispatchingAt: Date, issueStatus: "done" | "cancelled" | "blocked" | "in_review" | "none") {
    const world = issueStatus === "none"
      ? await seedBoundaryWorld(db, { runStatus: "running" })
      : await seedBoundaryWorld(db, { runStatus: "running", stepIssueStatus: issueStatus });
    await db.update(workflowStepRuns).set({
      status: "running", retryCount: 1, executionGeneration: 2, startedAt: new Date(),
      metadata: dispatchingMetadata(dispatchingAt), lastDispatchAcceptedAt: dispatchingAt,
      ...(issueStatus === "none" ? { issueId: null } : {}),
    }).where(eq(workflowStepRuns.id, world.stepRunId));
    return world;
  }

  async function readStep(stepRunId: string) {
    const [row] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    return row!;
  }

  async function seedEscalationCard(world: BoundaryWorld, type: typeof DEAD | typeof REPORT = DEAD) {
    const payload = type === DEAD
      ? { kind: DEAD, loopKey: "tool_recovery_target_missing", ownerActionIssueId: randomUUID() }
      : { workflowRunId: world.runId, failedRuns: [{ id: world.runId, status: "failed", errorCode: null }], status: "reported" };
    const [event] = await db.insert(workflowTransitionEvents).values({
      companyId: world.companyId, missionId: world.missionId,
      workflowRunId: type === REPORT ? world.runId : null,
      eventType: type, layer: "test", decision: "escalate", payload,
    }).returning();
    const [card] = await db.insert(operatorDecisions).values({
      companyId: world.companyId, requestKey: `moi1:${event!.id}`, requestHash: randomUUID(),
      priority: "high", interactionType: "single_select", title: "Backstop", description: "bug c2",
      sourceType: "mission_owner_human_input", sourceId: event!.id,
      sourceContext: {
        missionId: world.missionId, workflowId: null, workflowRunId: world.runId, artifactRefs: [],
        targetSnapshot: { workflowRunId: world.runId }, decisionKind: "cp2-c2", humanCardTargetKey: randomUUID(),
      },
      requestedByAgentId: world.agentId, definition, continuationMode: "issue_current_assignee",
    }).returning();
    return card!;
  }

  async function readCard(cardId: string) {
    const [row] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, cardId));
    return row!;
  }

  async function cancelAudits(cardId: string) {
    return db.select().from(activityLog).where(and(
      eq(activityLog.entityType, "operator_decision"),
      eq(activityLog.entityId, cardId),
      eq(activityLog.action, "operator_decision.cancelled"),
    ));
  }

  it("Bug C1: reverts an orphaned dispatching retry on a running step with an in_progress issue to pending+waiting via CAS, emits distinct audit, and restores retry authority", async () => {
    const old = new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 5_000);
    const world = await seedRunningDispatchingStep(old);
    const before = await readStep(world.stepRunId);
    expect(hasPendingWorkflowRetryAuthority(before)).toBe(true);
    expect(isStepRunAwaitingRetry(before.metadata)).toBe(true);

    const first = await reconcileDueWorkflowStepRetries(db, new Date());
    expect(first).toContainEqual({
      runId: world.runId, action: "recovered",
      reason: "orphaned dispatching workflow retry reverted to waiting",
    });
    await reconcileDueWorkflowStepRetries(db, new Date());

    const after = await readStep(world.stepRunId);
    const meta = after.metadata as Record<string, unknown>;
    expect(after.status).toBe("pending");
    expect(after.retryCount).toBe(1);
    // step-retry-scheduler semantics: running → pending clears the attempt start time.
    expect(after.startedAt).toBeNull();
    expect(meta.keep).toBe(true);
    expect(meta.workflowRetry).toMatchObject({ state: "waiting", retryNumber: 1, maxRetries: 2 });
    expect(meta).not.toHaveProperty("workflowRetryDispatchingAt");
    expect(hasPendingWorkflowRetryAuthority(after)).toBe(true);
    expect(isStepRunAwaitingRetry(after.metadata)).toBe(true);

    const events = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowStepRunId, world.stepRunId),
      eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_reverted"),
    ));
    expect(events).toHaveLength(1);
    expect(events[0]!.idempotencyKey)
      .toBe(`workflow-retry-dispatching-orphan:${world.stepRunId}:1:2:${old.toISOString()}`);
    expect(events[0]!.fromStatus).toBe("running");
    expect(events[0]!.toStatus).toBe("pending");
  });

  it("Bug C1: settles a lost running step whose issue is done, cancelled, blocked or in_review through the run sync; only a missing issue keeps the cleared outcome", async () => {
    for (const issueStatus of ["done", "cancelled", "blocked", "in_review"] as const) {
      const old = new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 5_000);
      const world = await seedRunningDispatchingStepWithIssue(old, issueStatus);

      await reconcileDueWorkflowStepRetries(db, new Date());

      const after = await readStep(world.stepRunId);
      const meta = after.metadata as Record<string, unknown>;
      // Rule 1: the issue can no longer be woken, so the orphan pass settles the run
      // through syncWorkflowRunState before the retry record is ever touched. The step
      // ends in the sync's own terminal state instead of staying running without a retry.
      expect(after.status).toBe(issueStatus === "done" ? "completed" : "failed");
      expect(after.startedAt).not.toBeNull();
      expect(after.completedAt).not.toBeNull();
      expect(after.retryCount).toBe(1);
      expect(meta.keep).toBe(true);
      if (issueStatus === "done") {
        expect(meta.workflowRetry).toBeUndefined();
        expect(isStepRunAwaitingRetry(after.metadata)).toBe(false);
      } else {
        // This fixture has no step definition, so the retry pass cannot re-arm or exhaust
        // the failed step; the dispatching record is left exactly as the sync wrote it.
        expect(meta.workflowRetry).toMatchObject({ state: "dispatching", retryNumber: 1, maxRetries: 2 });
        expect(meta.workflowRetryDispatchingAt).toBe(old.toISOString());
        expect(isStepRunAwaitingRetry(after.metadata)).toBe(true);
      }
      expect(hasPendingWorkflowRetryAuthority(after)).toBe(false);
      const events = await db.select().from(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.workflowStepRunId, world.stepRunId),
        eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_cleared"),
      ));
      expect(events).toHaveLength(0);
      const reverted = await db.select().from(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.workflowStepRunId, world.stepRunId),
        eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_reverted"),
      ));
      expect(reverted).toHaveLength(0);
    }

    // Without an issue the step cannot be settled by the run sync, so every present
    // assertion of the legacy cleared outcome is kept.
    const old = new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 5_000);
    const world = await seedRunningDispatchingStepWithIssue(old, "none");

    await reconcileDueWorkflowStepRetries(db, new Date());

    const after = await readStep(world.stepRunId);
    const meta = after.metadata as Record<string, unknown>;
    expect(after.status).toBe("running");
    expect(after.startedAt).not.toBeNull();
    expect(after.retryCount).toBe(1);
    expect(meta.keep).toBe(true);
    expect(meta).not.toHaveProperty("workflowRetry");
    expect(meta).not.toHaveProperty("workflowRetryDispatchingAt");
    expect(hasPendingWorkflowRetryAuthority(after)).toBe(false);
    expect(isStepRunAwaitingRetry(after.metadata)).toBe(false);
    const events = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowStepRunId, world.stepRunId),
      eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_cleared"),
    ));
    expect(events).toHaveLength(1);
    expect(events[0]!.idempotencyKey)
      .toBe(`workflow-retry-dispatching-orphan-cleared:${world.stepRunId}:1:2`);
    expect(events[0]!.fromStatus).toBe("running");
    expect(events[0]!.toStatus).toBe("running");
  });

  it("Bug C1: preserves dispatching retry on a running step while a live heartbeat or unclosed wakeup exists", async () => {
    const old = new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 5_000);
    const withHb = await seedRunningDispatchingStep(old);
    await db.insert(heartbeatRuns).values({
      companyId: withHb.companyId, agentId: withHb.agentId, workflowStepRunId: withHb.stepRunId,
      status: "running", invocationSource: "test",
    });
    const withWake = await seedRunningDispatchingStep(old);
    await db.insert(agentWakeupRequests).values({
      companyId: withWake.companyId, agentId: withWake.agentId, source: "test", status: "queued",
      workflowRunId: withWake.runId, workflowStepRunId: withWake.stepRunId, requestKind: "workflow_resume",
    });

    await reconcileDueWorkflowStepRetries(db, new Date());

    for (const w of [withHb, withWake]) {
      const step = await readStep(w.stepRunId);
      const meta = step.metadata as Record<string, any>;
      expect(meta.workflowRetry?.state).toBe("dispatching");
      expect(meta.workflowRetryDispatchingAt).toBeTruthy();
      expect(hasPendingWorkflowRetryAuthority(step)).toBe(true);
    }
    const cleared = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_cleared"),
      eq(workflowTransitionEvents.companyId, withHb.companyId),
    ));
    const reverted = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_reverted"),
      eq(workflowTransitionEvents.companyId, withHb.companyId),
    ));
    expect(cleared).toHaveLength(0);
    expect(reverted).toHaveLength(0);
  });

  it("Bug C2: dead_card_sweep preserves backstop card on wedged running run without post-card progress, then cancels after dispatch or heartbeat", async () => {
    const world = await seedBoundaryWorld(db, { runStatus: "running" });
    const preCard = new Date(Date.now() - 30_000);
    await db.update(workflowStepRuns).set({ lastDispatchAcceptedAt: preCard }).where(eq(workflowStepRuns.id, world.stepRunId));
    await db.insert(heartbeatRuns).values({
      companyId: world.companyId, agentId: world.agentId, workflowStepRunId: world.stepRunId,
      status: "failed", invocationSource: "test", startedAt: preCard,
    });
    const card = await seedEscalationCard(world, DEAD);

    await expect(sweepTerminalAnchorDeadCards(db, new Date())).resolves.toEqual({ checked: 1, cancelled: 0 });
    expect((await readCard(card.id)).status).toBe("pending");
    expect(await cancelAudits(card.id)).toHaveLength(0);

    // Post-card step dispatch proves real execution progress -> cancels card
    const afterCard = new Date(card.createdAt.getTime() + 1_000);
    await db.update(workflowStepRuns).set({ lastDispatchAcceptedAt: afterCard }).where(eq(workflowStepRuns.id, world.stepRunId));
    await expect(sweepTerminalAnchorDeadCards(db, new Date())).resolves.toEqual({ checked: 1, cancelled: 1 });
    expect((await readCard(card.id)).status).toBe("cancelled");
    expect((await cancelAudits(card.id))[0]!.details).toMatchObject({
      reason: `superseded_by_workflow_run_resumed:${world.runId}`,
    });

    // Separate wedged run cancelled only once a post-card heartbeat starts
    const world2 = await seedBoundaryWorld(db, { runStatus: "running" });
    const card2 = await seedEscalationCard(world2, REPORT);
    await expect(sweepTerminalAnchorDeadCards(db, new Date())).resolves.toEqual({ checked: 1, cancelled: 0 });
    expect((await readCard(card2.id)).status).toBe("pending");
    await db.insert(heartbeatRuns).values({
      companyId: world2.companyId, agentId: world2.agentId, workflowStepRunId: world2.stepRunId,
      status: "running", invocationSource: "test", startedAt: new Date(card2.createdAt.getTime() + 1_000),
    });
    await expect(sweepTerminalAnchorDeadCards(db, new Date())).resolves.toEqual({ checked: 1, cancelled: 1 });
    expect((await readCard(card2.id)).status).toBe("cancelled");
  });

  it("Bug C2: terminal completed and cancelled runs still cancel pending cards immediately without post-card execution", async () => {
    for (const terminalStatus of ["completed", "cancelled"] as const) {
      const world = await seedBoundaryWorld(db, { runStatus: "running" });
      const card = await seedEscalationCard(world, DEAD);
      await markRunStatus(db, world.runId, terminalStatus);
      await expect(sweepTerminalAnchorDeadCards(db, new Date())).resolves.toEqual({ checked: 1, cancelled: 1 });
      expect((await readCard(card.id)).status).toBe("cancelled");
      expect((await cancelAudits(card.id))[0]!.details).toMatchObject({
        reason: `superseded_by_workflow_run_resumed:${world.runId}`,
      });
    }
  });
});
