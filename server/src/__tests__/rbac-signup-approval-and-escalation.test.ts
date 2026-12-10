import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, authUsers, companies, companyMemberships, createDb, instanceUserRoles, invites, joinRequests, permissionGroupMembers, permissionGroups, principalPermissionGrants, startEmbeddedPostgresTestDatabase,
} from "@paperwork/db";
import { errorHandler } from "../middleware/error-handler.js";
import { accessRoutes } from "../routes/access.js";
import { accessService } from "../services/access.js";
const prefix = () => `R${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
describe("Wave 10B signup approval, atomic invite auto-join, and grant escalation locks", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let access: ReturnType<typeof accessService>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-w10b-s2b-");
    db = createDb(tempDb.connectionString); access = accessService(db);
  }, 60_000);
  afterAll(async () => { await tempDb?.cleanup(); });
  function appForActor(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
    app.use("/api", accessRoutes(db, {
      deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [],
    }));
    app.use(errorHandler);
    return app;
  }
  const boardUser = (userId: string, companyId: string, isInstanceAdmin = false) =>
    ({ type: "board", userId, companyIds: [companyId], source: "session", isInstanceAdmin });
  const localActor = (companyId: string) =>
    ({ type: "board", userId: "local-board", companyIds: [companyId], source: "local_implicit", isInstanceAdmin: false });
  const acceptHuman = (userId: string, companyId: string, token: string) =>
    request(appForActor(boardUser(userId, companyId))).post(`/api/invites/${token}/accept`).send({ requestType: "human" });
  async function seedCompany() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: `RBAC ${id.slice(0, 6)}`, issuePrefix: prefix() }); return id;
  }
  async function seedUser(email: string, name = email) {
    const id = randomUUID(); const now = new Date();
    await db.insert(authUsers).values({ id, email, name, emailVerified: true, createdAt: now, updatedAt: now });
    return { id, email };
  }
  async function seedMembership(companyId: string, userId: string, role: string, status = "active") {
    const values = { companyId, principalType: "user", principalId: userId, membershipRole: role, status };
    const [row] = await db.insert(companyMemberships).values(values).returning();
    return row;
  }
  async function seedGrants(companyId: string, principalType: "user" | "group", principalId: string, keys: string[]) {
    if (keys.length === 0) return;
    await db.insert(principalPermissionGrants).values(keys.map((permissionKey) =>
      ({ companyId, principalType, principalId, permissionKey, scope: null })));
  }
  async function seedInvite(companyId: string, opts: { expired?: boolean; defaults?: Record<string, unknown> } = {}) {
    const token = `invite-${randomUUID()}`;
    const [invite] = await db.insert(invites).values({
      companyId, inviteType: "company_join", tokenHash: sha256(token), allowedJoinTypes: "human",
      defaultsPayload: opts.defaults ?? null, expiresAt: new Date(Date.now() + (opts.expired ? -3_600_000 : 3_600_000)),
    }).returning();
    return { token, invite };
  }

  it("auto-approves a fresh human invite with active viewer membership and audit evidence", async () => {
    const companyId = await seedCompany();
    const user = await seedUser(`fresh-${randomUUID()}@example.com`);
    const { token, invite } = await seedInvite(companyId);
    const res = await acceptHuman(user.id, companyId, token);
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("approved");
    expect(res.body.autoApproved).toBe(true);
    expect(res.body.requestEmailSnapshot).toBe(user.email);
    const membership = await db.select().from(companyMemberships)
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, user.id))).then((rows) => rows[0]);
    expect(membership?.status).toBe("active");
    expect(membership?.membershipRole).toBe("viewer");
    const [joinRow] = await db.select().from(joinRequests).where(eq(joinRequests.inviteId, invite.id));
    expect(joinRow?.status).toBe("approved");
    expect(joinRow?.requestingUserId).toBe(user.id);
    const audit = await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "invite.human_auto_approved")));
    expect(audit.some((row) => row.entityId === invite.id && row.details?.joinRequestId === joinRow?.id)).toBe(true);
  });

  it("keeps invite acceptance single-use under concurrent accepts", async () => {
    const companyId = await seedCompany();
    const user = await seedUser(`race-${randomUUID()}@example.com`);
    const { token, invite } = await seedInvite(companyId);
    const responses = await Promise.all([acceptHuman(user.id, companyId, token), acceptHuman(user.id, companyId, token)]);
    expect(responses.map((res) => res.status).sort()).toEqual([202, 409]);
    expect(await db.select().from(joinRequests).where(eq(joinRequests.inviteId, invite.id))).toHaveLength(1);
    expect(await db.select().from(companyMemberships)
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, user.id)))).toHaveLength(1);
  });

  it("rejects expired, suspended, and already-active invite acceptance without demotion", async () => {
    const expiredCompany = await seedCompany();
    const expiredUser = await seedUser(`expired-${randomUUID()}@example.com`);
    const expiredInvite = await seedInvite(expiredCompany, { expired: true });
    expect((await acceptHuman(expiredUser.id, expiredCompany, expiredInvite.token)).status).toBe(409);
    const suspendedCompany = await seedCompany();
    const suspendedUser = await seedUser(`suspended-${randomUUID()}@example.com`);
    await seedMembership(suspendedCompany, suspendedUser.id, "member", "suspended");
    const suspendedInvite = await seedInvite(suspendedCompany);
    expect((await acceptHuman(suspendedUser.id, suspendedCompany, suspendedInvite.token)).status).toBe(403);
    const ownerCompany = await seedCompany();
    const owner = await seedUser(`owner-${randomUUID()}@example.com`);
    await seedMembership(ownerCompany, owner.id, "owner");
    const ownerInvite = await seedInvite(ownerCompany, { defaults: { human: { membershipRole: "viewer" } } });
    expect((await acceptHuman(owner.id, ownerCompany, ownerInvite.token)).status).toBe(409);
    const ownerMembership = await db.select().from(companyMemberships)
      .where(and(eq(companyMemberships.companyId, ownerCompany), eq(companyMemberships.principalId, owner.id))).then((rows) => rows[0]);
    expect(ownerMembership?.membershipRole).toBe("owner");
    expect((await db.select().from(invites).where(eq(invites.id, ownerInvite.invite.id)))[0]?.acceptedAt).toBeNull();
  });

  it("enforces grant subset locks for direct member grants and invite defaults", async () => {
    const companyId = await seedCompany();
    const grantor = await seedUser(`grantor-${randomUUID()}@example.com`);
    const target = await seedUser(`target-${randomUUID()}@example.com`);
    await seedMembership(companyId, grantor.id, "member");
    const targetMembership = await seedMembership(companyId, target.id, "viewer");
    await seedGrants(companyId, "user", grantor.id, ["users:manage_permissions", "users:invite", "tasks:assign"]);
    const app = appForActor(boardUser(grantor.id, companyId));
    const unheldDirect = await request(app)
      .patch(`/api/companies/${companyId}/members/${targetMembership.id}/permissions`)
      .send({ grants: [{ permissionKey: "joins:approve" }] });
    expect(unheldDirect.status).toBe(403);
    expect(unheldDirect.body.error).toMatch(/personally hold/);
    const heldDirect = await request(app)
      .patch(`/api/companies/${companyId}/members/${targetMembership.id}/permissions`)
      .send({ grants: [{ permissionKey: "tasks:assign" }] });
    expect(heldDirect.status).toBe(200);
    const unheldInvite = await request(app).post(`/api/companies/${companyId}/invites`).send({
      allowedJoinTypes: "human",
      defaultsPayload: { human: { grants: [{ permissionKey: "joins:approve" }] } },
    });
    expect(unheldInvite.status).toBe(403);
    expect(unheldInvite.body.error).toMatch(/personally hold/);
    const manageInvite = await request(app).post(`/api/companies/${companyId}/invites`).send({
      allowedJoinTypes: "human",
      defaultsPayload: { human: { grants: [{ permissionKey: "users:manage_permissions" }] } },
    });
    expect(manageInvite.status).toBe(403);
    expect(manageInvite.body.error).toMatch(/cannot be delegated/);
    const heldInvite = await request(app).post(`/api/companies/${companyId}/invites`).send({
      allowedJoinTypes: "human",
      defaultsPayload: { human: { grants: [{ permissionKey: "tasks:assign" }] } },
    });
    expect(heldInvite.status).toBe(201);
  });

  it("enforces group grant subset locks and never inherits users:manage_permissions", async () => {
    const companyId = await seedCompany();
    const grantor = await seedUser(`group-grantor-${randomUUID()}@example.com`);
    const inheritor = await seedUser(`inheritor-${randomUUID()}@example.com`);
    await seedMembership(companyId, grantor.id, "member");
    await seedMembership(companyId, inheritor.id, "member");
    await seedGrants(companyId, "user", grantor.id, ["users:manage_permissions", "tasks:assign"]);
    const [group] = await db.insert(permissionGroups).values({ companyId, name: `g-${randomUUID()}` }).returning();
    const app = appForActor(boardUser(grantor.id, companyId));
    expect((await request(app).patch(`/api/companies/${companyId}/permission-groups/${group.id}/permissions`)
      .send({ grants: [{ permissionKey: "joins:approve" }] })).status).toBe(403);
    expect((await request(app).patch(`/api/companies/${companyId}/permission-groups/${group.id}/permissions`)
      .send({ grants: [{ permissionKey: "users:manage_permissions" }] })).status).toBe(403);
    expect((await request(app).patch(`/api/companies/${companyId}/permission-groups/${group.id}/permissions`)
      .send({ grants: [{ permissionKey: "tasks:assign" }] })).status).toBe(200);
    await db.insert(permissionGroupMembers).values({ companyId, groupId: group.id, userId: inheritor.id });
    await seedGrants(companyId, "group", group.id, ["users:manage_permissions", "joins:approve"]);
    expect(await access.canUser(companyId, inheritor.id, "joins:approve")).toBe(true);
    expect(await access.canUser(companyId, inheritor.id, "users:manage_permissions")).toBe(false);
  });

  it("blocks delegated member escalation into privileged permission groups", async () => {
    const companyId = await seedCompany();
    const delegate = await seedUser(`delegate-${randomUUID()}@example.com`);
    const owner = await seedUser(`owner-${randomUUID()}@example.com`);
    const admin = await seedUser(`admin-${randomUUID()}@example.com`);
    const target = await seedUser(`target-${randomUUID()}@example.com`);
    await seedMembership(companyId, delegate.id, "member");
    await seedMembership(companyId, owner.id, "owner");
    await seedMembership(companyId, admin.id, "admin");
    await seedMembership(companyId, target.id, "viewer");
    await seedGrants(companyId, "user", delegate.id, ["users:manage_permissions"]);
    const [group] = await db.insert(permissionGroups).values({ companyId, name: `g-${randomUUID()}` }).returning();
    await seedGrants(companyId, "group", group.id, ["agents:create"]);
    const put = (userId: string, addUserId: string) => request(appForActor(boardUser(userId, companyId)))
      .put(`/api/companies/${companyId}/permission-groups/${group.id}/members`).send({ addUserIds: [addUserId] });
    expect((await put(delegate.id, delegate.id)).status).toBe(403);
    expect((await put(owner.id, target.id)).status).toBe(200);
    expect((await put(admin.id, admin.id)).status).toBe(200);
  });

  it("derives pending, suspended, active, local, and instance-admin access states", async () => {
    const companyId = await seedCompany();
    const pending = await seedUser(`pending-${randomUUID()}@example.com`);
    const suspended = await seedUser(`suspended-me-${randomUUID()}@example.com`);
    const active = await seedUser(`active-${randomUUID()}@example.com`);
    const admin = await seedUser(`instance-${randomUUID()}@example.com`);
    await seedMembership(companyId, suspended.id, "member", "suspended");
    await seedMembership(companyId, active.id, "member");
    await db.insert(instanceUserRoles).values({ userId: admin.id, role: "instance_admin" });
    const readMe = (actor: Record<string, unknown>) => request(appForActor(actor)).get("/api/access/me");
    expect((await readMe(boardUser(pending.id, companyId))).body.signupStatus).toBe("pending");
    expect((await readMe(boardUser(suspended.id, companyId))).body.signupStatus).toBe("suspended");
    const activeRes = await readMe(boardUser(active.id, companyId));
    expect(activeRes.body.signupStatus).toBe("active");
    expect(activeRes.body.companyIds).toContain(companyId);
    expect(activeRes.body.rolesByCompany[companyId]).toBe("member");
    const adminRes = await readMe(boardUser(admin.id, companyId));
    expect(adminRes.body.signupStatus).toBe("active");
    expect(adminRes.body.isInstanceAdmin).toBe(true);
    expect((await readMe(localActor(companyId))).body.signupStatus).toBe("active");
  });

  it("paginates admin users while separating pending, suspended, and active counts", async () => {
    const companyId = await seedCompany();
    const marker = randomUUID().replaceAll("-", "").slice(0, 10);
    const pending = await seedUser(`pending-${marker}@example.com`);
    const suspended = await seedUser(`suspended-${marker}@example.com`);
    const active = await seedUser(`active-${marker}@example.com`);
    await seedMembership(companyId, suspended.id, "member", "suspended");
    await seedMembership(companyId, active.id, "member");
    const adminActor = boardUser(randomUUID(), companyId, true);
    const page1 = await request(appForActor(adminActor))
      .get(`/api/admin/users?search=${marker}&status=all&limit=2&offset=0`);
    expect(page1.status).toBe(200);
    expect(page1.body.total).toBe(3);
    expect(page1.body.users).toHaveLength(2);
    expect(page1.body.counts).toEqual({ all: 3, pending: 1, suspended: 1, active: 1 });
    const page2 = await request(appForActor(adminActor))
      .get(`/api/admin/users?search=${marker}&status=all&limit=2&offset=2`);
    expect(page2.body.users).toHaveLength(1);
    const pendingRes = await request(appForActor(adminActor))
      .get(`/api/admin/users?search=${marker}&status=pending`);
    expect(pendingRes.body.total).toBe(1);
    expect(pendingRes.body.users[0].id).toBe(pending.id);
    const suspendedRes = await request(appForActor(adminActor))
      .get(`/api/admin/users?search=${marker}&status=suspended`);
    expect(suspendedRes.body.total).toBe(1);
    expect(suspendedRes.body.users[0].id).toBe(suspended.id);
  });

  it("approves users with selected roles and requires explicit suspended reactivation", async () => {
    const companyId = await seedCompany();
    const pending = await seedUser(`approve-${randomUUID()}@example.com`);
    const suspended = await seedUser(`reactivate-${randomUUID()}@example.com`);
    await seedMembership(companyId, suspended.id, "member", "suspended");
    const app = appForActor(boardUser(randomUUID(), companyId, true));
    const approved = await request(app)
      .post(`/api/admin/users/${pending.id}/approve`)
      .send({ companyId, role: "member" });
    expect(approved.status).toBe(200);
    expect(approved.body.membershipRole).toBe("member");
    expect(approved.body.status).toBe("active");
    const guarded = await request(app)
      .post(`/api/admin/users/${suspended.id}/approve`)
      .send({ companyId, role: "viewer" });
    expect(guarded.status).toBe(409);
    const reactivated = await request(app)
      .post(`/api/admin/users/${suspended.id}/approve`)
      .send({ companyId, role: "viewer", reactivateSuspended: true });
    expect(reactivated.status).toBe(200);
    expect(reactivated.body.membershipRole).toBe("viewer");
    expect(reactivated.body.status).toBe("active");
  });

  it("requires exact email matches for non-instance-admin user search", async () => {
    const companyId = await seedCompany();
    const manager = await seedUser(`manager-${randomUUID()}@example.com`);
    const marker = randomUUID().replaceAll("-", "").slice(0, 10);
    const exact = await seedUser(`exact-${marker}@example.com`);
    await seedUser(`exact-${marker}@other.example`);
    await seedMembership(companyId, manager.id, "member");
    await seedGrants(companyId, "user", manager.id, ["users:manage_permissions"]);
    const partial = encodeURIComponent(`exact-${marker}`);
    const nonAdmin = appForActor(boardUser(manager.id, companyId));
    const wildcard = await request(nonAdmin).get(`/api/companies/${companyId}/users/search?q=${partial}`);
    expect(wildcard.status).toBe(200);
    expect(wildcard.body).toEqual([]);
    const exactQuery = encodeURIComponent(`EXACT-${marker}@EXAMPLE.COM`);
    const exactRes = await request(nonAdmin).get(`/api/companies/${companyId}/users/search?q=${exactQuery}`);
    expect(exactRes.body).toHaveLength(1);
    expect(exactRes.body[0].id).toBe(exact.id);
    const adminRes = await request(appForActor(boardUser(randomUUID(), companyId, true)))
      .get(`/api/companies/${companyId}/users/search?q=${partial}`);
    expect(adminRes.body).toHaveLength(2);
  });
});
