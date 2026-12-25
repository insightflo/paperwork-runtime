// [purpose] CP2 Stage 3 + S1-17 (Bug C1 + C2) embedded-PG regression tests:
//   C1: a running stepRun with an orphaned workflowRetry.state='dispatching' is reverted
//       to pending+waiting (re-dispatchable, CAS-fenced) whenever its issue still exists:
//       todo/in_progress directly, and done/cancelled/blocked/in_review after the run sync
//       settles them first (a step the sync cannot move is reverted too — fk_e729c12a28a4).
//       Only a running step without an issue keeps `cleared`.
//   C2: dead_card_sweep requires post-card execution progress on active (running/pending) runs.
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentWakeupRequests, companySecrets, createDb, heartbeatRuns, issues, missionSessions,
  operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { cleanupTerminalBoundaryTables, seedBoundaryWorld, type BoundaryWorld } from "./helpers/run-terminal-boundary-fixture.js";
import { markRunStatus } from "./helpers/workflow-frozen-execution-fixture.js";
import { reconcileDueWorkflowStepRetries, isStepRunAwaitingRetry } from "../services/workflow/retry-reconciler.js";
import { reconcileWorkflow } from "../services/workflow/reconciler.js";
import { readWorkflowRetryMetadata } from "../services/workflow/retry-policy.js";
import { ORPHAN_DISPATCHING_GRACE_MS } from "../services/workflow/retry-metadata.js";
import { hasPendingWorkflowRetryAuthority } from "../services/workflow/workflow-retry-in-flight.js";
import { sweepTerminalAnchorDeadCards } from "../services/operator-decision-dead-card-sweep.js";

