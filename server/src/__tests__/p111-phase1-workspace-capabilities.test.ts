import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  permissionGroupMembers,
  permissionGroups,
  principalPermissionGrants,
  startEmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import {
  AGENT_TURN_KINDS,
  AGENT_TURN_KIND_POLICY,
  WORKSPACE_ACTION_KEYS,
  WORKSPACE_ACTION_POLICY,
  canRolePerformWorkspaceAction,
  resolveAgentTurnKindPolicy,
  resolveAllowedWorkspaceActions,
  resolveWorkspaceActionMap,
  type WorkspaceActionKey,
} from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { companyRoutes } from "../routes/companies.js";

describe("P1-11 Phase 1.1 shared workspace capability & turn-kind policy", () => {
  it("evaluates WORKSPACE_ACTION_POLICY across owner, admin, member, viewer, overrides, and agents", () => {
    expect(WORKSPACE_ACTION_KEYS.length).toBe(28);
    expect(WORKSPACE_ACTION_POLICY["workspace:read"].auditRequired).toBe(false);

    const ownerActions = resolveAllowedWorkspaceActions({ role: "owner" });
    expect(ownerActions).toEqual([...WORKSPACE_ACTION_KEYS]);

    const adminMap = resolveWorkspaceActionMap({ role: "admin" });
    expect(adminMap["workflow:admin_config"]).toBe(true);
    expect(adminMap["billing:manage"]).toBe(true);
    expect(adminMap["org:settings"]).toBe(true);
    expect(adminMap["org:delete"]).toBe(false);

    const memberMap = resolveWorkspaceActionMap({ role: "member" });
    expect(memberMap["workspace:read"]).toBe(true);
    expect(memberMap["mission:write"]).toBe(true);
    expect(memberMap["human_card:resolve"]).toBe(true);
    expect(memberMap["agent:create"]).toBe(false);
    expect(memberMap["approval:decide"]).toBe(false);
    expect(memberMap["org:delete"]).toBe(false);

    const memberWithGrant = resolveWorkspaceActionMap({ role: "member", grants: ["agents:create"] });
    expect(memberWithGrant["agent:create"]).toBe(true);
    expect(memberWithGrant["skill:manage"]).toBe(true);
    expect(memberWithGrant["agent:manage"]).toBe(true);

    expect(resolveAllowedWorkspaceActions({ role: "viewer" })).toEqual(["workspace:read"]);
    expect(canRolePerformWorkspaceAction({ action: "org:delete", role: "viewer", isLocalImplicit: true })).toBe(true);
    expect(canRolePerformWorkspaceAction({ action: "org:delete", role: "viewer", isInstanceAdmin: true })).toBe(true);
    expect(canRolePerformWorkspaceAction({ action: "workspace:read", role: "unknown" })).toBe(false);

    const baseAgent = resolveWorkspaceActionMap({ role: "member", isAgent: true, grants: [] });
    expect(baseAgent["workspace:read"]).toBe(true);
    expect(baseAgent["mission:write"]).toBe(true);
    expect(baseAgent["workflow:edit"]).toBe(true);
    expect(baseAgent["human_card:resolve"]).toBe(false);
    expect(baseAgent["agent:create"]).toBe(false);
    expect(baseAgent["agent:manage"]).toBe(false);
    expect(baseAgent["org:delete"]).toBe(false);

    const grantedAgent = resolveWorkspaceActionMap({ role: "member", isAgent: true, grants: ["agents:create"] });
    expect(grantedAgent["agent:create"]).toBe(true);
    expect(grantedAgent["skill:manage"]).toBe(true);
    expect(grantedAgent["agent:manage"]).toBe(false);
  });

  it("enforces AGENT_TURN_KIND_POLICY invariants across all 5 turn kinds", () => {
    expect(Object.keys(AGENT_TURN_KIND_POLICY)).toEqual([...AGENT_TURN_KINDS]);
    for (const kind of AGENT_TURN_KINDS) {
      const rule = resolveAgentTurnKindPolicy(kind);
      expect(rule.orgMemoryWriteMode).toBe("propose_only");
      expect(rule.canEmitHumanCard).toBe(true);
      expect(rule.allowedToolCategories.length).toBeGreaterThan(0);
      expect(rule.promptLayers.length).toBeGreaterThan(0);
      expect(rule.reservesUserHostSlot).toBe(kind === "user_directed");
      expect(rule.userPreemptible).toBe(kind !== "user_directed");
    }
  });
});

