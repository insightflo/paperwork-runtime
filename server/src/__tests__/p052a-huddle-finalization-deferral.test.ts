import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  collabChannels,
  collabMessages,
  collabThreads,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperclipai/db";
import { evaluateRecoveryChannels } from "../services/workflow/run-terminal-boundary.js";
import { settleDeadlockFailureCascade, settleStuckFailureCascade } from "../services/workflow/failure-cascade-finalization.js";
import { EXCEPTION_HUDDLE_DECISION_GRACE_MS } from "../services/missions/exception-huddle-liveness.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";
import { seedBoundaryIntegrationRun, type BoundaryRunWorld } from "./helpers/run-terminal-boundary-integration-fixtures.js";

let db: Db;
let closeDb: () => void = () => undefined;

beforeAll(async () => {
  const terminal = await terminalDatabase();
  db = terminal.db;
  closeDb = terminal.close;
}, 60_000);

afterAll(() => closeDb());

async function seedRunWithPendingStep(now = new Date()) {
  const world = await seedBoundaryIntegrationRun(db, {
    startedAt: new Date(now.getTime() - 20 * 60_000),
    steps: [
      { stepId: "qa-validate", status: "failed", issueStatus: "blocked" },
      { stepId: "publish", dependencies: ["qa-validate"], status: "pending", issueStatus: "todo" },
    ],
  });
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, world.runId));
  const steps = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, world.runId));
  return { world, run: run!, steps };
}

async function seedHuddleForRun(
  world: BoundaryRunWorld,
  opts: {
    threadStatus?: string;
    huddleStatus?: "open" | "timed_out" | "decided" | "cancelled";
    timeoutAt: Date;
    proseOnly?: boolean;
    malformedEventPayload?: boolean;
    terminatedEventType?: "exception_huddle_decision_executed" | "exception_huddle_decision_execution_failed";
  },
) {
  const [channel] = await db.insert(collabChannels).values({
    companyId: world.companyId,
    slug: `huddle-${randomUUID().slice(0, 8)}`,
    name: "Huddle",
    memberAgentIds: [world.agentId],
  }).returning();
  const [thread] = await db.insert(collabThreads).values({
    companyId: world.companyId,
    channelId: channel!.id,
    title: "[Huddle] qa-validate",
    status: opts.threadStatus ?? "open",
    ownerAgentId: world.agentId,
  }).returning();

  const metadata = opts.proseOnly
    ? { note: "please reopen this run" }
    : {
        exceptionHuddle: {
          schemaVersion: "workflow.exception-huddle.v1",
          missionId: world.missionId,
          workflowRunId: world.runId,
          sourceStepId: "qa-validate",
          sourceIssueId: world.issueIdsByStep["qa-validate"] ?? null,
          workProductLinks: [],
          participants: {
            ownerAgentId: world.agentId,
            producerAgentId: randomUUID(),
            validatorAgentId: randomUUID(),
          },
          maxRounds: 2,
          currentRound: 1,
          timeoutAt: opts.timeoutAt.toISOString(),
          status: opts.huddleStatus ?? "open",
          decision: opts.huddleStatus === "decided"
            ? { kind: "escalate", rationale: "done", escalationReason: "done", forcedByChair: false }
            : null,
          decidedByAgentId: opts.huddleStatus === "decided" ? world.agentId : null,
          decidedAt: opts.huddleStatus === "decided" ? opts.timeoutAt.toISOString() : null,
        },
        roundTurns: { "1": [], "2": [] },
        failureSummary: "QA rejected draft",
      };

  await db.insert(collabMessages).values({
    companyId: world.companyId,
    channelId: channel!.id,
    threadId: thread!.id,
    authorType: opts.proseOnly ? "agent" : "system",
    body: opts.proseOnly ? "Natural language says keep running" : "Exception huddle convened",
    metadata,
  });

  await db.insert(workflowTransitionEvents).values({
    companyId: world.companyId,
    missionId: world.missionId,
    workflowRunId: world.runId,
    eventType: "exception_huddle_convened",
    layer: "workflow_validation",
    idempotencyKey: `convened:${randomUUID()}`,
    payload: opts.malformedEventPayload ? { threadId: "not-a-uuid" } : { threadId: thread!.id },
  });

  if (opts.terminatedEventType) {
    await db.insert(workflowTransitionEvents).values({
      companyId: world.companyId,
      missionId: world.missionId,
      workflowRunId: world.runId,
      eventType: opts.terminatedEventType,
      layer: "mission_owner_recovery",
      idempotencyKey: `term:${randomUUID()}`,
      payload: { threadId: thread!.id },
    });
  }
  return { channelId: channel!.id, threadId: thread!.id };
}

