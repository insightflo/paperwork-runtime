import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authUsers,
  companies,
  companyMemberships,
  createDb,
  getEmbeddedPostgresTestSupport,
  invites,
  joinRequests,
  startEmbeddedPostgresTestDatabase,
} from "@paperwork/db";
import { errorHandler } from "../middleware/error-handler.js";
import { accessRoutes } from "../routes/access.js";
import {
  assertInviteTargetEmailMatch,
  normalizeInviteTargetEmail,
} from "../services/access-membership-guards.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const prefix = () => `T${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`;

describe("P1-11 Phase 4: invite targetEmail unit guards", () => {
  it("normalizes targetEmail and rejects agent-only invites with 400", () => {
    expect(normalizeInviteTargetEmail(null, "human")).toBeNull();
    expect(normalizeInviteTargetEmail("  ", "both")).toBeNull();
    expect(normalizeInviteTargetEmail("  Alice@Example.COM ", "human")).toBe("alice@example.com");
    expect(() => normalizeInviteTargetEmail("bot@example.com", "agent")).toThrowError(/only supported for human/);
  });

  it("enforces case-insensitive targetEmail match and blocks non-human joins", () => {
    expect(() => assertInviteTargetEmailMatch(null, "agent", null)).not.toThrow();
    expect(() => assertInviteTargetEmailMatch("alice@example.com", "human", "ALICE@Example.com")).not.toThrow();
    expect(() => assertInviteTargetEmailMatch("alice@example.com", "human", "bob@example.com")).toThrowError(/different email/);
    expect(() => assertInviteTargetEmailMatch("alice@example.com", "human", null)).toThrowError(/different email/);
    expect(() => assertInviteTargetEmailMatch("alice@example.com", "agent", "alice@example.com")).toThrowError(/only allows human/);
  });
});

describeDb("P1-11 Phase 4: invites.target_email HTTP creation & acceptance enforcement", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p111-p4-invite-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    const client = (db as unknown as { $client?: { end?: (o?: { timeout?: number }) => Promise<void> } }).$client;
    await client?.end?.({ timeout: 2 }).catch(() => {});
    await tempDb?.cleanup();
  });

  function appForActor(actor: Record<string, unknown>, deploymentMode: "authenticated" | "local_trusted" = "authenticated") {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = actor;
      next();
    });
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode,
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

  async function seedCompanyWithAdmin() {
    const companyId = randomUUID();
    const adminId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: `Co ${companyId.slice(0, 6)}`, issuePrefix: prefix() });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: adminId,
      membershipRole: "admin",
      status: "active",
    });
    return { companyId, adminId };
  }

  async function seedAuthUser(email: string, name: string) {
    const id = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values({ id, email, name, emailVerified: true, createdAt: now, updatedAt: now });
    return id;
  }

  it("persists lowercased targetEmail for admin, hides it on GET /invites/:token, and rejects agent-only targetEmail with 400", async () => {
    const { companyId, adminId } = await seedCompanyWithAdmin();

    const created = await request(appForActor(boardUser(adminId, companyId)))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "human", targetEmail: "Alice@Example.COM" });
    expect(created.status).toBe(201);
    expect(created.body.targetEmail).toBe("alice@example.com");

    const listed = await request(appForActor(boardUser(adminId, companyId)))
      .get(`/api/companies/${companyId}/invites`);
    expect(listed.status).toBe(200);
    expect(listed.body[0].targetEmail).toBe("alice@example.com");

    const publicSummary = await request(appForActor({ type: "none", source: "none" }))
      .get(`/api/invites/${created.body.token}`);
    expect(publicSummary.status).toBe(200);
    expect(publicSummary.body.targetEmail).toBeUndefined();
    expect("targetEmail" in publicSummary.body).toBe(false);

    const badAgent = await request(appForActor(boardUser(adminId, companyId)))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "agent", targetEmail: "bot@example.com" });
    expect(badAgent.status).toBe(400);
  });

  it("rejects wrong-email human and agent accepts with 403 without consuming invite, then accepts case-insensitive match", async () => {
    const { companyId, adminId } = await seedCompanyWithAdmin();
    const bobId = await seedAuthUser("bob@example.com", "Bob");
    const aliceId = await seedAuthUser("ALICE@example.com", "Alice");

    const inviteRes = await request(appForActor(boardUser(adminId, companyId)))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "both", targetEmail: "Alice@Example.com" });
    expect(inviteRes.status).toBe(201);
    const { id: inviteId, token } = inviteRes.body as { id: string; token: string };

    const bobAttempt = await request(appForActor(boardUser(bobId, companyId)))
      .post(`/api/invites/${token}/accept`)
      .send({ requestType: "human" });
    expect(bobAttempt.status).toBe(403);

    const agentAttempt = await request(appForActor({ type: "none", source: "none" }))
      .post(`/api/invites/${token}/accept`)
      .send({ requestType: "agent", agentName: "SneakyBot" });
    expect(agentAttempt.status).toBe(403);

    const [unconsumed] = await db.select().from(invites).where(eq(invites.id, inviteId));
    expect(unconsumed?.acceptedAt).toBeNull();

    const aliceAttempt = await request(appForActor(boardUser(aliceId, companyId)))
      .post(`/api/invites/${token}/accept`)
      .send({ requestType: "human" });
    expect(aliceAttempt.status).toBe(202);
    expect(aliceAttempt.body.requestEmailSnapshot).toBe("ALICE@example.com");

    const [consumed] = await db.select().from(invites).where(eq(invites.id, inviteId));
    expect(consumed?.acceptedAt).not.toBeNull();
    const [jr] = await db.select().from(joinRequests).where(eq(joinRequests.inviteId, inviteId));
    expect(jr?.requestingUserId).toBe(aliceId);
  });

  it("preserves open invites (targetEmail=null) and local_trusted local@paperclip.local acceptance", async () => {
    const { companyId } = await seedCompanyWithAdmin();

    const openInvite = await request(appForActor(localImplicitActor(companyId), "local_trusted"))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "both" });
    expect(openInvite.status).toBe(201);
    expect(openInvite.body.targetEmail).toBeNull();

    const accepted = await request(appForActor(localImplicitActor(companyId), "local_trusted"))
      .post(`/api/invites/${openInvite.body.token}/accept`)
      .send({ requestType: "human" });
    expect(accepted.status).toBe(202);
    expect(accepted.body.requestEmailSnapshot).toBe("local@paperclip.local");

    const { companyId: targetedCompanyId } = await seedCompanyWithAdmin();
    const localTargeted = await request(appForActor(localImplicitActor(targetedCompanyId), "local_trusted"))
      .post(`/api/companies/${targetedCompanyId}/invites`)
      .send({ allowedJoinTypes: "human", targetEmail: "local@paperclip.local" });
    expect(localTargeted.status).toBe(201);
    const localAccepted = await request(appForActor(localImplicitActor(targetedCompanyId), "local_trusted"))
      .post(`/api/invites/${localTargeted.body.token}/accept`)
      .send({ requestType: "human" });
    expect(localAccepted.status).toBe(202);
  });
});
