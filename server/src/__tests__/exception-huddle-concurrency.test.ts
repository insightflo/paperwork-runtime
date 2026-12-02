// [purpose] Real PostgreSQL regression proof that concurrent first-QA-rejection
//   handoffs serialize their active-huddle check and convene writes for one key.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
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
});