// Settlement-sync probe (round 3): can be armed to fail the first settlement sync of one
// run, or to run a hook right before it. The failure arm is used by the lost-retry D
// scenario to prove a sync that throws after END is reported by the existing per-row
// catch while the run stays running. The before-hook arm simulates an issue-state change
// landing between settleOrphanedDispatchingRetry's unlocked read and the settle sync (the
// acceptance-C race window) without touching product code; unarmed calls go straight
// through.
const { syncStateProbe } = vi.hoisted(() => ({
  syncStateProbe: {
    failOnceForRunId: null as string | null,
    beforeFirstSyncForRunId: null as string | null,
    beforeFirstSync: null as (() => Promise<void>) | null,
  },
}));
vi.mock("../services/workflow/dag-engine.js", async (original) => {
  const actual = await original<typeof import("../services/workflow/dag-engine.js")>();
  const actualSyncWorkflowRunState = actual.syncWorkflowRunState;
  return {
    ...actual,
    syncWorkflowRunState: (
      db: Parameters<typeof actualSyncWorkflowRunState>[0],
      runId: Parameters<typeof actualSyncWorkflowRunState>[1],
      source?: Parameters<typeof actualSyncWorkflowRunState>[2],
      options?: Parameters<typeof actualSyncWorkflowRunState>[3],
    ) => {
      if (syncStateProbe.failOnceForRunId === runId) {
        syncStateProbe.failOnceForRunId = null;
        return Promise.reject(new Error("injected settlement sync failure"));
      }
      if (syncStateProbe.beforeFirstSyncForRunId === runId && syncStateProbe.beforeFirstSync) {
        const hook = syncStateProbe.beforeFirstSync;
        syncStateProbe.beforeFirstSyncForRunId = null;
        syncStateProbe.beforeFirstSync = null;
        return hook().then(() => actualSyncWorkflowRunState(db, runId, source, options));
      }
      return actualSyncWorkflowRunState(db, runId, source, options);
    },
  };
});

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
    // [round 3] the wake/enqueue paths of the new lost-retry scenarios write activity
    // rows that reference agents and budget bookkeeping that references companies;
    // clear them before the fixture tears those rows down.
    await db.delete(activityLog);
    await db.delete(missionSessions);
    await db.delete(companySecrets);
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

  // ── S1-18 + S1-25 round 3: a lost retry comes back at most three times ──
  //
  // [seed contract] the worlds below seed the step, the issue and the recorded orphan
  //   returns directly (the count is the revert event ledger), keep the definition's
  //   step retryable so the real sync counts the failure, and keep the agent busy so
  //   the launch loop's wake stays queued and no adapter process is ever started.
  const LOST_EVENT = "workflow_retry_lost_attempt_failed";

  interface BoundedWorld extends BoundaryWorld {
    dispatchingAt: Date;
    oldStartedAt: Date;
  }

  async function seedBoundedRetryWorld(opts: {
    issueStatus: string;
    stepStatus: "pending" | "running";
    returns?: number;
    iterationIndex?: number;
    /** Iteration recorded in the seeded return events (defaults to the step's). */
    returnsIterationIndex?: number;
    maxRetries?: number;
    graphWorkProductRequired?: boolean;
    issueCompletedAt?: Date | null;
  }): Promise<BoundedWorld> {
    const maxRetries = opts.maxRetries ?? 2;
    const world = await seedBoundaryWorld(db, { runStatus: "running", stepIssueStatus: opts.issueStatus });
    // A real retryable step definition: the sync's ordinary retry pass counts the
    // ended attempt and schedules the next number.
    await db.update(workflowDefinitions).set({ stepsJson: [{
      id: "step-a", name: "Worker", agentId: world.agentId, dependencies: [],
      onFailure: "retry", maxRetries, graphRetryDelaySeconds: 0,
      ...(opts.graphWorkProductRequired ? { graphWorkProductRequired: true } : {}),
    }] }).where(eq(workflowDefinitions.id, world.workflowId));
    // Busy agent: the launch loop's wake stays queued (runId null), never claimed.
    await db.insert(heartbeatRuns).values({
      companyId: world.companyId, agentId: world.agentId, status: "running",
      invocationSource: "test", startedAt: new Date(), contextSnapshot: { missionId: randomUUID() },
    });
    const dispatchingAt = new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 60_000);
    const oldStartedAt = new Date(Date.now() - 70 * 60_000);
    await db.update(workflowRuns).set({ startedAt: oldStartedAt })
      .where(eq(workflowRuns.id, world.runId));
    await db.update(workflowStepRuns).set({
      status: opts.stepStatus, retryCount: 1, executionGeneration: 2,
      iterationIndex: opts.iterationIndex ?? 0,
      startedAt: opts.stepStatus === "running" ? new Date() : null,
      metadata: dispatchingMetadata(dispatchingAt), lastDispatchAcceptedAt: dispatchingAt,
    }).where(eq(workflowStepRuns.id, world.stepRunId));
    if (opts.issueCompletedAt !== undefined) {
      await db.update(issues).set({ completedAt: opts.issueCompletedAt })
        .where(eq(issues.id, world.stepIssueId));
    }
    // Workflow issues carry their assignee: the wake path then never rewrites the
    // issue row while the test holds other locks.
    await db.update(issues).set({ assigneeAgentId: world.agentId })
      .where(eq(issues.id, world.stepIssueId));
    // The recorded returns of this retry number, exactly as the revert ledger writes them.
    for (let index = 0; index < (opts.returns ?? 0); index++) {
      await db.insert(workflowTransitionEvents).values({
        companyId: world.companyId, workflowRunId: world.runId,
        workflowStepRunId: world.stepRunId, issueId: world.stepIssueId,
        executionGeneration: 2, eventType: "workflow_retry_dispatching_orphan_reverted",
        layer: "workflow_retry", fromStatus: "running", toStatus: "pending",
        decision: "retry", reason: "orphaned_dispatching_retry_reverted",
        reasonCode: "workflow_retry_dispatching_orphan_reverted",
        idempotencyKey: `seed-return:${world.stepRunId}:${index}`,
        payload: {
          retryNumber: 1, maxRetries, revertedAt: dispatchingAt.toISOString(),
          iterationIndex: opts.returnsIterationIndex ?? opts.iterationIndex ?? 0,
        },
      });
    }
    return { ...world, dispatchingAt, oldStartedAt };
  }

  async function lostEvents(world: BoundaryWorld) {
    return db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowStepRunId, world.stepRunId),
      eq(workflowTransitionEvents.eventType, LOST_EVENT),
    ));
  }
  async function revertedEvents(world: BoundaryWorld) {
    // Only events written by the reconciler itself: the seeded ledger rows are excluded.
    return db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowStepRunId, world.stepRunId),
      eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_reverted"),
      sql`${workflowTransitionEvents.idempotencyKey} not like 'seed-return:%'`,
    ));
  }
  async function nextNumberWakes(world: BoundaryWorld) {
    return db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, world.companyId),
      eq(agentWakeupRequests.workflowStepRunId, world.stepRunId),
      eq(agentWakeupRequests.idempotencyKey, `workflow-step-retry:${world.stepRunId}:2`),
    ));
  }

  // [S1-35 rule 1] The cancelled-issue outcome of an ended attempt: the retry pass
  // refuses a cancelled issue (no new number; the mark is removed as a terminal attempt).
  async function expectCancelledAttemptEnded(world: BoundedWorld, expectedLostEvents: number) {
    const step = await readStep(world.stepRunId);
    expect(step.status).toBe("failed");
    expect(step.retryCount).toBe(1);
    expect((step.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();
    expect(step.metadata as Record<string, unknown>).toHaveProperty("workflowRetryAttempts");
    expect(await lostEvents(world)).toHaveLength(expectedLostEvents);
    expect(await revertedEvents(world)).toHaveLength(0);
    expect(await nextNumberWakes(world)).toHaveLength(0);
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, world.runId));
    expect(run!.status).toBe("failed");
  }

  // [rule 1] below the limit every returnable issue state goes back to waiting, also for
  // a running step with a backlog issue (nothing is started from backlog, so it cannot
  // be lost again either).
  it("round 3 rule 1: a running step with a backlog issue below the limit returns to waiting", async () => {
    const world = await seedBoundedRetryWorld({ issueStatus: "backlog", stepStatus: "running", returns: 2 });

    await reconcileDueWorkflowStepRetries(db, new Date());

    const step = await readStep(world.stepRunId);
    expect(step.status).toBe("pending");
    expect(step.startedAt).toBeNull();
    expect((step.metadata as Record<string, unknown>).workflowRetry)
      .toMatchObject({ state: "waiting", retryNumber: 1, maxRetries: 2 });
    expect(await lostEvents(world)).toHaveLength(0);
  });

  // [A / rule 3] at the limit the attempt ends in one transaction — without a sync
  // before it for todo, in_progress and backlog — and the ordinary retry pass then
  // counts it (rule 4): the next number is scheduled and dispatched through the
  // ordinary wake path.
  for (const issueStatus of ["todo", "in_progress", "backlog"] as const) {
    for (const stepStatus of ["pending", "running"] as const) {
      it(`round 3 A: at the limit a ${stepStatus} step with a ${issueStatus} issue ends as one counted failure`, async () => {
        const world = await seedBoundedRetryWorld({ issueStatus, stepStatus, returns: 3 });

        await reconcileDueWorkflowStepRetries(db, new Date());

        const step = await readStep(world.stepRunId);
        const meta = step.metadata as Record<string, unknown>;
        expect(await lostEvents(world)).toHaveLength(1);
        const [event] = await lostEvents(world);
        expect(event!.fromStatus).toBe(stepStatus);
        expect(event!.toStatus).toBe("failed");
        // The retry mark and retryCount are unchanged by END itself; the sync's retry
        // pass then schedules and dispatches the next number.
        expect(step.retryCount).toBe(2);
        expect(readWorkflowRetryMetadata(meta.workflowRetry))
          .toMatchObject({ state: "dispatching", retryNumber: 2, maxRetries: 2 });
        expect(await revertedEvents(world)).toHaveLength(0);
        // END removed the issue's completion; the next number then checks the issue
        // out again (the blocked write itself is asserted in the D scenario, where the
        // counting sync throws and nothing is dispatched).
        const [issue] = await db.select().from(issues).where(eq(issues.id, world.stepIssueId));
        expect(issue!.completedAt).toBeNull();
        // Binding note 3: the activity log entry. (The dispatch error fields are
        // asserted in the D scenario, where the counting sync throws and the scheduler
        // reset has not run yet.)
        const [audit] = await db.select().from(activityLog).where(and(
          eq(activityLog.companyId, world.companyId),
          eq(activityLog.action, "workflow.retry_lost_attempt_failed"),
          eq(activityLog.entityType, "workflow_step_run"),
          eq(activityLog.entityId, world.stepRunId),
        ));
        expect(audit).toBeTruthy();
        // startedAt is refreshed in the same commit, so neither the 5-minute deadlock
        // check nor the 60-minute stuck check can end the run before the counting.
        const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, world.runId));
        expect(run!.status).toBe("running");
        expect(run!.startedAt!.getTime()).toBeGreaterThan(world.oldStartedAt.getTime());
        // One wake for the next number through the ordinary dispatch path.
        expect(await nextNumberWakes(world)).toHaveLength(1);
      });
    }
  }

  // [A / rule 2] a pending step at the limit whose done issue carries the evidence
  // completes through the sync; END is never needed.
  it("round 3 B: a pending step at the limit whose done issue has its evidence completes through the sync", async () => {
    const world = await seedBoundedRetryWorld({ issueStatus: "done", stepStatus: "pending", returns: 3 });

    await reconcileDueWorkflowStepRetries(db, new Date());

    const step = await readStep(world.stepRunId);
    expect(step.status).toBe("completed");
    expect(step.completedAt).not.toBeNull();
    expect((step.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();
    expect(await lostEvents(world)).toHaveLength(0);
    expect(await revertedEvents(world)).toHaveLength(0);
    expect(await nextNumberWakes(world)).toHaveLength(0);
  });

  // [B] a pending step at the limit whose done issue lacks the required work product
  // cannot be completed by the sync (the dependency gate holds it); END ends it.
  it("round 3 B: a pending step at the limit without the required work product ends as one counted failure", async () => {
    const world = await seedBoundedRetryWorld({
      issueStatus: "done", stepStatus: "pending", returns: 3,
      graphWorkProductRequired: true, issueCompletedAt: new Date(Date.now() - 10 * 60_000),
    });

    await reconcileDueWorkflowStepRetries(db, new Date());

    const step = await readStep(world.stepRunId);
    expect(await lostEvents(world)).toHaveLength(1);
    expect(step.retryCount).toBe(2);
    expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry))
      .toMatchObject({ retryNumber: 2, maxRetries: 2 });
    const [issue] = await db.select().from(issues).where(eq(issues.id, world.stepIssueId));
    expect(issue!.completedAt).toBeNull();
  });

  // [G] a rework iteration: the sync skips a pending rework step awaiting the issue
  // (dag-rework-observation), so END must end it; and the return count is per
  // iteration (binding note 1), so three iteration-0 returns do not bound iteration 1.
  it("round 3 G: an iteration-1 pending step at the limit with a done issue is ended by END, not by the sync", async () => {
    const world = await seedBoundedRetryWorld({
      issueStatus: "done", stepStatus: "pending", returns: 3, iterationIndex: 1,
      issueCompletedAt: new Date(Date.now() - 10 * 60_000),
    });

    await reconcileDueWorkflowStepRetries(db, new Date());

    const step = await readStep(world.stepRunId);
    expect(await lostEvents(world)).toHaveLength(1);
    expect(step.retryCount).toBe(2);
    expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry))
      .toMatchObject({ retryNumber: 2, maxRetries: 2 });
    expect(await revertedEvents(world)).toHaveLength(0);
  });

  it("round 3 G: three returns of iteration 0 do not bound the iteration-1 attempt", async () => {
    const world = await seedBoundedRetryWorld({
      issueStatus: "todo", stepStatus: "pending", returns: 3,
      iterationIndex: 1, returnsIterationIndex: 0,
    });

    await reconcileDueWorkflowStepRetries(db, new Date());

    // Rule 1 applies: the iteration-1 attempt has zero recorded returns, so it goes
    // back to waiting instead of being ended (the same pass may already re-dispatch it).
    const step = await readStep(world.stepRunId);
    expect(step.status).toBe("pending");
    expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry))
      .toMatchObject({ retryNumber: 1, maxRetries: 2 });
    expect(await lostEvents(world)).toHaveLength(0);
    const returns = await revertedEvents(world);
    expect(returns).toHaveLength(1);
    expect((returns[0]!.payload as Record<string, unknown>).iterationIndex).toBe(1);
  });

  // [rule 2] at the limit with done, blocked, cancelled or in_review the sync runs
  // first: it completes the done step with evidence and fails the others, which the
  // ordinary retry pass then counts.
  for (const issueStatus of ["blocked", "in_review", "cancelled"] as const) {
    for (const stepStatus of ["pending", "running"] as const) {
      it(`round 3 rule 2: at the limit a ${stepStatus} step with a ${issueStatus} issue is failed and counted by the sync`, async () => {
        const world = await seedBoundedRetryWorld({ issueStatus, stepStatus, returns: 3 });

        await reconcileDueWorkflowStepRetries(db, new Date());

        const step = await readStep(world.stepRunId);
        if (issueStatus === "cancelled") {
          // [S1-35 rule 1] The retry pass refuses a cancelled issue: the attempt ends
          // without a new number instead of re-entering the END → schedule → END loop.
          await expectCancelledAttemptEnded(world, 0);
          return;
        }
        expect(step.status).toBe("pending");
        expect(step.retryCount).toBe(2);
        expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry))
          .toMatchObject({ retryNumber: 2, maxRetries: 2 });
        expect(await lostEvents(world)).toHaveLength(0);
        expect(await revertedEvents(world)).toHaveLength(0);
        if (issueStatus === "blocked") {
          expect(await nextNumberWakes(world)).toHaveLength(1);
        } else {
          // in_review: the waiting retry is not started, as on main.
          expect(await nextNumberWakes(world)).toHaveLength(0);
        }
      });
    }
  }

  // [F] a live run or a live wake at the limit changes nothing.
  it("round 3 F: a live heartbeat or open wake at the limit means no change", async () => {
    const withRun = await seedBoundedRetryWorld({ issueStatus: "todo", stepStatus: "pending", returns: 3 });
    await db.insert(heartbeatRuns).values({
      companyId: withRun.companyId, agentId: withRun.agentId,
      workflowStepRunId: withRun.stepRunId, issueId: withRun.stepIssueId,
      status: "running", invocationSource: "test", startedAt: new Date(),
    });
    const withWake = await seedBoundedRetryWorld({ issueStatus: "todo", stepStatus: "pending", returns: 3 });
    await db.insert(agentWakeupRequests).values({
      companyId: withWake.companyId, agentId: withWake.agentId, source: "test", status: "queued",
      workflowRunId: withWake.runId, workflowStepRunId: withWake.stepRunId,
      issueId: withWake.stepIssueId, requestKind: "workflow_resume",
    });

    await reconcileDueWorkflowStepRetries(db, new Date());

    for (const world of [withRun, withWake]) {
      const step = await readStep(world.stepRunId);
      expect(step.status).toBe("pending");
      expect((step.metadata as Record<string, unknown>).workflowRetry)
        .toMatchObject({ state: "dispatching", retryNumber: 1 });
      expect((step.metadata as Record<string, unknown>).workflowRetryDispatchingAt)
        .toBe(world.dispatchingAt.toISOString());
      expect(await lostEvents(world)).toHaveLength(0);
      expect(await revertedEvents(world)).toHaveLength(0);
    }
  });

  // [F] a foreign lock on the issue: END locks the run first and then takes the issue
  // FOR UPDATE SKIP LOCKED, so it must give up for this pass without waiting.
  it("round 3 F: a foreign lock on the issue means no change and no wait; the next pass counts", async () => {
    const world = await seedBoundedRetryWorld({ issueStatus: "todo", stepStatus: "pending", returns: 3 });

    let settled = false;
    const pass = reconcileDueWorkflowStepRetries(db, new Date())
      .then((result) => { settled = true; return result; })
      .finally(() => { settled = true; });
    await db.transaction(async (tx) => {
      await tx.select().from(issues).where(eq(issues.id, world.stepIssueId)).for("update");
      // Let the pass run to its locks. It may never wait on our issue row: END takes it
      // FOR UPDATE SKIP LOCKED and gives up. (If it did wait, the assertion below fails
      // and the rollback releases the pass instead of hanging the test.)
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(settled).toBe(true);
    });
    await pass;

    // END gave up on the locked issue: no change in this pass.
    expect(await lostEvents(world)).toHaveLength(0);
    const step = await readStep(world.stepRunId);
    expect(step.status).toBe("pending");
    expect((step.metadata as Record<string, unknown>).workflowRetry)
      .toMatchObject({ state: "dispatching", retryNumber: 1 });

    await reconcileDueWorkflowStepRetries(db, new Date());
    expect(await lostEvents(world)).toHaveLength(1);
    const counted = await readStep(world.stepRunId);
    expect(counted.retryCount).toBe(2);
    expect(readWorkflowRetryMetadata((counted.metadata as Record<string, unknown>).workflowRetry))
      .toMatchObject({ retryNumber: 2, maxRetries: 2 });
  });

  // [E] two reconcilers at the same moment: one event, one counted failure.
  it("round 3 E: two reconcilers at the limit end the attempt exactly once", async () => {
    const world = await seedBoundedRetryWorld({ issueStatus: "todo", stepStatus: "pending", returns: 3 });

    await Promise.all([
      reconcileDueWorkflowStepRetries(db, new Date()),
      reconcileDueWorkflowStepRetries(db, new Date()),
    ]);

    expect(await lostEvents(world)).toHaveLength(1);
    const step = await readStep(world.stepRunId);
    expect(step.retryCount).toBe(2);
    expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry))
      .toMatchObject({ retryNumber: 2, maxRetries: 2 });
    expect(await nextNumberWakes(world)).toHaveLength(1);
  });

  // [D] the sync after END throws: END stays committed (the attempt is ended), the pass
  // reports the failure through the per-row catch, and the refreshed startedAt keeps
  // the stuck and deadlock checks off the run. The next pass counts exactly once —
  // also when the issue was reopened to todo or in_progress in between (rule 5).
  it("round 3 D: a sync that throws after END leaves the run running; the next pass counts exactly once", async () => {
    for (const reopen of [null, "todo", "in_progress"] as const) {
      const world = await seedBoundedRetryWorld({ issueStatus: "todo", stepStatus: "pending", returns: 3 });
      await db.update(workflowRuns).set({ startedAt: new Date(Date.now() - 70 * 60_000) })
        .where(eq(workflowRuns.id, world.runId));

      syncStateProbe.failOnceForRunId = world.runId;
      await reconcileWorkflow(db, { timeoutMinutes: 60 });
      syncStateProbe.failOnceForRunId = null;

      const failed = await readStep(world.stepRunId);
      expect([reopen, failed.status, failed.retryCount]).toEqual([reopen, "failed", 1]);
      expect((failed.metadata as Record<string, unknown>).workflowRetry)
        .toMatchObject({ state: "dispatching", retryNumber: 1 });
      expect(failed.lastDispatchErrorSummary).toBe("retry_run_lost");
      expect(await lostEvents(world)).toHaveLength(1);
      const [issue] = await db.select().from(issues).where(eq(issues.id, world.stepIssueId));
      expect(issue!.status).toBe("blocked");
      // The run stays running: END refreshed startedAt in the same commit.
      const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, world.runId));
      expect(run!.status).toBe("running");
      expect(run!.startedAt!.getTime()).toBeGreaterThan(world.oldStartedAt.getTime());

      if (reopen) {
        await db.update(issues).set({ status: reopen }).where(eq(issues.id, world.stepIssueId));
      }
      await reconcileWorkflow(db, { timeoutMinutes: 60 });
      await reconcileWorkflow(db, { timeoutMinutes: 60 });

      const step = await readStep(world.stepRunId);
      expect([reopen, step.status, step.retryCount]).toEqual([reopen, "pending", 2]);
      expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry))
        .toMatchObject({ retryNumber: 2, maxRetries: 2 });
      // Exactly one counted failure: the idempotent event and the scheduler CAS keep
      // the reopened variants at one END and one next number.
      expect(await lostEvents(world)).toHaveLength(1);
      expect(await nextNumberWakes(world)).toHaveLength(1);
    }
  });

  // ── verdict fk_c1c9c784f874 round 1 (P1): the unlocked issue read decides the sync ──

  // The lost run of the attempt: failed and finished 10 minutes ago, scoped to the step
  // and its issue, so it is not live but its finishedAt is proof of when the attempt
  // ended (the late-evidence grace reference of END).
  async function seedLostHeartbeatRun(world: BoundaryWorld) {
    await db.insert(heartbeatRuns).values({
      companyId: world.companyId, agentId: world.agentId,
      workflowStepRunId: world.stepRunId, issueId: world.stepIssueId,
      status: "failed", invocationSource: "test",
      startedAt: new Date(Date.now() - 11 * 60_000),
      finishedAt: new Date(Date.now() - 10 * 60_000),
    });
  }

  /**
   * [acceptance C at the limit] Holds the workflow run row FOR UPDATE, lets the pass run
   * until END is genuinely blocked on it (observed through pg_stat_activity), flips the
   * issue to the raced state inside the same transaction and commits: the pass then wakes
   * with a stale unlocked picture (the issue was read as todo) and a locked issue in the
   * raced state. END locks the run first and waits on nothing else, and no earlier part of
   * the pass locks the run row, so the wait is observable exactly at END's run lock.
   */
  async function raceIssueStateUnderEndRunLock(
    world: BoundedWorld,
    racedStatus: "done" | "blocked" | "cancelled" | "in_review",
  ): Promise<void> {
    const client = await db.$client.reserve();
    const q = (text: string, params: unknown[] = []) => client.unsafe(text, params);
    let pass: Promise<unknown> | null = null;
    try {
      await q("begin");
      await q("set local lock_timeout = '5s'");
      await q("select id from workflow_runs where id = $1 for update", [world.runId]);
      const holder = (await q("select pg_backend_pid() as pid"))[0] as { pid: number };
      pass = reconcileDueWorkflowStepRetries(db, new Date());
      // Deterministic ordering: the reconciler must be blocked on the held run row before
      // the issue flips, otherwise its unlocked issue read could already see the raced
      // state and the race would not be exercised at all.
      const deadline = Date.now() + 5_000;
      let observedWait = false;
      while (!observedWait && Date.now() < deadline) {
        const waiters = (await db.execute(sql`
          select pg_blocking_pids(pid) as blockers from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `)) as unknown as Array<{ blockers: number[] }>;
        observedWait = waiters.some((row) => (row.blockers ?? []).includes(holder.pid));
        if (!observedWait) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await q(
        "update issues set status = $1, completed_at = $2::timestamptz, updated_at = now() where id = $3",
        [racedStatus, racedStatus === "done" ? new Date(Date.now() - 10 * 60_000).toISOString() : null, world.stepIssueId],
      );
      await q("commit");
      await pass;
      if (!observedWait) throw new Error("the reconciler never waited on the held workflow run row");
    } catch (err) {
      await q("rollback").catch(() => {});
      if (pass) await pass.catch(() => {});
      throw err;
    } finally {
      await client.release();
    }
  }

  // [C / verdict P1] At the limit the unlocked issue read decides that no settle sync is
  // needed (todo is returnable). When the issue flips to a non-returnable state while the
  // pass waits for END's workflow-run lock, the first pass must change nothing: rule 2's
  // mandatory sync for the new state has not run, so END refuses it and the next pass
  // settles the new state first (rule 2) before anything is ended or counted.
  for (const stepStatus of ["running", "pending"] as const) {
    it(`round 3 C: at the limit a ${stepStatus} step whose issue flips to a non-returnable state under END's lock changes nothing this pass`, async () => {
      for (const racedStatus of ["done", "blocked", "cancelled", "in_review"] as const) {
        const world = await seedBoundedRetryWorld({ issueStatus: "todo", stepStatus, returns: 3 });
        await seedLostHeartbeatRun(world);

        await raceIssueStateUnderEndRunLock(world, racedStatus);

        // The first pass changed nothing: step status, dispatching mark, retry number,
        // issue state and the event ledger are exactly as the race left them.
        const step = await readStep(world.stepRunId);
        const meta = step.metadata as Record<string, unknown>;
        expect(step.status).toBe(stepStatus);
        expect(step.retryCount).toBe(1);
        expect(meta.workflowRetry).toMatchObject({ state: "dispatching", retryNumber: 1, maxRetries: 2 });
        expect(meta.workflowRetryDispatchingAt).toBe(world.dispatchingAt.toISOString());
        const [issue] = await db.select().from(issues).where(eq(issues.id, world.stepIssueId));
        expect(issue!.status).toBe(racedStatus);
        if (racedStatus === "done") expect(issue!.completedAt).not.toBeNull();
        else expect(issue!.completedAt).toBeNull();
        expect(await lostEvents(world)).toHaveLength(0);
        expect(await revertedEvents(world)).toHaveLength(0);

        // The next pass gives the rule-2 result for the new state.
        await reconcileDueWorkflowStepRetries(db, new Date());
        if (racedStatus === "done") {
          // A done step WITH its evidence completes; nothing is counted.
          const settled = await readStep(world.stepRunId);
          expect(settled.status).toBe("completed");
          expect(settled.completedAt).not.toBeNull();
          expect((settled.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();
          expect(await lostEvents(world)).toHaveLength(0);
          expect(await revertedEvents(world)).toHaveLength(0);
          expect(await nextNumberWakes(world)).toHaveLength(0);
        } else if (racedStatus === "cancelled") {
          // [S1-35 rule 1] The attempt ends without a new number and the run converges
          // through the ordinary finalizer instead of counting a number that can never
          // start.
          await expectCancelledAttemptEnded(world, 0);
        } else {
          // The sync fails the step and the ordinary retry pass counts it exactly once.
          const settled = await readStep(world.stepRunId);
          expect(settled.status).toBe("pending");
          expect(settled.retryCount).toBe(2);
          expect(readWorkflowRetryMetadata((settled.metadata as Record<string, unknown>).workflowRetry))
            .toMatchObject({ retryNumber: 2, maxRetries: 2 });
          expect(await lostEvents(world)).toHaveLength(0);
          expect(await revertedEvents(world)).toHaveLength(0);
          if (racedStatus === "blocked") expect(await nextNumberWakes(world)).toHaveLength(1);
          else expect(await nextNumberWakes(world)).toHaveLength(0);
        }
      }
    }, 30_000);
  }

  // [C / verdict P1, settled-state variant] The settle sync of rule 2 ran for one
  // non-returnable state (blocked, the unlocked read); the issue is in ANOTHER one (done)
  // under END's locks. END must change nothing: the sync that must settle the done state
  // first has not run for it. The flip is injected between settle's unlocked read and the
  // sync, so the sync itself already sees the done issue and its work-product gate holds
  // the step — exactly the state the plan's rule 2 leaves to END, but for the wrong
  // settled status.
  it("round 3 C: END changes nothing when the sync ran for a different non-returnable state than the locked one", async () => {
    const world = await seedBoundedRetryWorld({
      issueStatus: "blocked", stepStatus: "running", returns: 0,
      graphWorkProductRequired: true,
    });
    await seedLostHeartbeatRun(world);
    syncStateProbe.beforeFirstSyncForRunId = world.runId;
    syncStateProbe.beforeFirstSync = async () => {
      await db.update(issues).set({ status: "done", completedAt: new Date(Date.now() - 10 * 60_000) })
        .where(eq(issues.id, world.stepIssueId));
    };
    try {
      await reconcileDueWorkflowStepRetries(db, new Date());
    } finally {
      syncStateProbe.beforeFirstSyncForRunId = null;
      syncStateProbe.beforeFirstSync = null;
    }

    // The first pass changed nothing beyond the test's own flip: the running step keeps
    // its dispatching mark and the done issue keeps its completion.
    const step = await readStep(world.stepRunId);
    expect(step.status).toBe("running");
    expect(step.retryCount).toBe(1);
    expect((step.metadata as Record<string, unknown>).workflowRetry)
      .toMatchObject({ state: "dispatching", retryNumber: 1, maxRetries: 2 });
    const [issue] = await db.select().from(issues).where(eq(issues.id, world.stepIssueId));
    expect(issue!.status).toBe("done");
    expect(issue!.completedAt).not.toBeNull();
    expect(await lostEvents(world)).toHaveLength(0);
    expect(await revertedEvents(world)).toHaveLength(0);

    // The next pass settles the done state first (the gate still holds the step), then
    // END ends the attempt and the ordinary retry pass counts it exactly once.
    await reconcileDueWorkflowStepRetries(db, new Date());
    const settled = await readStep(world.stepRunId);
    expect(settled.status).toBe("pending");
    expect(settled.retryCount).toBe(2);
    expect(readWorkflowRetryMetadata((settled.metadata as Record<string, unknown>).workflowRetry))
      .toMatchObject({ retryNumber: 2, maxRetries: 2 });
    expect(await lostEvents(world)).toHaveLength(1);
    const [after] = await db.select().from(issues).where(eq(issues.id, world.stepIssueId));
    // END removed the done completion; the next number then checks the issue out again
    // in the same pass (the A scenario asserts the same invariant), so its status is
    // whatever the ordinary dispatch left, not the blocked END write itself.
    expect(after!.completedAt).toBeNull();
    expect(await nextNumberWakes(world)).toHaveLength(1);
  });

  // [G / verdict P2] The rule-2 matrix also at iterationIndex 1: the sync skips a pending
  // rework step awaiting its issue (dag-rework-observation), so END ends and counts it
  // itself; a running rework step is settled by the sync exactly like iteration 0, and a
  // done issue completes it. END turns in_review into blocked before the counting, so
  // its next number is dispatched; cancelled is ended without a new number (S1-35).
  for (const issueStatus of ["blocked", "in_review", "cancelled"] as const) {
    for (const stepStatus of ["pending", "running"] as const) {
      it(`round 3 G: at the limit an iteration-1 ${stepStatus} step with a ${issueStatus} issue is counted exactly once`, async () => {
        const world = await seedBoundedRetryWorld({ issueStatus, stepStatus, returns: 3, iterationIndex: 1 });

        await reconcileDueWorkflowStepRetries(db, new Date());

        if (issueStatus === "cancelled") {
          // [S1-35 rule 1] The pending rework step was still ended by END itself; the
          // counting sync's retry pass then removes the mark instead of scheduling.
          await expectCancelledAttemptEnded(world, stepStatus === "pending" ? 1 : 0);
          return;
        }
        const step = await readStep(world.stepRunId);
        expect(step.status).toBe("pending");
        expect(step.retryCount).toBe(2);
        expect(readWorkflowRetryMetadata((step.metadata as Record<string, unknown>).workflowRetry))
          .toMatchObject({ retryNumber: 2, maxRetries: 2 });
        // The pending rework step was skipped by the sync, so END ended the attempt
        // itself; the running one was failed and counted by the sync.
        expect(await lostEvents(world)).toHaveLength(stepStatus === "pending" ? 1 : 0);
        expect(await revertedEvents(world)).toHaveLength(0);
        // The counted failure releases the next number: END leaves a blocked issue
        // blocked and turns in_review into blocked before the counting, so those pending
        // cases dispatch it; the sync's own settlement of a running step keeps the issue
        // state it found, so in_review is never started, as on main.
        const expectNextNumberWake = issueStatus === "blocked"
          || (stepStatus === "pending" && issueStatus === "in_review");
        expect(await nextNumberWakes(world)).toHaveLength(expectNextNumberWake ? 1 : 0);
      });
    }
  }

  it("round 3 G: at the limit an iteration-1 running step with a done issue completes through the sync", async () => {
    const world = await seedBoundedRetryWorld({ issueStatus: "done", stepStatus: "running", returns: 3, iterationIndex: 1 });

    await reconcileDueWorkflowStepRetries(db, new Date());

    const step = await readStep(world.stepRunId);
    expect(step.status).toBe("completed");
    expect(step.completedAt).not.toBeNull();
    expect((step.metadata as Record<string, unknown>).workflowRetry).toBeUndefined();
    expect(await lostEvents(world)).toHaveLength(0);
    expect(await revertedEvents(world)).toHaveLength(0);
    expect(await nextNumberWakes(world)).toHaveLength(0);
  });
});
