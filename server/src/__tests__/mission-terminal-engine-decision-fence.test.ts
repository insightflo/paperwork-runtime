import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missions, operatorDecisions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createDecision, type DecisionRow } from "../services/paperwork-engine-decision.js";
import type { PaperworkEngineClient } from "../services/paperwork-engine-client.js";
import {
  definition, installSleepTrigger, isFenceBlockingPair, isFenceHeldBy, missionFenceKey, reconcile,
  seedCloseoutMission, sessionDb, waitForFenceLock,
} from "./mission-superseded-plan-closeout.fixture.js";

const CLOSEOUT_SESSION = "p020-engine-closeout-settlement";
const WRITER_SESSION = "p020-engine-writer";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping engine decision fence tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("mission-terminal-engine-decision-"); }, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });

const T0 = "2026-06-01T00:00:00Z";
function decisionRow(companyId: string, requestKey: string, requestHash: string): DecisionRow {
  return { id: randomUUID(), company_id: companyId, quality_action_id: null, quality_binding: null,
    request_key: requestKey, request_hash: requestHash, schema_version: 1, status: "pending",
    priority: "medium", interaction_type: "action", title: "t", description: "d",
    source_type: "test", source_id: "s", source_context: {}, issue_id: null,
    requested_by_agent_id: null, requested_by_user_id: null, definition: {}, result: null,
    resolved_by_user_id: null, resolved_at: null, cancelled_at: null,
    continuation_mode: "none", created_at: T0, updated_at: T0 };
}
function engineStub(row: DecisionRow) {
  const calls: unknown[] = [];
  const client = { call: async (_method: string, params: unknown) => {
    calls.push(params);
    return { created: true, decision: row };
  } } as unknown as PaperworkEngineClient;
  return { client, calls };
}
function createParams(seed: Awaited<ReturnType<typeof seedCloseoutMission>>, requestKey: string, extra: Record<string, unknown> = {}) {
  return { company_id: seed.companyId, request_key: requestKey, request_hash: `hash-${requestKey}`,
    priority: "medium" as const, interaction_type: "action" as const, title: "t", description: "d",
    source_type: "test", source_id: "s", source_context: { missionId: seed.missionId },
    definition: {}, continuation_mode: "none" as const, ...extra };
}

describeDb("engine decision.create mission terminal fence", () => {
  it("rejects a direct mission-scoped create on a completed mission before invoking the engine", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(missions).set({ status: "completed" }).where(eq(missions.id, seed.missionId));
    const requestKey = `engine-terminal-${randomUUID()}`;
    const stub = engineStub(decisionRow(seed.companyId, requestKey, `hash-${requestKey}`));
    await expect(createDecision(stub.client, createParams(seed, requestKey), { admissionDb: seed.db } as never))
      .rejects.toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
    expect(stub.calls).toHaveLength(0);
    expect(await seed.db.select().from(operatorDecisions).where(eq(operatorDecisions.requestKey, requestKey))).toHaveLength(0);
  });

  it("rejects an issue-linked create when the issue mission is completed", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(missions).set({ status: "completed" }).where(eq(missions.id, seed.missionId));
    const requestKey = `engine-issue-${randomUUID()}`;
    const stub = engineStub(decisionRow(seed.companyId, requestKey, `hash-${requestKey}`));
    const params = createParams(seed, requestKey, { source_context: {}, issue_id: seed.oversightIssueId });
    await expect(createDecision(stub.client, params, { admissionDb: seed.db } as never))
      .rejects.toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
    expect(stub.calls).toHaveLength(0);
  });

  it("blocks at the closeout fence, then rejects after the settlement commits", async () => {
    const closeoutDb = sessionDb(tempDb!.connectionString, CLOSEOUT_SESSION);
    const raceDb = sessionDb(tempDb!.connectionString, WRITER_SESSION);
    const seed = await seedCloseoutMission(tempDb!.connectionString, false, closeoutDb);
    const fenceKey = missionFenceKey(seed.companyId, seed.missionId);
    const requestKey = `engine-race-${randomUUID()}`;
    const stub = engineStub(decisionRow(seed.companyId, requestKey, `hash-${requestKey}`));
    const remove = await installSleepTrigger(closeoutDb, "issues", seed.candidateIssueId, 0.5);
    try {
      const closing = reconcile(seed);
      await waitForFenceLock(seed.db, fenceKey, isFenceHeldBy(CLOSEOUT_SESSION), "closeout holds the mission fence");
      const write = createDecision(stub.client, createParams(seed, requestKey), { admissionDb: raceDb } as never)
        .then(() => "created", (error) => error);
      const contention = await waitForFenceLock(seed.db, fenceKey, isFenceBlockingPair(CLOSEOUT_SESSION, WRITER_SESSION),
        "engine writer waits behind closeout");
      expect(contention.filter((row) => !row.granted)[0]?.query).toContain("pg_advisory_xact_lock");
      expect((await closing).status).toBe("completed");
      expect(await write).toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
      expect(stub.calls).toHaveLength(0);
      expect(await seed.db.select().from(operatorDecisions).where(eq(operatorDecisions.requestKey, requestKey))).toHaveLength(0);
    } finally { await remove(); await raceDb.$client.end({ timeout: 5 }); await closeoutDb.$client.end({ timeout: 5 }); }
  });

  it("preserves replay of an already-applied key on a terminal mission", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const requestKey = `engine-replay-${randomUUID()}`;
    const requestHash = `hash-${requestKey}`;
    await seed.db.insert(operatorDecisions).values({ companyId: seed.companyId, requestKey, requestHash,
      status: "cancelled", interactionType: "action", title: "old", sourceType: "test", sourceId: "s",
      sourceContext: { missionId: seed.missionId }, definition, cancelledAt: new Date() });
    await seed.db.update(missions).set({ status: "completed" }).where(eq(missions.id, seed.missionId));
    const row = decisionRow(seed.companyId, requestKey, requestHash);
    const client = { call: async () => ({ created: false, replayed: true, decision: row }) } as unknown as PaperworkEngineClient;
    await expect(createDecision(client, createParams(seed, requestKey), { admissionDb: seed.db } as never))
      .resolves.toEqual({ created: false, replayed: true, decision: row });
  });
});
