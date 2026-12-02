// [purpose] Real PostgreSQL regression proof that concurrent first-QA-rejection
//   handoffs serialize their active-huddle check and convene writes for one key, and that the
//   convene lock never closes an AB/BA cycle against the mission terminal fence.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  collabMessages,
  collabThreads,
  createDb,
  issues,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { attemptQaFailureHuddleHandoff } from "../services/workflow/control-flow/qa-failure-huddle-handoff.js";
import { withExceptionHuddleConveneTransaction } from "../services/missions/exception-huddle-convene-lock.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { seedQaSourceDefectScenario } from "./helpers/qa-source-defect-seed.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip exception huddle concurrency test: ${support.reason ?? "unsupported"}`);

type TestDb = ReturnType<typeof createDb>;

const FINDINGS_ARTIFACT_ONLY = [
  { id: "mobile-overflow", summary: "report table overflows on mobile", layer: "artifact" as const },
];

describeEmbeddedPostgres("exception huddle convene concurrency", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let seedDb!: TestDb;
  let dbA!: TestDb;
  let dbB!: TestDb;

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

  it("creates exactly one thread, initial message, and participant wake set for concurrent attempts", async () => {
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
    const [attemptA, attemptB] = await Promise.all([
      attemptQaFailureHuddleHandoff({ db: dbA, ...input }),
      attemptQaFailureHuddleHandoff({ db: dbB, ...input }),
    ]);

    expect([attemptA.action, attemptB.action].sort()).toEqual(["active_huddle_present", "huddle_convened"]);
    const threads = await seedDb.select().from(collabThreads).where(eq(collabThreads.companyId, seed.companyId));
    const messages = await seedDb.select().from(collabMessages).where(eq(collabMessages.companyId, seed.companyId));
    expect(threads).toHaveLength(1);
    expect(messages).toHaveLength(1);

    const wakeRows = await seedDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, seed.companyId));
    const huddleWakeups = wakeRows.filter((wake) => wake.triggerDetail === "exception_huddle_convened");
    expect(huddleWakeups).toHaveLength(3);
    expect(new Set(huddleWakeups.map((wake) => wake.agentId))).toEqual(new Set([
      seed.ownerId,
      producerAgent.id,
      validatorAgent.id,
    ]));

    const convenedEvents = await seedDb.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.companyId, seed.companyId));
    expect(convenedEvents.filter((event) => event.eventType === "exception_huddle_convened")).toHaveLength(1);
  }, 60_000);

  // [lock-order regression] Mirrors the production orders that used to deadlock:
  //   A = replacement-sync delivery: `missions` row FOR UPDATE, then the convene helper.
  //   B = mission-fenced issue write: mission terminal advisory fence, then the `missions` row.
  // Before the fix A's helper re-took the terminal fence (held by B) while B waited for the row
  // A held — PostgreSQL reported 40P01. Now A never requests the fence, so A commits, releases the
  // row, and B proceeds.
  it("convene lock never inverts against the mission terminal fence", async () => {
    const seed = await seedQaSourceDefectScenario(seedDb, FINDINGS_ARTIFACT_ONLY);
    const identity = {
      companyId: seed.companyId, missionId: seed.missionId,
      workflowRunId: seed.runId, sourceStepId: "produce",
    };
    const holdMs = 1_500;
    const events: string[] = [];
    let signalFenceHeld = () => {};
    const fenceHeld = new Promise<void>((resolve) => { signalFenceHeld = resolve; });

    // B first, and deliberately complete: it owns the mission terminal fence for `holdMs` and only
    // then takes the mission row, which is exactly the order a fenced issue write uses.
    const txB = dbB.transaction(async (tx) => {
      await lockMissionTerminalFence(tx, seed.companyId, seed.missionId);
      events.push("B:fence-acquired");
      signalFenceHeld();
      await new Promise((resolve) => setTimeout(resolve, holdMs));
      await tx.execute(sql`select id from missions where id = ${seed.missionId} for update`);
      events.push("B:mission-row-acquired");
    });

    // A only starts once B holds the fence, so the ordering under test is deterministic.
    await fenceHeld;
    const txA = dbA.transaction(async (tx) => {
      await tx.execute(sql`select id from missions where id = ${seed.missionId} for update`);
      events.push("A:mission-row-acquired");
      await withExceptionHuddleConveneTransaction(tx as unknown as TestDb, identity, async () => {
        events.push("A:convene-lock-acquired");
      });
    });

    await Promise.all([txA, txB]);
    expect(events).toContain("A:mission-row-acquired");
    expect(events).toContain("A:convene-lock-acquired");
    expect(events).toContain("B:mission-row-acquired");
    // A took the convene lock while B still held the mission fence, and B still got the row after.
    expect(events.indexOf("A:convene-lock-acquired")).toBeLessThan(events.indexOf("B:mission-row-acquired"));
    expect(events.indexOf("B:fence-acquired")).toBeLessThan(events.indexOf("A:convene-lock-acquired"));
  }, 60_000);
});
