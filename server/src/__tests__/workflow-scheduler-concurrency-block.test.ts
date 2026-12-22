import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, workflowDefinitions, workflowRuns } from "@paperwork/db";
import { listDueScheduledWorkflowCandidates } from "../services/workflow/scheduler-candidates.js";
import { recordWorkflowScheduleClaimed } from "../services/workflow/workflow-store.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres workflow scheduler concurrency-block tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const PREVIOUS_SLOT = new Date("2026-06-10T01:00:00.000Z");
const TODAY_SLOT = new Date("2026-06-11T01:00:00.000Z");
const TICK = new Date("2026-06-11T01:05:00.000Z");
const LATER_TICK = new Date("2026-06-11T01:12:00.000Z");

describeEmbeddedPostgres("workflow scheduler maxConcurrentRuns block recording", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-workflow-scheduler-concurrency-block-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedBlockedWorkflow() {
    const companyId = randomUUID();
    const workflowId = randomUUID();
    const blockingRunId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Scheduler Concurrency Block Company",
      issuePrefix: `SCB${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      timezone: "Asia/Seoul",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(workflowDefinitions).values({
      id: workflowId,
      companyId,
      name: "Daily concept radar",
      status: "active",
      schedule: "0 10 * * *",
      maxConcurrentRuns: 1,
      lastScheduledRunAt: PREVIOUS_SLOT,
      stepsJson: [],
    });
    await db.insert(workflowRuns).values({
      id: blockingRunId,
      workflowId,
      companyId,
      status: "running",
      triggeredBy: "scheduler",
      triggerSource: "schedule",
      runDate: "2026-06-10",
      startedAt: PREVIOUS_SLOT,
    });
    return { workflowId, blockingRunId };
  }

  async function readDefinition(workflowId: string) {
    const [row] = await db
      .select()
      .from(workflowDefinitions)
      .where(eq(workflowDefinitions.id, workflowId));
    return row!;
  }

  it("records a concurrency_blocked schedule error naming the blocking run without advancing lastScheduledRunAt", async () => {
    const { workflowId, blockingRunId } = await seedBlockedWorkflow();

    const candidates = await listDueScheduledWorkflowCandidates(db, {
      now: TICK,
      recordConcurrencyBlockFailure: true,
    });

    expect(candidates.map((candidate) => candidate.workflowId)).not.toContain(workflowId);
    const definition = await readDefinition(workflowId);
    expect(definition.lastScheduleError).toContain("concurrency_blocked");
    expect(definition.lastScheduleError).toContain("maxConcurrentRuns=1");
    expect(definition.lastScheduleError).toContain(blockingRunId);
    expect(definition.lastScheduleErrorAt).toBeInstanceOf(Date);
    expect(definition.lastScheduleErrorAt?.toISOString()).toBe(TICK.toISOString());
    expect(definition.lastScheduledRunAt?.toISOString()).toBe(PREVIOUS_SLOT.toISOString());
  });

  it("stays read-only by default (shadow mode) when a due workflow is concurrency blocked", async () => {
    const { workflowId } = await seedBlockedWorkflow();
    const before = await readDefinition(workflowId);

    const candidates = await listDueScheduledWorkflowCandidates(db, { now: TICK });

    expect(candidates.map((candidate) => candidate.workflowId)).not.toContain(workflowId);
    const after = await readDefinition(workflowId);
    expect(after.lastScheduleError).toBeNull();
    expect(after.lastScheduleErrorAt).toBeNull();
    expect(after.updatedAt.toISOString()).toBe(before.updatedAt.toISOString());
    expect(after.lastScheduledRunAt?.toISOString()).toBe(PREVIOUS_SLOT.toISOString());
  });

  it("returns the slot once the blocker clears inside the lookback and a claim clears the error", async () => {
    const { workflowId, blockingRunId } = await seedBlockedWorkflow();
    await listDueScheduledWorkflowCandidates(db, { now: TICK, recordConcurrencyBlockFailure: true });
    expect((await readDefinition(workflowId)).lastScheduleError).toContain("concurrency_blocked");

    await db
      .update(workflowRuns)
      .set({ status: "completed", completedAt: new Date("2026-06-11T01:10:00.000Z") })
      .where(eq(workflowRuns.id, blockingRunId));

    const candidates = await listDueScheduledWorkflowCandidates(db, {
      now: LATER_TICK,
      recordConcurrencyBlockFailure: true,
    });

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toEqual(expect.objectContaining({ workflowId, runDate: "2026-06-11" }));
    expect(candidates[0]!.scheduledAt.toISOString()).toBe(TODAY_SLOT.toISOString());

    await recordWorkflowScheduleClaimed(db, { workflowDefinitionId: workflowId, scheduledAt: TODAY_SLOT });
    const definition = await readDefinition(workflowId);
    expect(definition.lastScheduleError).toBeNull();
    expect(definition.lastScheduleErrorAt).toBeNull();
    expect(definition.lastScheduledRunAt?.toISOString()).toBe(TODAY_SLOT.toISOString());
  });
});