describe("GET /api/companies/:companyId/capabilities (embedded Postgres)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("p111-phase1-caps-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function appWithActor(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as { actor?: unknown }).actor = actor;
      next();
    });
    app.use("/api/companies", companyRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedWorld() {
    const suffix = randomUUID().slice(0, 8);
    const [company] = await db
      .insert(companies)
      .values({ name: `Caps-${suffix}`, issuePrefix: `C${suffix.toUpperCase()}` })
      .returning();
    const [otherCompany] = await db
      .insert(companies)
      .values({ name: `Other-${suffix}`, issuePrefix: `O${suffix.toUpperCase()}` })
      .returning();
    const [agentRow] = await db
      .insert(agents)
      .values({ companyId: company.id, name: `Agent-${suffix}`, status: "running" })
      .returning();

    const users = {
      owner: `owner-${suffix}`,
      admin: `admin-${suffix}`,
      member: `member-${suffix}`,
      viewer: `viewer-${suffix}`,
      suspended: `suspended-${suffix}`,
    };
    await db.insert(companyMemberships).values([
      { companyId: company.id, principalType: "user", principalId: users.owner, status: "active", membershipRole: "owner" },
      { companyId: company.id, principalType: "user", principalId: users.admin, status: "active", membershipRole: "admin" },
      { companyId: company.id, principalType: "user", principalId: users.member, status: "active", membershipRole: "member" },
      { companyId: company.id, principalType: "user", principalId: users.viewer, status: "active", membershipRole: "viewer" },
      { companyId: company.id, principalType: "user", principalId: users.suspended, status: "suspended", membershipRole: "admin" },
    ]);

    const [activeGroup] = await db
      .insert(permissionGroups)
      .values({ companyId: company.id, name: `grp-active-${suffix}`, status: "active" })
      .returning();
    const [suspendedGroup] = await db
      .insert(permissionGroups)
      .values({ companyId: company.id, name: `grp-susp-${suffix}`, status: "suspended" })
      .returning();

    await db.insert(permissionGroupMembers).values([
      { companyId: company.id, groupId: activeGroup.id, userId: users.member, status: "active" },
      { companyId: company.id, groupId: suspendedGroup.id, userId: users.member, status: "active" },
    ]);

    await db.insert(principalPermissionGrants).values([
      { companyId: company.id, principalType: "user", principalId: users.member, permissionKey: "agents:create" },
      { companyId: company.id, principalType: "group", principalId: activeGroup.id, permissionKey: "users:invite" },
      { companyId: company.id, principalType: "group", principalId: suspendedGroup.id, permissionKey: "joins:approve" },
      { companyId: company.id, principalType: "agent", principalId: agentRow.id, permissionKey: "agents:create" },
    ]);

    return { company, otherCompany, agentRow, users };
  }

  it("returns 401 for unauthenticated actors and 403 for cross-company agents", async () => {
    const w = await seedWorld();
    const unauth = await request(appWithActor({ type: "none", source: "none" }))
      .get(`/api/companies/${w.company.id}/capabilities`);
    expect(unauth.status).toBe(401);

    const crossAgent = await request(appWithActor({
      type: "agent", agentId: w.agentRow.id, companyId: w.otherCompany.id, source: "agent_key",
    })).get(`/api/companies/${w.company.id}/capabilities`);
    expect(crossAgent.status).toBe(403);
  });

  it("returns full owner capabilities with zero memberships for local_implicit and isInstanceAdmin", async () => {
    const phantomCompanyId = randomUUID();
    const localRes = await request(appWithActor({
      type: "board", userId: "local-board", isInstanceAdmin: true, source: "local_implicit",
    })).get(`/api/companies/${phantomCompanyId}/capabilities`);
    expect(localRes.status).toBe(200);
    expect(localRes.body.role).toBe("owner");
    expect(localRes.body.isInstanceAdmin).toBe(true);
    expect(localRes.body.isLocalImplicit).toBe(true);
    expect(localRes.body.allowedActions).toEqual([...WORKSPACE_ACTION_KEYS]);
    expect(localRes.body.agentTurnPolicy.user_directed.reservesUserHostSlot).toBe(true);

    const instRes = await request(appWithActor({
      type: "board", userId: "inst-admin", companyIds: [], isInstanceAdmin: true, source: "session",
    })).get(`/api/companies/${phantomCompanyId}/capabilities`);
    expect(instRes.status).toBe(200);
    expect(instRes.body.role).toBe("owner");
    expect(instRes.body.isInstanceAdmin).toBe(true);
    expect(instRes.body.isLocalImplicit).toBe(false);
    expect(instRes.body.allowedActions).toEqual([...WORKSPACE_ACTION_KEYS]);
  });

  it("resolves owner, admin, member (direct + active group grants, suspended group excluded), viewer, suspended, and agent", async () => {
    const w = await seedWorld();
    const board = (userId: string) => appWithActor({
      type: "board", userId, companyIds: [w.company.id], isInstanceAdmin: false, source: "session",
    });

    const ownerRes = await request(board(w.users.owner)).get(`/api/companies/${w.company.id}/capabilities`);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.role).toBe("owner");
    expect(ownerRes.body.actions["org:delete"]).toBe(true);

    const adminRes = await request(board(w.users.admin)).get(`/api/companies/${w.company.id}/capabilities`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.role).toBe("admin");
    expect(adminRes.body.actions["workflow:admin_config"]).toBe(true);
    expect(adminRes.body.actions["org:delete"]).toBe(false);

    const memberRes = await request(board(w.users.member)).get(`/api/companies/${w.company.id}/capabilities`);
    expect(memberRes.status).toBe(200);
    expect(memberRes.body.role).toBe("member");
    expect(memberRes.body.grants).toEqual(["agents:create", "users:invite"]);
    expect(memberRes.body.actions["mission:write"]).toBe(true);
    expect(memberRes.body.actions["agent:create"]).toBe(true);
    expect(memberRes.body.actions["invites:create"]).toBe(true);
    expect(memberRes.body.actions["joins:approve"]).toBe(false);

    const viewerRes = await request(board(w.users.viewer)).get(`/api/companies/${w.company.id}/capabilities`);
    expect(viewerRes.status).toBe(200);
    expect(viewerRes.body.role).toBe("viewer");
    expect(viewerRes.body.allowedActions).toEqual(["workspace:read"]);

    const suspRes = await request(board(w.users.suspended)).get(`/api/companies/${w.company.id}/capabilities`);
    expect(suspRes.status).toBe(403);

    const agentRes = await request(appWithActor({
      type: "agent", agentId: w.agentRow.id, companyId: w.company.id, source: "agent_key",
    })).get(`/api/companies/${w.company.id}/capabilities`);
    expect(agentRes.status).toBe(200);
    expect(agentRes.body.role).toBe("member");
    expect(agentRes.body.grants).toEqual(["agents:create"]);
    const agentActions = agentRes.body.actions as Record<WorkspaceActionKey, boolean>;
    expect(agentActions["mission:write"]).toBe(true);
    expect(agentActions["agent:create"]).toBe(true);
    expect(agentActions["skill:manage"]).toBe(true);
    expect(agentActions["agent:manage"]).toBe(false);
    expect(agentActions["human_card:resolve"]).toBe(false);
  });
});
