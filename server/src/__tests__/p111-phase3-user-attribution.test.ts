import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  instanceUserRoles,
  issues,
  type Db,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { activityRoutes } from "../routes/activity.js";
import { approvalRoutes } from "../routes/approvals.js";
import {
  isLocalBoardActorId,
  logActivity,
  resolveCompanyUserDisplayName,
  resolveCompanyUserDisplayNames,
} from "../services/activity-log.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";

let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("p111-p32-attr-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterAll(async () => {
  await db?.$client.end();
  await tempDb?.cleanup();
});

function appWithActor(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { actor?: unknown }).actor = actor;
    next();
  });
  app.use("/api", activityRoutes(db as unknown as Db));
  app.use("/api", approvalRoutes(db as unknown as Db));
  app.use(errorHandler);
  return app;
}

async function seedWorld() {
  const suffix = randomUUID().slice(0, 8);
  const now = new Date();
  const [companyA] = await db.insert(companies).values({ name: `AttrA-${suffix}`, issuePrefix: `AA${suffix}` }).returning();
  const [companyB] = await db.insert(companies).values({ name: `AttrB-${suffix}`, issuePrefix: `AB${suffix}` }).returning();
  const aliceId = `user-alice-${suffix}`;
  const bobId = `user-bob-${suffix}`;
  const opsAdminId = `user-ops-${suffix}`;
  const deletedUserId = `user-deleted-${suffix}`;

  await db.insert(authUsers).values([
    { id: aliceId, name: "Alice Kim", email: `alice-${suffix}@example.com`, emailVerified: true, createdAt: now, updatedAt: now },
    { id: bobId, name: "Bob Outsider", email: `bob-${suffix}@example.com`, emailVerified: true, createdAt: now, updatedAt: now },
    { id: opsAdminId, name: "Ops Admin", email: `ops-${suffix}@example.com`, emailVerified: true, createdAt: now, updatedAt: now },
  ]);
  await db.insert(companyMemberships).values([
    { companyId: companyA.id, principalType: "user", principalId: aliceId, status: "active", membershipRole: "admin" },
    { companyId: companyB.id, principalType: "user", principalId: bobId, status: "active", membershipRole: "owner" },
  ]);
  await db.insert(instanceUserRoles).values({ userId: opsAdminId, role: "instance_admin" });
  const [issue] = await db.insert(issues).values({ companyId: companyA.id, title: "Attribution issue" }).returning();
  return { companyA, companyB, issue, aliceId, bobId, opsAdminId, deletedUserId };
}

