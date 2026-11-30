// P0-12 backfill 회귀: SQL 후보 선택은 evaluator 의 conservative superset 이어야 하고,
// legacy JSON 의 malformed expiry 캐스트 오류가 전체 스윕을 중단시키면 안 된다.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, issues, missions, operatorDecisions, workflowTransitionEvents, type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { reconcileStaleMissionHumanCards } from "../services/operator-decision-stale-card-reconciler.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const T0 = new Date("2026-11-20T00:00:00.000Z");

describeDb("stale mission human card reconciler legacy backfill", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("stale-card-backfill-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await database?.cleanup(); });

  async function world(missionStatus = "active") {
    const w = { companyId: randomUUID(), agentId: randomUUID(), missionId: randomUUID(), issueId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "BackfillCo", issuePrefix: `K${randomUUID().slice(0, 4)}` });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId, ownerAgentId: w.agentId, title: "Mission", status: missionStatus });
    await db.insert(issues).values({ id: w.issueId, companyId: w.companyId, missionId: w.missionId, title: "Anchor", status: "in_progress", assigneeAgentId: w.agentId });
    return w;
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function insertEvent(w: World, id: string, createdAt: Date, decision = "request_input") {
    await db.insert(workflowTransitionEvents).values({
      id, companyId: w.companyId, missionId: w.missionId, eventType: "mission_owner_decision", layer: "mission_owner_recovery",
      payload: { decision }, createdAt,
    });
  }

  async function insertCard(w: World, input: {
    sourceId: string; createdAt: Date; status?: "pending" | "resolved"; sourceContext?: Record<string, unknown>; issueId?: string | null;
  }) {
    const id = randomUUID();
    const status = input.status ?? "pending";
    await db.insert(operatorDecisions).values({
      id, companyId: w.companyId, requestKey: `moi1:${randomUUID()}`, requestHash: randomUUID(), status,
      interactionType: "single_select", title: "Human input", description: "",
      sourceType: "mission_owner_human_input", sourceId: input.sourceId,
      sourceContext: { missionId: w.missionId, workflowId: null, workflowRunId: null, artifactRefs: [], ...(input.sourceContext ?? {}) },
      issueId: input.issueId === undefined ? w.issueId : input.issueId,
      definition: { options: [], actions: [], selection: null,
        comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 }, approvedScope: [], forbiddenScope: [] },
      continuationMode: "none", requestedByAgentId: w.agentId, createdAt: input.createdAt,
      ...(status === "resolved" ? { result: { actionId: "answer" }, resolvedByUserId: "board", resolvedAt: input.createdAt } : {}),
    });
    return id;
  }
  const row = (id: string) => db.select().from(operatorDecisions).where(eq(operatorDecisions.id, id)).then((rows) => rows[0] ?? null);

  it("includes legacy rows without stamped decisionKind when comparing same-kind replacements", async () => {
    const w = await world();
    const oldEventId = randomUUID(), newEventId = randomUUID();
    await insertEvent(w, oldEventId, new Date("2026-11-19T00:00:00.000Z"));
    await insertEvent(w, newEventId, new Date("2026-11-19T01:00:00.000Z"));
    const older = await insertCard(w, { sourceId: oldEventId, createdAt: new Date("2026-11-19T00:00:00.000Z") });
    const newer = await insertCard(w, { sourceId: newEventId, createdAt: new Date("2026-11-19T01:00:00.000Z"), status: "resolved" });

    const result = await reconcileStaleMissionHumanCards(db, { companyId: w.companyId, missionId: w.missionId, now: T0 });

    expect(result).toMatchObject({ checked: 1, cancelled: 1, cancelledIds: [older], errors: 0 });
    expect((await row(older))?.status).toBe("cancelled");
    expect((await row(newer))?.status).toBe("resolved");
  });

  it("counts malformed expiry rows and continues the sweep instead of aborting PostgreSQL evaluation", async () => {
    const malformedWorld = await world();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, malformedWorld.issueId));
    const malformed = await insertCard(malformedWorld, {
      sourceId: randomUUID(), createdAt: new Date(T0.getTime() - 25 * 60 * 60 * 1000),
      sourceContext: { expiresAt: "2026-99-01T00:00:00.000Z" },
    });
    const terminalWorld = await world("completed");
    const terminal = await insertCard(terminalWorld, { sourceId: randomUUID(), createdAt: T0 });

    const result = await reconcileStaleMissionHumanCards(db, { now: T0 });

    expect(result.errors).toBe(1);
    expect(result.cancelledIds).toEqual(expect.arrayContaining([malformed, terminal]));
    expect((await row(malformed))?.status).toBe("cancelled");
    expect((await row(terminal))?.status).toBe("cancelled");
  });
});