describe("P0-52a bounded exception-huddle finalization deferral & caller-semantics guard", () => {
  it("defers deadlock and stuck finalization while an open huddle is before timeoutAt and skips 0 steps", async () => {
    const now = new Date();
    const { world, run, steps } = await seedRunWithPendingStep(now);
    const { threadId } = await seedHuddleForRun(world, {
      timeoutAt: new Date(now.getTime() + 5 * 60_000),
      huddleStatus: "open",
    });

    const pending = steps.filter((s) => s.status === "pending");
    const stuckRes = await settleStuckFailureCascade(db, {
      run,
      pendingSteps: pending,
      boundaryStepRuns: steps,
      boundaryEnabled: true,
    });
    expect(stuckRes.action).toBe("deferred");
    expect(stuckRes.reason).toContain(`exception_huddle:${threadId}`);

    const deadlockRes = await settleDeadlockFailureCascade(db, {
      run,
      stepsToSkip: pending,
      runSteps: steps,
      boundaryEnabled: true,
      now,
      mayFinalize: true,
    });
    expect(deadlockRes?.action).toBe("skipped");

    const [runAfter] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, world.runId));
    const [pendingAfter] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, world.stepRunIdsByStep["publish"]!));
    expect(runAfter!.status).toBe("running");
    expect(pendingAfter!.status).toBe("pending");
  });

  it("defers when timed_out huddle is inside timeoutAt + 10m decision grace window", async () => {
    const now = new Date("2026-12-01T00:08:00.000Z");
    const timeoutAt = new Date("2026-12-01T00:05:00.000Z");
    const { world, run, steps } = await seedRunWithPendingStep(now);
    const { threadId } = await seedHuddleForRun(world, { timeoutAt, huddleStatus: "timed_out" });

    const gate = await evaluateRecoveryChannels(db, {
      runId: world.runId,
      companyId: world.companyId,
      missionId: world.missionId,
      stepRuns: steps,
      now,
      includeExceptionHuddle: true,
    });
    expect(gate).toEqual({
      kind: "open",
      evidence: [{
        channel: "exception_huddle",
        targetId: threadId,
        detail: {
          status: "timed_out",
          sourceStepId: "qa-validate",
          deadlineAt: new Date(timeoutAt.getTime() + EXCEPTION_HUDDLE_DECISION_GRACE_MS).toISOString(),
        },
      }],
    });

    const deadlockRes = await settleDeadlockFailureCascade(db, {
      run,
      stepsToSkip: steps.filter((s) => s.status === "pending"),
      runSteps: steps,
      boundaryEnabled: true,
      now,
      mayFinalize: true,
    });
    expect(deadlockRes?.action).toBe("skipped");
  });

  it("returns clear past timeoutAt + 10m grace window and lets deadlock finalize fail-closed", async () => {
    const timeoutAt = new Date("2026-12-01T00:00:00.000Z");
    const now = new Date(timeoutAt.getTime() + EXCEPTION_HUDDLE_DECISION_GRACE_MS + 1000);
    const { world, run, steps } = await seedRunWithPendingStep(now);
    await seedHuddleForRun(world, { timeoutAt, huddleStatus: "timed_out" });

    const gate = await evaluateRecoveryChannels(db, {
      runId: world.runId,
      companyId: world.companyId,
      missionId: world.missionId,
      stepRuns: steps,
      now,
      includeExceptionHuddle: true,
    });
    expect(gate).toEqual({ kind: "clear", staleUnblockIssueIds: [] });

    const deadlockRes = await settleDeadlockFailureCascade(db, {
      run,
      stepsToSkip: steps.filter((s) => s.status === "pending"),
      runSteps: steps,
      boundaryEnabled: true,
      now,
      mayFinalize: true,
    });
    expect(deadlockRes?.action).toBe("recovered");

    const [runAfter] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, world.runId));
    const [pendingAfter] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, world.stepRunIdsByStep["publish"]!));
    expect(runAfter!.status).toBe("failed");
    expect(pendingAfter!.status).toBe("skipped");
  });

  it("returns clear for resolved, cancelled, malformed, prose-only, and already-executed huddles", async () => {
    const now = new Date("2026-12-01T00:00:00.000Z");
    const future = new Date(now.getTime() + 5 * 60_000);
    const cases: Array<Parameters<typeof seedHuddleForRun>[1]> = [
      { timeoutAt: future, threadStatus: "resolved", huddleStatus: "decided" },
      { timeoutAt: future, threadStatus: "open", huddleStatus: "cancelled" },
      { timeoutAt: future, malformedEventPayload: true },
      { timeoutAt: future, proseOnly: true },
      { timeoutAt: future, terminatedEventType: "exception_huddle_decision_executed" },
      { timeoutAt: future, terminatedEventType: "exception_huddle_decision_execution_failed" },
    ];

    for (const cfg of cases) {
      const { world, steps } = await seedRunWithPendingStep(now);
      await seedHuddleForRun(world, cfg);
      const gate = await evaluateRecoveryChannels(db, {
        runId: world.runId,
        companyId: world.companyId,
        missionId: world.missionId,
        stepRuns: steps,
        now,
        includeExceptionHuddle: true,
      });
      expect(gate).toEqual({ kind: "clear", staleUnblockIssueIds: [] });
    }
  });

  it("returns clear when includeExceptionHuddle is omitted so positive recovery callers stay blocked", async () => {
    const now = new Date("2026-12-01T00:00:00.000Z");
    const { world, steps } = await seedRunWithPendingStep(now);
    await seedHuddleForRun(world, { timeoutAt: new Date(now.getTime() + 5 * 60_000), huddleStatus: "open" });

    const defaultGate = await evaluateRecoveryChannels(db, {
      runId: world.runId,
      companyId: world.companyId,
      missionId: world.missionId,
      stepRuns: steps,
      now,
    });
    expect(defaultGate).toEqual({ kind: "clear", staleUnblockIssueIds: [] });
  });
});