describe("P1-11 Phase 3.2 real user attribution", () => {
  it("resolves company members & instance_admins, maps local-board/board with 0 DB queries, and isolates cross-company users", async () => {
    const w = await seedWorld();
    const typedDb = db as unknown as Db;

    const names = await resolveCompanyUserDisplayNames(typedDb, w.companyA.id, [
      w.aliceId,
      w.opsAdminId,
      w.bobId,
      w.deletedUserId,
      "local-board",
      "board",
      "",
      null,
    ]);

    expect(names.get(w.aliceId)).toBe("Alice Kim");
    expect(names.get(w.opsAdminId)).toBe("Ops Admin");
    expect(names.get("local-board")).toBe("Board");
    expect(names.get("board")).toBe("Board");
    expect(names.has(w.bobId)).toBe(false);
    expect(names.has(w.deletedUserId)).toBe(false);
    expect(await resolveCompanyUserDisplayName(typedDb, w.companyA.id, w.bobId)).toBeNull();
    expect(await resolveCompanyUserDisplayName(typedDb, w.companyB.id, w.bobId)).toBe("Bob Outsider");

    const selectSpy = vi.fn();
    const localOnly = await resolveCompanyUserDisplayNames({ select: selectSpy } as unknown as Db, w.companyA.id, [
      "local-board",
      "board",
    ]);
    expect(selectSpy).not.toHaveBeenCalled();
    expect(localOnly.get("local-board")).toBe("Board");
    expect(localOnly.get("board")).toBe("Board");

    const mockFallback = await resolveCompanyUserDisplayNames({} as Db, w.companyA.id, [w.aliceId]);
    expect(mockFallback.size).toBe(0);
    expect(isLocalBoardActorId("local-board")).toBe(true);
    expect(isLocalBoardActorId("board")).toBe(true);
    expect(isLocalBoardActorId(w.aliceId)).toBe(false);
  });

  it("enriches GET /companies/:companyId/activity and GET /issues/:id/activity with company-scoped actorName", async () => {
    const w = await seedWorld();
    await db.insert(activityLog).values([
      { companyId: w.companyA.id, actorType: "user", actorId: w.aliceId, action: "issue.updated", entityType: "issue", entityId: w.issue.id },
      { companyId: w.companyA.id, actorType: "user", actorId: "local-board", action: "issue.created", entityType: "issue", entityId: w.issue.id },
      { companyId: w.companyA.id, actorType: "user", actorId: w.bobId, action: "issue.commented", entityType: "issue", entityId: w.issue.id },
      { companyId: w.companyA.id, actorType: "user", actorId: w.deletedUserId, action: "issue.released", entityType: "issue", entityId: w.issue.id },
      { companyId: w.companyA.id, actorType: "agent", actorId: "agent-1", action: "issue.checked_out", entityType: "issue", entityId: w.issue.id },
      { companyId: w.companyA.id, actorType: "system", actorId: "system", action: "issue.synced", entityType: "issue", entityId: w.issue.id },
    ]);

    const app = appWithActor({
      type: "board", userId: w.aliceId, companyIds: [w.companyA.id], source: "session", isInstanceAdmin: false,
    });
    const companyRes = await request(app).get(`/api/companies/${w.companyA.id}/activity`);
    expect(companyRes.status).toBe(200);
    const issueRes = await request(app).get(`/api/issues/${w.issue.id}/activity`);
    expect(issueRes.status).toBe(200);

    for (const rows of [companyRes.body, issueRes.body] as Array<Array<Record<string, unknown>>>) {
      const byActor = new Map(rows.map((r) => [`${r.actorType}:${r.actorId}`, r]));
      expect(byActor.get(`user:${w.aliceId}`)?.actorName).toBe("Alice Kim");
      expect(byActor.get("user:local-board")?.actorName).toBe("Board");
      expect(byActor.get(`user:${w.bobId}`)?.actorName).toBeNull();
      expect(byActor.get(`user:${w.deletedUserId}`)?.actorName).toBeNull();
      expect("actorName" in (byActor.get("agent:agent-1") ?? {})).toBe(false);
      expect("actorName" in (byActor.get("system:system") ?? {})).toBe(false);
    }
  });

  it("publishes actorName in logActivity live events for company members and local-board without leaking outsiders", async () => {
    const w = await seedWorld();
    const typedDb = db as unknown as Db;
    const events: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(w.companyA.id, (ev) => {
      if (ev.type === "activity.logged") events.push(ev.payload);
    });

    try {
      await logActivity(typedDb, {
        companyId: w.companyA.id, actorType: "user", actorId: w.aliceId,
        action: "issue.updated", entityType: "issue", entityId: w.issue.id,
      });
      await logActivity(typedDb, {
        companyId: w.companyA.id, actorType: "user", actorId: "local-board",
        action: "issue.updated", entityType: "issue", entityId: w.issue.id,
      });
      await logActivity(typedDb, {
        companyId: w.companyA.id, actorType: "user", actorId: w.bobId,
        action: "issue.updated", entityType: "issue", entityId: w.issue.id,
      });
      await logActivity(typedDb, {
        companyId: w.companyA.id, actorType: "system", actorId: "system",
        action: "issue.updated", entityType: "issue", entityId: w.issue.id,
      });
    } finally {
      unsubscribe();
    }

    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({ actorId: w.aliceId, actorName: "Alice Kim" });
    expect(events[1]).toMatchObject({ actorId: "local-board", actorName: "Board" });
    expect(events[2]?.actorName).toBeUndefined();
    expect(events[3]?.actorName).toBeUndefined();
  });

  it("ignores req.body.decidedByUserId spoofing on approve, reject, and request-revision and preserves local-board", async () => {
    const w = await seedWorld();
    const seeded = await db.insert(approvals).values([
      { companyId: w.companyA.id, type: "budget_override_required", status: "pending", payload: { scopeName: "team-1" } },
      { companyId: w.companyA.id, type: "budget_override_required", status: "pending", payload: { scopeName: "team-2" } },
      { companyId: w.companyA.id, type: "budget_override_required", status: "pending", payload: { scopeName: "team-3" } },
      { companyId: w.companyA.id, type: "budget_override_required", status: "pending", payload: { scopeName: "team-4" } },
    ]).returning();

    const aliceApp = appWithActor({
      type: "board", userId: w.aliceId, companyIds: [w.companyA.id], source: "session", isInstanceAdmin: false,
    });
    const localApp = appWithActor({
      type: "board", userId: "local-board", isInstanceAdmin: true, source: "local_implicit",
    });

    const approveRes = await request(aliceApp)
      .post(`/api/approvals/${seeded[0].id}/approve`)
      .send({ decidedByUserId: "spoofed-victim", decisionNote: "ok" });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.decidedByUserId).toBe(w.aliceId);

    const rejectRes = await request(aliceApp)
      .post(`/api/approvals/${seeded[1].id}/reject`)
      .send({ decidedByUserId: "spoofed-victim", decisionNote: "no" });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.decidedByUserId).toBe(w.aliceId);

    const revRes = await request(aliceApp)
      .post(`/api/approvals/${seeded[2].id}/request-revision`)
      .send({});
    expect(revRes.status).toBe(200);
    expect(revRes.body.decidedByUserId).toBe(w.aliceId);

    const localRes = await request(localApp)
      .post(`/api/approvals/${seeded[3].id}/approve`)
      .send({ decidedByUserId: "spoofed-victim" });
    expect(localRes.status).toBe(200);
    expect(localRes.body.decidedByUserId).toBe("local-board");

    for (const [idx, expectedUser] of [
      [0, w.aliceId],
      [1, w.aliceId],
      [2, w.aliceId],
      [3, "local-board"],
    ] as const) {
      const [row] = await db.select().from(approvals).where(eq(approvals.id, seeded[idx].id));
      expect(row.decidedByUserId).toBe(expectedUser);
    }
  });
});
