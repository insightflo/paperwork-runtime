import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, collabThreads, companies, companyMemberships,
  issues, missions, workflowDefinitions, workflowRuns, type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { activityRoutes } from "../routes/activity.js";
import { collabChannelsRoutes } from "../routes/collab-channels.js";
import { agentGovernanceLearningRoutes } from "../routes/agent-governance-learning.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

let db: Db;
let closeDb: () => void = () => undefined;

beforeAll(async () => {
  const terminal = await terminalDatabase();
  db = terminal.db;
  closeDb = terminal.close;
}, 60_000);
afterAll(() => closeDb());

type Actor = Record<string, unknown>;
function appWithActor(actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { actor?: unknown }).actor = actor;
    next();
  });
  app.use("/api", activityRoutes(db));
  app.use("/api", collabChannelsRoutes(db));
  app.use("/api", agentGovernanceLearningRoutes(db));
  app.use(errorHandler);
  return app;
}

const sessionActor = (userId: string, companyIds: string[]): Actor => ({
  type: "board", userId, companyIds, source: "session", isInstanceAdmin: false,
});
const localImplicitActor = (): Actor => ({
  type: "board", userId: "local-board", isInstanceAdmin: true, source: "local_implicit",
});

async function seedIsolationWorld() {
  const [companyA] = await db.insert(companies).values({ name: `IsoA-${randomUUID()}`, issuePrefix: randomUUID() }).returning();
  const [companyB] = await db.insert(companies).values({ name: `IsoB-${randomUUID()}`, issuePrefix: randomUUID() }).returning();
  const [ownerAgent] = await db.insert(agents).values({ companyId: companyA.id, name: "owner", status: "running" }).returning();
  const [producerAgent] = await db.insert(agents).values({ companyId: companyA.id, name: "producer", status: "running" }).returning();
  const [validatorAgent] = await db.insert(agents).values({ companyId: companyA.id, name: "validator", status: "running" }).returning();
  const [mission] = await db.insert(missions).values({ companyId: companyA.id, ownerAgentId: ownerAgent.id, title: "M" }).returning();
  const [workflow] = await db.insert(workflowDefinitions).values({ companyId: companyA.id, missionId: mission.id, name: "W" }).returning();
  const [run] = await db.insert(workflowRuns).values({
    companyId: companyA.id, missionId: mission.id, workflowId: workflow.id, triggeredBy: "p01-test",
  }).returning();
  const [issue] = await db.insert(issues).values({
    companyId: companyA.id, missionId: mission.id, assigneeAgentId: producerAgent.id, title: "I",
  }).returning();
  const suffix = randomUUID().slice(0, 8);
  const users = {
    viewer: `viewer-${suffix}`, member: `member-${suffix}`,
    admin: `admin-${suffix}`, owner: `owner-${suffix}`, outsider: `outsider-${suffix}`,
  };
  await db.insert(companyMemberships).values([
    { companyId: companyA.id, principalType: "user", principalId: users.viewer, status: "active", membershipRole: "viewer" },
    { companyId: companyA.id, principalType: "user", principalId: users.member, status: "active", membershipRole: "member" },
    { companyId: companyA.id, principalType: "user", principalId: users.admin, status: "active", membershipRole: "admin" },
    { companyId: companyA.id, principalType: "user", principalId: users.owner, status: "active", membershipRole: "owner" },
    { companyId: companyB.id, principalType: "user", principalId: users.outsider, status: "active", membershipRole: "owner" },
  ]);
  return { companyA, companyB, ownerAgent, producerAgent, validatorAgent, mission, run, issue, users };
}

