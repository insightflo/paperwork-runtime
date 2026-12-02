// [purpose] Real PostgreSQL regression proof that concurrent first-QA-rejection
//   handoffs serialize their active-huddle check and convene writes for one key, and that the
//   production replacement-delivery huddle path never closes an AB/BA cycle against the mission fence.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  approvals,
  collabMessages,
  collabThreads,
  createDb,
  issues,
  workflowRecoveryAuthorities,
  workflowRuns,
  workflowTerminalDecisions,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { attemptQaFailureHuddleHandoff } from "../services/workflow/control-flow/qa-failure-huddle-handoff.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import { withReplacementFirstDelivery } from "../services/workflow/replacement-first-delivery.js";
import { withQaCorrectionFollowupReconcile } from "../services/workflow/control-flow/qa-correction-followup-reconcile.js";
import { hashStructuredValue } from "../services/issue-execution-cards/hash.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { seedQaSourceDefectScenario } from "./helpers/qa-source-defect-seed.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip exception huddle concurrency test: ${support.reason ?? "unsupported"}`);

type TestDb = ReturnType<typeof createDb>;
type QaSeed = Awaited<ReturnType<typeof seedQaSourceDefectScenario>>;

const FINDINGS_ARTIFACT_ONLY = [
  { id: "mobile-overflow", summary: "report table overflows on mobile", layer: "artifact" as const },
];
const ZERO_HASH = "0".repeat(64);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describeEmbeddedPostgres("exception huddle convene concurrency", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let seedDb!: TestDb;
  let dbA!: TestDb;
  let dbB!: TestDb;

  const originalHuddleLiveHandoff = process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF;
  beforeEach(() => { process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF = "1"; });
  afterEach(() => {
    if (originalHuddleLiveHandoff === undefined) delete process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF;
    else process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF = originalHuddleLiveHandoff;
  });

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-huddle-race-");
    seedDb = createDb(tempDb.connectionString);
    dbA = createDb(tempDb.connectionString);
    dbB = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([
      seedDb.$client.end({ timeout: 5 }),
      dbA.$client.end({ timeout: 5 }),
      dbB.$client.end({ timeout: 5 }),
    ]);
    await tempDb?.cleanup();
  });

  async function seedHuddleAttempt() {
    const seed = await seedQaSourceDefectScenario(seedDb, FINDINGS_ARTIFACT_ONLY);
    const [producerAgent] = await seedDb.insert(agents).values({
      companyId: seed.companyId,
      name: `producer-${randomUUID()}`,
      status: "running",
    }).returning();
    const [validatorAgent] = await seedDb.insert(agents).values({
      companyId: seed.companyId,
      name: `validator-${randomUUID()}`,
      status: "running",
    }).returning();
    await seedDb.update(issues).set({ assigneeAgentId: producerAgent.id }).where(eq(issues.id, seed.producerIssueId));
    await seedDb.update(issues).set({ assigneeAgentId: validatorAgent.id }).where(eq(issues.id, seed.qaIssueId));
    const input = {
      run: { id: seed.runId, companyId: seed.companyId, missionId: seed.missionId },
      producerStepId: "produce",
      producerIssueId: seed.producerIssueId,
      iteration: 0,
      findings: FINDINGS_ARTIFACT_ONLY,
      rejectedQas: [{ qaStepId: "qa-validate", qaIssueId: seed.qaIssueId }],
    } as const;
    return { seed, input, producerAgent, validatorAgent };
  }

  async function expectSingleHuddle(seed: QaSeed, producerAgentId: string, validatorAgentId: string) {
    const threads = await seedDb.select().from(collabThreads).where(eq(collabThreads.companyId, seed.companyId));
    const messages = await seedDb.select().from(collabMessages).where(eq(collabMessages.companyId, seed.companyId));
    expect(threads).toHaveLength(1);
    expect(messages).toHaveLength(1);
    const wakeRows = await seedDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, seed.companyId));
    const huddleWakeups = wakeRows.filter((wake) => wake.triggerDetail === "exception_huddle_convened");
    expect(huddleWakeups).toHaveLength(3);
    expect(new Set(huddleWakeups.map((wake) => wake.agentId))).toEqual(new Set([
      seed.ownerId,
      producerAgentId,
      validatorAgentId,
    ]));
  }

  async function markReplacementAlreadyDelivered(seed: QaSeed) {
    const [replacementRun] = await seedDb.select().from(workflowRuns).where(eq(workflowRuns.id, seed.runId));
    if (!replacementRun) throw new Error("replacement run missing from lock-order fixture");
    const sourceRunId = randomUUID();
    await seedDb.insert(workflowRuns).values({
      id: sourceRunId,
      companyId: seed.companyId,
      workflowId: replacementRun.workflowId,
      missionId: seed.missionId,
      status: "failed",
      triggeredBy: "test",
      completedAt: new Date(),
    });
    const [terminalDecision] = await seedDb.insert(workflowTerminalDecisions).values({
      companyId: seed.companyId,
      workflowRunId: sourceRunId,
      decidedAuthorityVersion: 0,
      decision: "failed",
      policyCause: "lock_order_fixture",
      discoveryPath: "test",
      origin: "test",
      reason: "replacement lock-order fixture",
      recoveryGate: {},
    }).returning({ id: workflowTerminalDecisions.id });
    const [decisionEvent] = await seedDb.insert(workflowTransitionEvents).values({
      companyId: seed.companyId,
      missionId: seed.missionId,
      workflowRunId: sourceRunId,
      eventType: "mission_owner_decision",
      layer: "mission_owner",
      decision: "restart_from_start",
      reason: "replacement lock-order fixture",
      reasonCode: "lock_order_fixture",
      idempotencyKey: `lock-order-owner-decision:${seed.runId}`,
      payload: { kind: "lock_order_fixture" },
    }).returning({ id: workflowTransitionEvents.id });
    const contract = {
      schemaVersion: 1,
      companyId: seed.companyId,
      missionId: seed.missionId,
      workflowId: replacementRun.workflowId,
      sourceRunId,
      sourceAuthorityVersion: 0,
      terminalDecisionId: terminalDecision!.id,
      decisionEventId: decisionEvent!.id,
      requesterAgentId: seed.ownerId,
      targetRunId: seed.runId,
      requestGeneration: 0,
      stepRunId: randomUUID(),
      definitionHash: ZERO_HASH,
      inputHash: ZERO_HASH,
      metadata: {},
      idempotencyKey: `lock-order-replacement:${seed.runId}`,
      externalEffects: "operator_reconciled" as const,
    };
    const [approval] = await seedDb.insert(approvals).values({
      companyId: seed.companyId,
      type: "workflow_replacement",
      requestedByAgentId: seed.ownerId,
      status: "approved",
      payload: contract,
      decidedByUserId: "lock-order-test",
      decidedAt: new Date(),
    }).returning({ id: approvals.id });
    const requestHash = hashStructuredValue({
      intent: {
        schemaVersion: 1,
        sourceRunId,
        expectedSourceAuthorityVersion: 0,
        decisionEventId: decisionEvent!.id,
        approvalId: approval!.id,
        idempotencyKey: contract.idempotencyKey,
      },
      companyId: seed.companyId,
      missionId: seed.missionId,
      workflowId: replacementRun.workflowId,
      metadata: contract.metadata,
      requester: contract.requesterAgentId,
    });
    const [authority] = await seedDb.insert(workflowRecoveryAuthorities).values({
      companyId: seed.companyId,
      workflowRunId: sourceRunId,
      targetAuthorityVersion: 0,
      targetDecisionId: terminalDecision!.id,
      recoveryKind: "replacement_from_start_v1",
      requestReference: `lock-order-replacement:${seed.runId}`,
      requestedBy: seed.ownerId,
      ownerDecisionEventId: decisionEvent!.id,
      operatorApprovalId: approval!.id,
      replacementRunId: seed.runId,
      requestHash,
      replacementContract: { ...contract, approver: "lock-order-test" },
      resultingAuthorityVersion: 0,
    }).returning({ id: workflowRecoveryAuthorities.id });
    const deliveredAt = new Date().toISOString();
    await seedDb.update(workflowRuns).set({
      metadata: {
        replacementAuthorityId: authority!.id,
        replacementStart: {
          schemaVersion: 1,
          authorityId: authority!.id,
          authorityVersion: 0,
          claimedAt: deliveredAt,
          deliveredAt,
        },
      },
    }).where(eq(workflowRuns.id, seed.runId));
  }

  it("creates exactly one thread, initial message, and participant wake set for concurrent attempts", async () => {
    const { seed, input, producerAgent, validatorAgent } = await seedHuddleAttempt();
    const [attemptA, attemptB] = await Promise.all([
      attemptQaFailureHuddleHandoff({ db: dbA, ...input }),
      attemptQaFailureHuddleHandoff({ db: dbB, ...input }),
    ]);

    expect([attemptA.action, attemptB.action].sort()).toEqual(["active_huddle_present", "huddle_convened"]);
    await expectSingleHuddle(seed, producerAgent.id, validatorAgent.id);
    const convenedEvents = await seedDb.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.companyId, seed.companyId));
    expect(convenedEvents.filter((event) => event.eventType === "exception_huddle_convened")).toHaveLength(1);
  }, 60_000);

  // [lock-order regression] A is the real production chain:
  //   withQaCorrectionFollowupReconcile -> shared remediation admission -> withReplacementFirstDelivery
  //   -> QA handoff -> convene -> executable-wake admission.
  // B is the opposing fenced writer order: mission terminal advisory fence, then the mission row.
  // Before the fix A took the mission row first and reached admission's fence later; with B already
  // holding that fence and waiting for the row, PostgreSQL reported 40P01. A must now fence first.
  it.each(["fenced-writer-first", "replacement-first", "simultaneous"] as const)(
    "real replacement huddle admission never deadlocks against a fenced writer (%s)",
    async (order) => {
      const { seed, input, producerAgent, validatorAgent } = await seedHuddleAttempt();
      await markReplacementAlreadyDelivered(seed);
      const events: string[] = [];
      let signalFenceHeld = () => {};
      const fenceHeld = new Promise<void>((resolve) => { signalFenceHeld = resolve; });

      const opposing = () => dbB.transaction(async (tx) => {
        await lockMissionTerminalFence(tx, seed.companyId, seed.missionId);
        events.push("B:fence-acquired");
        signalFenceHeld();
        await sleep(order === "fenced-writer-first" ? 250 : 25);
        await tx.execute(sql`select id from missions where id = ${seed.missionId} for update`);
        events.push("B:mission-row-acquired");
      });
      const delivery = () => {
        events.push("A:delivery-started");
        return withQaCorrectionFollowupReconcile(dbA, seed.runId, (rootDb) =>
          withReplacementFirstDelivery(rootDb, seed.runId, (tx) => attemptQaFailureHuddleHandoff({ db: tx, ...input })))
          .then((result) => {
            events.push("A:delivery-complete");
            return result;
          });
      };

      let deliveryPromise: ReturnType<typeof delivery>;
      let opposingPromise: ReturnType<typeof opposing>;
      if (order === "fenced-writer-first") {
        opposingPromise = opposing();
        await fenceHeld;
        deliveryPromise = delivery();
      } else if (order === "replacement-first") {
        deliveryPromise = delivery();
        await sleep(10);
        opposingPromise = opposing();
      } else {
        deliveryPromise = delivery();
        opposingPromise = opposing();
      }

      const [handoff] = await Promise.all([deliveryPromise, opposingPromise]);
      expect(handoff.action).toBe("huddle_convened");
      await expectSingleHuddle(seed, producerAgent.id, validatorAgent.id);
      expect(events).toContain("B:fence-acquired");
      expect(events).toContain("B:mission-row-acquired");
      expect(events).toContain("A:delivery-complete");
      if (order === "fenced-writer-first") {
        expect(events.indexOf("B:fence-acquired")).toBeLessThan(events.indexOf("B:mission-row-acquired"));
        expect(events.indexOf("B:mission-row-acquired")).toBeLessThan(events.indexOf("A:delivery-complete"));
      }
    },
    60_000,
  );
});
