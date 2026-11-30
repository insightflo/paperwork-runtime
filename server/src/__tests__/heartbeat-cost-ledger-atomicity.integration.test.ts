import { randomUUID } from "node:crypto";
import { eq, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, costEvents, createDb, heartbeatRuns } from "@paperclipai/db";
import { costService } from "../services/costs.ts";
import { recordAutomaticHeartbeatCostEvent } from "../services/heartbeat.ts";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

async function seedRun(db: Db) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const runId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: "Ledger Atomicity",
    issuePrefix: `LA${companyId.replace(/-/g, "").slice(0, 3).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Ledger Agent",
    role: "engineer",
    status: "active",
    adapterType: "pi_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId,
    agentId,
    invocationSource: "on_demand",
    status: "succeeded",
    startedAt: new Date(),
    finishedAt: new Date(),
  });
  return { companyId, agentId, runId };
}

function automaticInput(fixture: Awaited<ReturnType<typeof seedRun>>) {
  return {
    ...fixture,
    agentId: fixture.agentId,
    issueId: null,
    projectId: null,
    provider: "pi-test",
    biller: "pi-biller",
    billingType: "metered_api",
    model: "priced-model",
    inputTokens: 12,
    cachedInputTokens: 3,
    outputTokens: 6,
    costCents: 13,
    occurredAt: new Date(),
    pricingSourceClass: "measured",
  };
}

function delayedCostService(db: Db) {
  const base = costService(db);
  return {
    ...base,
    createEventIfAbsent: async (...args: Parameters<typeof base.createEventIfAbsent>) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return base.createEventIfAbsent(...args);
    },
  };
}

describeEmbeddedPostgres("heartbeat automatic cost ledger atomicity", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ledger-atomicity-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("admits only one automatic aggregate when two terminal writers overlap", async () => {
    const fixture = await seedRun(db);
    const input = automaticInput(fixture);
    const delayed = delayedCostService(db);
    const dispositions = await Promise.all([
      recordAutomaticHeartbeatCostEvent(db, input, delayed),
      recordAutomaticHeartbeatCostEvent(db, input, delayed),
    ]);

    expect(dispositions.sort()).toEqual(["duplicate", "recorded"]);
    const rows = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, fixture.runId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ companyId: fixture.companyId, costCents: 13 });
  }, 20_000);

  it("does not let a separately posted cost entry suppress the automatic aggregate", async () => {
    const fixture = await seedRun(db);
    await costService(db).createEvent(fixture.companyId, {
      agentId: fixture.agentId,
      heartbeatRunId: fixture.runId,
      provider: "manual-adjustment",
      biller: "manual-biller",
      billingType: "credits",
      model: "manual",
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costCents: 2,
      occurredAt: new Date(),
    });

    const disposition = await recordAutomaticHeartbeatCostEvent(db, automaticInput(fixture));
    expect(disposition).toBe("recorded");
    const rows = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, fixture.runId));
    expect(rows).toHaveLength(2);
    const automaticRows = await db.select().from(costEvents)
      .where(isNotNull(costEvents.automaticDedupeKey));
    const automaticForRun = automaticRows.filter((row) => row.heartbeatRunId === fixture.runId);
    expect(automaticForRun).toHaveLength(1);
    expect(automaticForRun[0]?.automaticDedupeKey).toBe(`heartbeat-auto:v1:${fixture.companyId}:${fixture.runId}:measured`);
  }, 20_000);
});
