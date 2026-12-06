import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  bots,
  channels,
  clientTerminals,
  companies,
  companyMemberships,
  createDb,
  teams,
  type Db,
} from "@paperwork/db";
import { errorHandler } from "../middleware/error-handler.js";
import {
  createEnterpriseBotsRouter,
  requireEnterpriseBotsBoardActor,
  resolveEnterpriseBotActor,
} from "../routes/enterprise-bots.js";
import {
  createBotTerminalChannelService,
  createDrizzleEnterpriseBotStore,
} from "../services/bot-terminal-channel.js";
import { createEnterpriseTeam, deleteEnterpriseTeam } from "../services/enterprise-teams-crud.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping teams CRUD DB tests: ${support.reason ?? "unsupported"}`);

describeDb("enterprise teams CRUD routes (embedded PostgreSQL)", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app: express.Express;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("teams-crud-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use(async (req, _res, next) => {
      try {
        if (req.header("x-test-agent")) {
          req.actor = { type: "agent", agentId: randomUUID(), source: "agent_key" };
        } else if (req.header("x-test-local-implicit")) {
          req.actor = { type: "board", userId: "local-board", isInstanceAdmin: true, source: "local_implicit" };
        } else {
          const userId = req.header("x-test-user-id");
          if (!userId) {
            req.actor = { type: "none", source: "none" };
          } else {
            const memberships = await db
              .select({ companyId: companyMemberships.companyId })
              .from(companyMemberships)
              .where(and(
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, userId),
                eq(companyMemberships.status, "active"),
              ));
            req.actor = { type: "board", userId, companyIds: memberships.map((row) => row.companyId), source: "session" };
          }
        }
        next();
      } catch (error) {
        next(error);
      }
    });
    const service = createBotTerminalChannelService(createDrizzleEnterpriseBotStore(db));
    app.use("/api/enterprise-bots", requireEnterpriseBotsBoardActor, createEnterpriseBotsRouter(service, resolveEnterpriseBotActor(db)));
    app.use(errorHandler);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Teams CRUD Co",
      issuePrefix: randomUUID(),
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedMembership(companyId: string, userId: string, role: string) {
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: role });
  }

  async function insertTeam(companyId: string, name = "Attached team") {
    const [team] = await db.insert(teams).values({ companyId, name, slug: `team-${randomUUID().slice(0, 8)}` }).returning();
    return team;
  }

  const createPath = (companyId: string) => `/api/enterprise-bots/companies/${companyId}/teams`;
  const asUser = <T extends request.Test>(req: T, userId: string) => req.set("x-test-user-id", userId);

  it("creates teams with normalized slugs, rejects invalid input, and writes atomic activity logs", async () => {
    const companyId = await seedCompany();
    const adminId = "admin-create";
    await seedMembership(companyId, adminId, "admin");

    const created = await asUser(request(app).post(createPath(companyId)).send({ name: "Revenue Ops" }), adminId);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ companyId, name: "Revenue Ops", slug: "revenue-ops" });
    expect(created.body).not.toHaveProperty("description");

    const fallback = await asUser(request(app).post(createPath(companyId)).send({ name: "한국어 팀" }), adminId);
    expect(fallback.status).toBe(201);
    expect(fallback.body.slug).toMatch(/^team-[0-9a-f]{8}$/);

    const explicit = await asUser(request(app).post(createPath(companyId)).send({ name: "Explicit", slug: "Ops-Team" }), adminId);
    expect(explicit.status).toBe(201);
    expect(explicit.body.slug).toBe("ops-team");

    const invalidSlug = await asUser(request(app).post(createPath(companyId)).send({ name: "Bad", slug: "bad slug!" }), adminId);
    expect(invalidSlug.status).toBe(400);
    expect(invalidSlug.body.error).toBe("invalid_team_slug");
    const invalidName = await asUser(request(app).post(createPath(companyId)).send({ name: "" }), adminId);
    expect(invalidName.status).toBe(400);

    const duplicate = await asUser(request(app).post(createPath(companyId)).send({ name: "Duplicate", slug: "ops-team" }), adminId);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe("team_slug_exists");

    const logs = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "enterprise_team.created"),
    ));
    expect(logs).toHaveLength(3);
    expect(logs.every((row) => row.actorType === "user" && row.actorId === adminId)).toBe(true);
    const createdLog = logs.find((row) => row.entityId === created.body.id);
    expect(createdLog?.details).toMatchObject({ name: "Revenue Ops", slug: "revenue-ops" });
  });

  it("deletes only unreferenced teams, returns reference counts on conflict, and logs deletion", async () => {
    const companyId = await seedCompany();
    const adminId = "admin-delete";
    await seedMembership(companyId, adminId, "admin");
    const emptyTeam = await insertTeam(companyId, "Empty team");

    const deleted = await asUser(request(app).delete(`${createPath(companyId)}/${emptyTeam.id}`), adminId);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: true, teamId: emptyTeam.id });
    expect(await db.select().from(teams).where(eq(teams.id, emptyTeam.id))).toHaveLength(0);
    const deleteLogs = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "enterprise_team.deleted"),
      eq(activityLog.entityId, emptyTeam.id),
    ));
    expect(deleteLogs).toHaveLength(1);
    expect(deleteLogs[0]).toMatchObject({ actorType: "user", actorId: adminId });

    const missing = await asUser(request(app).delete(`${createPath(companyId)}/${emptyTeam.id}`), adminId);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("team_not_found");

    const cases = [
      ["bot", { bots: 1, terminals: 0, channels: 0 }],
      ["terminal", { bots: 0, terminals: 1, channels: 0 }],
      ["channel", { bots: 0, terminals: 0, channels: 1 }],
    ] as const;
    for (const [kind, expected] of cases) {
      const team = await insertTeam(companyId, `${kind} team`);
      if (kind === "bot") {
        await db.insert(bots).values({ companyId, kind: "team", name: "Team bot", teamId: team.id });
      } else if (kind === "terminal") {
        await db.insert(clientTerminals).values({ companyId, kind: "worker_node", name: "Worker", teamId: team.id, tokenHash: "a".repeat(64) });
      } else {
        await db.insert(channels).values({ companyId, kind: "team", name: "Team channel", teamId: team.id, createdByUserId: adminId });
      }
      const res = await asUser(request(app).delete(`${createPath(companyId)}/${team.id}`), adminId);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("team_in_use");
      expect(res.body.details).toEqual(expected);
      expect(await db.select().from(teams).where(eq(teams.id, team.id))).toHaveLength(1);
    }
  });

  it("rolls back team writes when the transactional activity insert fails", async () => {
    const companyId = await seedCompany();
    const badActor = { userId: null as unknown as string };
    await expect(createEnterpriseTeam(db, companyId, badActor, { name: "Rollback create" })).rejects.toThrow();
    expect(await db.select({ id: teams.id }).from(teams).where(and(
      eq(teams.companyId, companyId),
      eq(teams.name, "Rollback create"),
    ))).toHaveLength(0);

    const team = await insertTeam(companyId, "Rollback delete");
    await expect(deleteEnterpriseTeam(db, companyId, badActor, team.id)).rejects.toThrow();
    expect(await db.select({ id: teams.id }).from(teams).where(eq(teams.id, team.id))).toHaveLength(1);
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityId, team.id),
    ))).toHaveLength(0);
  });

  it("enforces real board RBAC with PostgreSQL memberships", async () => {
    const companyId = await seedCompany();
    await seedMembership(companyId, "viewer-user", "viewer");
    await seedMembership(companyId, "member-user", "member");
    await seedMembership(companyId, "admin-user", "admin");

    const anonymous = await request(app).post(createPath(companyId)).send({ name: "Denied" });
    expect(anonymous.status).toBe(401);
    const agent = await request(app).post(createPath(companyId)).set("x-test-agent", "1").send({ name: "Denied" });
    expect(agent.status).toBe(401);
    for (const userId of ["viewer-user", "member-user"]) {
      const denied = await asUser(request(app).post(createPath(companyId)).send({ name: "Denied" }), userId);
      expect(denied.status).toBe(403);
    }

    const created = await asUser(request(app).post(createPath(companyId)).send({ name: "Allowed" }), "admin-user");
    expect(created.status).toBe(201);
    const deleted = await request(app)
      .delete(`${createPath(companyId)}/${created.body.id}`)
      .set("x-test-local-implicit", "1");
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: true, teamId: created.body.id });
  });
});
