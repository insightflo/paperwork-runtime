// P0-21: the owner-recovery current-request READ must not answer 409 for "no current request".
// A 409 stays reserved for the write paths and for anchors that actually carry request facts.
// Every fixture below is produced by the existing writers/routes; nothing is hand-built.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MissionOwnerDecisionSubmit } from "@paperclipai/shared";
import { agents, companies, createDb, heartbeatRuns, issues, missions, operatorDecisions,
  workflowTransitionEvents, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { errorHandler } from "../middleware/index.js";
import { readOwnerHumanRequest } from "../services/missions/owner-human-request-read.js";
import { insertFrozenMissionRecoveryEvidence } from "./helpers/frozen-workflow-run.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { publishLiveEvent } from "../services/live-events.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type World = { companyId: string; missionId: string; agentId: string; sourceId: string;
  issueId: string; runId: string; oldRunId: string; evidence: string };
const keyed = (requestKey = "A", expectedCurrentLifetimeId: string | null = null,
  reason = "원문", evidence = "원천 근거"): MissionOwnerDecisionSubmit => ({ decision: "request_input", reason,
  nextAction: "사람 확인", evidence,
  humanRequest: { schemaVersion: 1, requestKey, expectedCurrentLifetimeId } });

describeDb("P0-21 owner-recovery current read status", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("c08-owner-current-status-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await database?.cleanup(); });
  async function world(): Promise<World> {
    const w = { companyId: randomUUID(), missionId: randomUUID(), agentId: randomUUID(),
      sourceId: randomUUID(), issueId: randomUUID(), runId: randomUUID(), oldRunId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "P021", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId,
      ownerAgentId: w.agentId, title: "P021", status: "active" });
    await db.insert(issues).values([
      { id: w.sourceId, companyId: w.companyId, missionId: w.missionId, title: "Source", status: "blocked" },
      { id: w.issueId, companyId: w.companyId, missionId: w.missionId, title: "Owner action",
        status: "in_progress", assigneeAgentId: w.agentId,
        originKind: "mission_main_executor_unblock", originId: w.sourceId },
    ]);
    await db.insert(heartbeatRuns).values([w.oldRunId, w.runId].map((id) => ({ id,
      companyId: w.companyId, agentId: w.agentId, issueId: w.issueId,
      status: id === w.runId ? "running" : "succeeded" })));
    await db.update(issues).set({ checkoutRunId: w.runId }).where(eq(issues.id, w.issueId));
    const recovery = await insertFrozenMissionRecoveryEvidence(db, { companyId: w.companyId, missionId: w.missionId });
    return { ...w, evidence: recovery.evidence };
  }
  function app(w: World) {
    const server = express(); server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: w.agentId, companyId: w.companyId, runId: w.runId };
      next();
    });
    server.use("/api", workflowAgentApiRoutes(db)); server.use(errorHandler); return server;
  }
  const url = (w: World) => `/api/issues/${w.issueId}/owner-recovery/decision`;
  // A heartbeat that exists but belongs to another mission is the production "probe fails" shape.
  const get = (w: World, runId = w.runId) =>
    request(app({ ...w, runId })).get(`${url(w)}/current`);
  const read = (w: World, runId = w.runId) => readOwnerHumanRequest({ db, companyId: w.companyId,
    issueId: w.issueId, actor: { actorType: "agent", actorId: w.agentId, agentId: w.agentId, runId } });
  const events = (w: World) => db.select().from(workflowTransitionEvents)
    .where(eq(workflowTransitionEvents.companyId, w.companyId)).orderBy(workflowTransitionEvents.id);
  const snapshot = (w: World) => Promise.all([
    events(w), db.select().from(issues).where(eq(issues.companyId, w.companyId)).orderBy(issues.id),
    db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId)),
  ]);
  // Reads are read-only: every response is checked against an unchanged row set and no live event.
  async function getExpecting(w: World, status: number, runId = w.runId) {
    const before = await snapshot(w), emitted = vi.mocked(publishLiveEvent).mock.calls.length;
    const response = await get(w, runId);
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect(await snapshot(w)).toEqual(before);
    expect(vi.mocked(publishLiveEvent).mock.calls).toHaveLength(emitted);
    return response.body;
  }

  it("answers no-current-request with 200 and the nullable shape, never 409", async () => {
    const w = await world(), other = await world();
    // Nothing was ever requested on this anchor: this is "no current request", not a conflict.
    const body = await getExpecting(w, 200, other.runId);
    expect(body).toMatchObject({ lifetimeId: null, requestKey: null, anchorIssueId: w.issueId,
      recoveryNeeded: false, closure: null, card: null, delivery: null, resubmit: null });
    expect(await events(w)).toHaveLength(0);
    // The projection itself keeps its fail-closed contract; only the read response is re-mapped.
    await expect(read(w, other.runId)).rejects.toMatchObject({ status: 409 });
  });

  it("keeps a present request and real conflicts unchanged on the same read path", async () => {
    const w = await world(), other = await world();
    const first = await request(app(w)).post(url(w)).send(keyed("A", null, "원문", w.evidence));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(await getExpecting(w, 200)).toMatchObject({ lifetimeId: first.body.lifetimeId,
      requestKey: "A", anchorIssueId: w.issueId, recoveryNeeded: true,
      card: { id: first.body.operatorDecisionId, status: "pending" } });
    // A mapping that hid real conflicts would turn this documented fail-closed read into 200.
    await getExpecting(w, 409, other.runId);
    const [pending] = (await db.select().from(operatorDecisions)
      .where(eq(operatorDecisions.companyId, w.companyId))).filter((row) => row.status === "pending");
    await operatorDecisionWriteService(db).resolve(pending!.id,
      { actionId: "approve", selectedOptionIds: ["approve"], comment: "확인" }, "board");
    // Answering the card does not create a new current request, so the read is still 200 (not 409).
    expect((await getExpecting(w, 200)).lifetimeId).toBe(first.body.lifetimeId);
  });
});