describe("P1-11 Phase 0.1 isolation, viewer-write & actor-spoofing guards", () => {
  it("blocks cross-company user writes on activity, collab-channels, and governance", async () => {
    const w = await seedIsolationWorld();
    const outsider = appWithActor(sessionActor(w.users.outsider, [w.companyB.id]));
    const actRes = await request(outsider).post(`/api/companies/${w.companyA.id}/activity`)
      .send({ actorType: "user", actorId: w.users.outsider, action: "x", entityType: "issue", entityId: "e1" });
    expect(actRes.status).toBe(403);
    const chRes = await request(outsider).post(`/api/companies/${w.companyA.id}/collab-channels`)
      .send({ name: "Hijack", memberAgentIds: [w.ownerAgent.id] });
    expect(chRes.status).toBe(403);
    const memRes = await request(outsider).post(`/api/companies/${w.companyA.id}/memory-reviews`)
      .send({ agentId: w.ownerAgent.id, targetPath: "MEMORY.md", beforeContent: "a", afterContent: "b", summary: "s" });
    expect(memRes.status).toBe(403);
  });

  it("blocks viewer mutations with 403 across all guarded routes while allowing reads", async () => {
    const w = await seedIsolationWorld();
    const adminApp = appWithActor(sessionActor(w.users.admin, [w.companyA.id]));
    const viewerApp = appWithActor(sessionActor(w.users.viewer, [w.companyA.id]));
    const ch = (await request(adminApp).post(`/api/companies/${w.companyA.id}/collab-channels`)
      .send({ name: "Ops", memberAgentIds: [w.ownerAgent.id, w.producerAgent.id] })).body;
    const th = (await request(adminApp).post(`/api/companies/${w.companyA.id}/collab-channels/${ch.id}/threads`)
      .send({ title: "T", body: "hi" })).body;
    await db.update(collabThreads).set({ status: "paused" }).where(eq(collabThreads.id, th.id));
    const hud = (await request(adminApp).post(`/api/companies/${w.companyA.id}/collab-channels/huddles`).send({
      missionId: w.mission.id, workflowRunId: w.run.id, sourceStepId: "qa", sourceIssueId: w.issue.id,
      ownerAgentId: w.ownerAgent.id, producerAgentId: w.producerAgent.id, validatorAgentId: w.validatorAgent.id,
      failureSummary: "QA reject", verdict: "REQUEST_CHANGES", failureKind: "qa_rejection", qaFailureCount: 1,
    })).body;
    const rev = (await request(adminApp).post(`/api/companies/${w.companyA.id}/memory-reviews`).send({
      agentId: w.ownerAgent.id, targetPath: "MEMORY.md", beforeContent: "a", afterContent: "b", summary: "s",
    })).body;
    const draft = (await request(adminApp).post(`/api/companies/${w.companyA.id}/skill-drafts`).send({
      slug: `sk-${randomUUID().slice(0, 6)}`, title: "S", description: "D", steps: ["step 1"], sourceRunId: w.run.id,
    })).body;

    for (const reqPromise of [
      request(viewerApp).post(`/api/companies/${w.companyA.id}/activity`)
        .send({ actorType: "user", actorId: w.users.viewer, action: "a", entityType: "e", entityId: "1" }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/collab-channels`)
        .send({ name: "V", memberAgentIds: [w.ownerAgent.id] }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/collab-channels/${ch.id}/threads`)
        .send({ title: "V", body: "v" }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/collab-channels/${ch.id}/threads/${th.id}/messages`)
        .send({ body: "v" }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/collab-channels/${ch.id}/threads/${th.id}/resume`).send({}),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/collab-channels/huddles`).send({
        missionId: w.mission.id, workflowRunId: w.run.id, sourceStepId: "qa2",
        ownerAgentId: w.ownerAgent.id, producerAgentId: w.producerAgent.id, validatorAgentId: w.validatorAgent.id,
        failureSummary: "QA", verdict: "REQUEST_CHANGES", failureKind: "qa_rejection", qaFailureCount: 1,
      }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/collab-channels/huddles/${hud.threadId}/turns`)
        .send({ actorAgentId: w.producerAgent.id, body: "turn" }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/collab-channels/huddles/${hud.threadId}/decide`)
        .send({ actorAgentId: w.ownerAgent.id, decision: { kind: "escalate", rationale: "r", escalationReason: "e" } }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/memory-reviews`).send({
        agentId: w.ownerAgent.id, targetPath: "MEMORY.md", beforeContent: "a", afterContent: "b", summary: "s",
      }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/memory-reviews/${rev.id}/decide`).send({ decision: "approve" }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/skill-drafts`).send({
        slug: "v-sk", title: "V", description: "D", steps: ["1"], sourceRunId: w.run.id,
      }),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/skill-drafts/${draft.id}/promote`),
      request(viewerApp).post(`/api/companies/${w.companyA.id}/skill-drafts/${draft.id}/discard`),
    ]) {
      expect((await reqPromise).status).toBe(403);
    }
    expect((await request(viewerApp).get(`/api/companies/${w.companyA.id}/activity`)).status).toBe(200);
    expect((await request(viewerApp).get(`/api/companies/${w.companyA.id}/collab-channels`)).status).toBe(200);
    expect((await request(viewerApp).get(`/api/companies/${w.companyA.id}/memory-reviews`)).status).toBe(200);
    expect((await request(viewerApp).get(`/api/companies/${w.companyA.id}/skill-drafts`)).status).toBe(200);
  });

  it("enforces member vs admin/owner/local_implicit & same-company agent boundaries", async () => {
    const w = await seedIsolationWorld();
    const memberApp = appWithActor(sessionActor(w.users.member, [w.companyA.id]));
    const adminApp = appWithActor(sessionActor(w.users.admin, [w.companyA.id]));
    const ownerApp = appWithActor(sessionActor(w.users.owner, [w.companyA.id]));
    const localApp = appWithActor(localImplicitActor());
    const agentApp = appWithActor({ type: "agent", agentId: w.producerAgent.id, companyId: w.companyA.id, source: "agent_jwt" });

    expect((await request(memberApp).post(`/api/companies/${w.companyA.id}/activity`)
      .send({ actorType: "user", actorId: w.users.member, action: "m", entityType: "e", entityId: "1" })).status).toBe(201);
    const ch = await request(memberApp).post(`/api/companies/${w.companyA.id}/collab-channels`)
      .send({ name: "MemberCh", memberAgentIds: [w.ownerAgent.id, w.producerAgent.id] });
    expect(ch.status).toBe(201);
    const th = await request(memberApp).post(`/api/companies/${w.companyA.id}/collab-channels/${ch.body.id}/threads`)
      .send({ title: "T", body: "hello" });
    expect(th.status).toBe(201);
    expect((await request(agentApp).post(`/api/companies/${w.companyA.id}/collab-channels/${ch.body.id}/threads/${th.body.id}/messages`)
      .send({ body: "agent reply" })).status).toBe(201);

    const hud = await request(memberApp).post(`/api/companies/${w.companyA.id}/collab-channels/huddles`).send({
      missionId: w.mission.id, workflowRunId: w.run.id, sourceStepId: "qa-mem", sourceIssueId: w.issue.id,
      ownerAgentId: w.ownerAgent.id, producerAgentId: w.producerAgent.id, validatorAgentId: w.validatorAgent.id,
      failureSummary: "QA", verdict: "REQUEST_CHANGES", failureKind: "qa_rejection", qaFailureCount: 1,
    });
    expect(hud.status).toBe(201);
    const decBody = { actorAgentId: w.ownerAgent.id, decision: { kind: "escalate", rationale: "need admin", escalationReason: "x" } };
    expect((await request(memberApp).post(`/api/companies/${w.companyA.id}/collab-channels/huddles/${hud.body.threadId}/decide`).send(decBody)).status).toBe(403);
    expect((await request(agentApp).post(`/api/companies/${w.companyA.id}/collab-channels/huddles/${hud.body.threadId}/decide`).send(decBody)).status).toBe(403);
    expect((await request(adminApp).post(`/api/companies/${w.companyA.id}/collab-channels/huddles/${hud.body.threadId}/decide`).send(decBody)).status).toBe(200);

    const rev1 = (await request(memberApp).post(`/api/companies/${w.companyA.id}/memory-reviews`).send({
      agentId: w.ownerAgent.id, targetPath: "MEMORY.md", beforeContent: "1", afterContent: "2", summary: "s",
    })).body;
    const rev2 = (await request(memberApp).post(`/api/companies/${w.companyA.id}/memory-reviews`).send({
      agentId: w.ownerAgent.id, targetPath: "MEMORY.md", beforeContent: "2", afterContent: "3", summary: "s2",
    })).body;
    const dr1 = (await request(memberApp).post(`/api/companies/${w.companyA.id}/skill-drafts`).send({
      slug: `sk1-${randomUUID().slice(0, 6)}`, title: "S1", description: "D", steps: ["1"], sourceRunId: w.run.id,
    })).body;
    const dr2 = (await request(memberApp).post(`/api/companies/${w.companyA.id}/skill-drafts`).send({
      slug: `sk2-${randomUUID().slice(0, 6)}`, title: "S2", description: "D", steps: ["1"], sourceRunId: w.run.id,
    })).body;

    expect((await request(memberApp).post(`/api/companies/${w.companyA.id}/memory-reviews/${rev1.id}/decide`).send({ decision: "approve" })).status).toBe(403);
    expect((await request(memberApp).post(`/api/companies/${w.companyA.id}/skill-drafts/${dr1.id}/promote`)).status).toBe(403);
    expect((await request(memberApp).post(`/api/companies/${w.companyA.id}/skill-drafts/${dr1.id}/discard`)).status).toBe(403);
    expect((await request(ownerApp).post(`/api/companies/${w.companyA.id}/skill-drafts/${dr1.id}/promote`)).status).toBe(200);
    expect((await request(localApp).post(`/api/companies/${w.companyA.id}/skill-drafts/${dr2.id}/discard`)).status).toBe(200);
    expect((await request(localApp).post(`/api/companies/${w.companyA.id}/memory-reviews/${rev2.id}/decide`).send({ decision: "reject" })).status).toBe(200);
    expect((await request(localApp).post(`/api/companies/${w.companyA.id}/activity`)
      .send({ actorType: "user", actorId: "local-board", action: "local", entityType: "e", entityId: "1" })).status).toBe(201);
  });

  it("ignores spoofed req.body.userId on memory-reviews decide and records actorId in audit log", async () => {
    const w = await seedIsolationWorld();
    const adminApp = appWithActor(sessionActor(w.users.admin, [w.companyA.id]));
    const rev = (await request(adminApp).post(`/api/companies/${w.companyA.id}/memory-reviews`).send({
      agentId: w.ownerAgent.id, targetPath: "MEMORY.md", beforeContent: "old", afterContent: "new", summary: "anti-spoof",
    })).body;

    const decided = await request(adminApp)
      .post(`/api/companies/${w.companyA.id}/memory-reviews/${rev.id}/decide`)
      .send({ decision: "approve", userId: "spoofed-victim-id", note: "legit" });
    expect(decided.status).toBe(200);
    expect(decided.body.reviewedByUserId).toBe(w.users.admin);
    expect(decided.body.reviewedByUserId).not.toBe("spoofed-victim-id");

    const logs = await db.select().from(activityLog).where(eq(activityLog.entityId, rev.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      companyId: w.companyA.id, actorType: "user", actorId: w.users.admin,
      action: "memory_review.approved", entityType: "memory_review", entityId: rev.id,
    });
  });
});
