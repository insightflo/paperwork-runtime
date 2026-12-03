import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  companyMemberships,
  createDb,
  invites,
  joinRequests,
  startEmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { PERMISSION_KEYS } from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { accessRoutes } from "../routes/access.js";
import { accessService } from "../services/access.js";

const prefix = () => `P${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe("P1-11 Phase 0.2 RBAC, transactional last-owner lock & invite role guards", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let access: ReturnType<typeof accessService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p111-p02-");
    db = createDb(tempDb.connectionString);
    access = accessService(db);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function appForActor(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = actor;
      next();
    });
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use(errorHandler);
    return app;
  }

  const boardUser = (userId: string, companyId: string) => ({
    type: "board",
    userId,
    companyIds: [companyId],
    source: "session",
    isInstanceAdmin: false,
  });

  const localImplicitActor = (companyId: string) => ({
    type: "board",
    userId: "local-board",
    companyIds: [companyId],
    source: "local_implicit",
    isInstanceAdmin: false,
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: `Co ${companyId.slice(0, 6)}`, issuePrefix: prefix() });
    return companyId;
  }

  async function addMember(
    companyId: string,
    userId: string,
    membershipRole: "owner" | "admin" | "member" | "viewer",
    status: "active" | "suspended" | "pending" = "active",
  ) {
    const [row] = await db
      .insert(companyMemberships)
      .values({ companyId, principalType: "user", principalId: userId, membershipRole, status })
      .returning();
    return row;
  }

  it("canUser grants all PERMISSION_KEYS to active owner/admin with 0 grants, denies suspended/pending/member/viewer", async () => {
    const companyId = await seedCompany();
    const ownerId = randomUUID();
    const adminId = randomUUID();
    const suspendedOwnerId = randomUUID();
    const pendingAdminId = randomUUID();
    const memberId = randomUUID();
    const viewerId = randomUUID();

    await addMember(companyId, ownerId, "owner", "active");
    await addMember(companyId, adminId, "admin", "active");
    await addMember(companyId, suspendedOwnerId, "owner", "suspended");
    await addMember(companyId, pendingAdminId, "admin", "pending");
    await addMember(companyId, memberId, "member", "active");
    await addMember(companyId, viewerId, "viewer", "active");

    for (const key of PERMISSION_KEYS) {
      expect(await access.canUser(companyId, ownerId, key)).toBe(true);
      expect(await access.canUser(companyId, adminId, key)).toBe(true);
      expect(await access.canUser(companyId, suspendedOwnerId, key)).toBe(false);
      expect(await access.canUser(companyId, pendingAdminId, key)).toBe(false);
      expect(await access.canUser(companyId, memberId, key)).toBe(false);
      expect(await access.canUser(companyId, viewerId, key)).toBe(false);
    }
  });

  it("serializes concurrent owner demotions and removals so at least one active owner survives", async () => {
    const companyId = await seedCompany();
    const owner1 = await addMember(companyId, randomUUID(), "owner");
    const owner2 = await addMember(companyId, randomUUID(), "owner");

    const demoteResults = await Promise.allSettled([
      access.updateCompanyMember(companyId, owner1.id, { membershipRole: "admin" }),
      access.updateCompanyMember(companyId, owner2.id, { membershipRole: "admin" }),
    ]);
    expect(demoteResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const demoteRejected = demoteResults.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(demoteRejected).toHaveLength(1);
    expect(demoteRejected[0].reason).toMatchObject({ status: 409 });

    const survivor = await addMember(companyId, randomUUID(), "owner");
    const activeOwnersAfterDemote = (await access.listMembers(companyId)).filter(
      (m) => m.status === "active" && m.membershipRole === "owner",
    );
    expect(activeOwnersAfterDemote).toHaveLength(2);

    const removeResults = await Promise.allSettled(
      activeOwnersAfterDemote.map((m) => access.removeCompanyMember(companyId, m.id)),
    );
    expect(removeResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const removeRejected = removeResults.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(removeRejected).toHaveLength(1);
    expect(removeRejected[0].reason).toMatchObject({ status: 409 });

    const remainingOwners = (await access.listMembers(companyId)).filter(
      (m) => m.status === "active" && m.membershipRole === "owner",
    );
    expect(remainingOwners).toHaveLength(1);
    expect(survivor.id).toBeDefined();
  });

  it("enforces human invite 72h default TTL, expiresInHours override, and humanRole rank/owner guards", async () => {
    const companyId = await seedCompany();
    const ownerId = randomUUID();
    const adminId = randomUUID();
    await addMember(companyId, ownerId, "owner");
    await addMember(companyId, adminId, "admin");

    const beforeMs = Date.now();
    const defaultHuman = await request(appForActor(boardUser(adminId, companyId)))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "human" });
    expect(defaultHuman.status).toBe(201);
    const ttlDefaultMs = Date.parse(defaultHuman.body.expiresAt) - beforeMs;
    expect(ttlDefaultMs).toBeGreaterThan(71 * 3_600_000);
    expect(ttlDefaultMs).toBeLessThanOrEqual(72 * 3_600_000 + 10_000);

    const customStartMs = Date.now();
    const customHuman = await request(appForActor(boardUser(adminId, companyId)))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "human", expiresInHours: 24, humanRole: "viewer" });
    expect(customHuman.status).toBe(201);
    const ttlCustomMs = Date.parse(customHuman.body.expiresAt) - customStartMs;
    expect(ttlCustomMs).toBeGreaterThan(23 * 3_600_000);
    expect(ttlCustomMs).toBeLessThanOrEqual(24 * 3_600_000 + 10_000);
    expect(customHuman.body.defaultsPayload).toMatchObject({ human: { membershipRole: "viewer" } });

    const adminCreatesAdminInvite = await request(appForActor(boardUser(adminId, companyId)))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "human", humanRole: "admin" });
    expect(adminCreatesAdminInvite.status).toBe(403);

    const ownerCreatesAdminInvite = await request(appForActor(boardUser(ownerId, companyId)))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "human", humanRole: "admin" });
    expect(ownerCreatesAdminInvite.status).toBe(201);
    expect(ownerCreatesAdminInvite.body.defaultsPayload).toMatchObject({ human: { membershipRole: "admin" } });

    const ownerRoleInDefaults = await request(appForActor(boardUser(ownerId, companyId)))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "human", defaultsPayload: { human: { membershipRole: "owner" } } });
    expect(ownerRoleInDefaults.status).toBe(400);
  });

  it("applies validated invite role on join-request approval and enforces approver rank", async () => {
    const companyId = await seedCompany();
    const ownerId = randomUUID();
    const adminId = randomUUID();
    await addMember(companyId, ownerId, "owner");
    await addMember(companyId, adminId, "admin");

    const seedInviteAndJoin = async (role: string, targetUserId: string) => {
      const [inv] = await db
        .insert(invites)
        .values({
          companyId,
          tokenHash: sha256(randomUUID()),
          allowedJoinTypes: "human",
          defaultsPayload: { human: { membershipRole: role } },
          expiresAt: new Date(Date.now() + 3_600_000),
        })
        .returning();
      const [jr] = await db
        .insert(joinRequests)
        .values({
          inviteId: inv.id,
          companyId,
          requestType: "human",
          status: "pending_approval",
          requestIp: "127.0.0.1",
          requestingUserId: targetUserId,
          requestEmailSnapshot: `${targetUserId}@example.com`,
        })
        .returning();
      return jr;
    };

    const viewerJoinUser = randomUUID();
    const viewerJr = await seedInviteAndJoin("viewer", viewerJoinUser);
    const approveViewer = await request(appForActor(boardUser(adminId, companyId)))
      .post(`/api/companies/${companyId}/join-requests/${viewerJr.id}/approve`)
      .send({ reviewAcknowledged: true });
    expect(approveViewer.status).toBe(200);
    expect((await access.getMembership(companyId, "user", viewerJoinUser))?.membershipRole).toBe("viewer");

    const adminJoinUser1 = randomUUID();
    const adminJr1 = await seedInviteAndJoin("admin", adminJoinUser1);
    const adminApprovesAdmin = await request(appForActor(boardUser(adminId, companyId)))
      .post(`/api/companies/${companyId}/join-requests/${adminJr1.id}/approve`)
      .send({ reviewAcknowledged: true });
    expect(adminApprovesAdmin.status).toBe(403);

    const ownerApprovesAdmin = await request(appForActor(boardUser(ownerId, companyId)))
      .post(`/api/companies/${companyId}/join-requests/${adminJr1.id}/approve`)
      .send({ reviewAcknowledged: true });
    expect(ownerApprovesAdmin.status).toBe(200);
    expect((await access.getMembership(companyId, "user", adminJoinUser1))?.membershipRole).toBe("admin");

    const adminJoinUser2 = randomUUID();
    const adminJr2 = await seedInviteAndJoin("admin", adminJoinUser2);
    const localApprovesAdmin = await request(appForActor(localImplicitActor(companyId)))
      .post(`/api/companies/${companyId}/join-requests/${adminJr2.id}/approve`)
      .send({ reviewAcknowledged: true });
    expect(localApprovesAdmin.status).toBe(200);
    expect((await access.getMembership(companyId, "user", adminJoinUser2))?.membershipRole).toBe("admin");
  });

  it("blocks admin from editing an owner's permission grants while allowing owner and local_implicit", async () => {
    const companyId = await seedCompany();
    const ownerMember = await addMember(companyId, randomUUID(), "owner");
    const adminMember = await addMember(companyId, randomUUID(), "admin");

    const adminPatch = await request(appForActor(boardUser(adminMember.principalId, companyId)))
      .patch(`/api/companies/${companyId}/members/${ownerMember.id}/permissions`)
      .send({ grants: [] });
    expect(adminPatch.status).toBe(403);

    const ownerPatch = await request(appForActor(boardUser(ownerMember.principalId, companyId)))
      .patch(`/api/companies/${companyId}/members/${ownerMember.id}/permissions`)
      .send({ grants: [{ permissionKey: "tasks:assign" }] });
    expect(ownerPatch.status).toBe(200);

    const localPatch = await request(appForActor(localImplicitActor(companyId)))
      .patch(`/api/companies/${companyId}/members/${ownerMember.id}/permissions`)
      .send({ grants: [] });
    expect(localPatch.status).toBe(200);
    const grants = await access.listPrincipalGrants(companyId, "user", ownerMember.principalId);
    expect(grants).toEqual([]);
  });
});
