import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, companyMemberships, createDb, projects } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { accessService } from "../services/access.js";
import { agentService } from "../services/agents.js";
import { agentRoutes } from "../routes/agents.js";
import { issueRoutes } from "../routes/issues.js";
import {
  assertCanAssignTaskInScope,
  assertCanManageAgentInScope,
  hasCompanyWideTaskAssignGrant,
} from "../routes/access-scope-route-helpers.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping RBAC Phase 2 route tests: ${support.reason ?? "unsupported environment"}`);
}

function makeReq(actor: Request["actor"]): Request {
  return { actor } as Request;
}

function canCreateAgentsLegacy(agent: { permissions: Record<string, unknown> | null | undefined; role: string }) {
  if (agent.role === "ceo") return true;
  if (!agent.permissions || typeof agent.permissions !== "object") return false;
  return Boolean((agent.permissions as Record<string, unknown>).canCreateAgents);
}

describeDb("RBAC Phase 2 - route enforcement & display parity", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let access: ReturnType<typeof accessService>;
  let agentsSvc: ReturnType<typeof agentService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperwork-rbac-p2-routes-");
    db = createDb(tempDb.connectionString);
    access = accessService(db);
    agentsSvc = agentService(db);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function setupCompany(): Promise<string> {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Route Co ${companyId.slice(0, 8)}`,
      issuePrefix: `RT${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      timezone: "UTC",
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function addMember(companyId: string, userId: string, role = "member") {
    const [row] = await db
      .insert(companyMemberships)
      .values({ companyId, principalType: "user", principalId: userId, membershipRole: role, status: "active" })
      .returning();
    return row;
  }

  async function addAgent(companyId: string, name: string, reportsTo: string | null = null): Promise<string> {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name, role: "engineer", reportsTo });
    return id;
  }

  async function addProject(companyId: string, name: string): Promise<string> {
    const id = randomUUID();
    await db.insert(projects).values({ id, companyId, name });
    return id;
  }

  function createMountedApp(actor: Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    return app;
  }

  it("1. enforces tasks:assign_scope on agent_subtree and denies sibling, unscoped, and cross-company", async () => {
    const [companyId, otherCompanyId] = [await setupCompany(), await setupCompany()];
    const root = await addAgent(companyId, "Root");
    const child = await addAgent(companyId, "Child", root);
    const grandchild = await addAgent(companyId, "Grandchild", child);
    const sibling = await addAgent(companyId, "Sibling");
    const otherAgent = await addAgent(otherCompanyId, "Foreign");

    const userId = `user-${randomUUID()}`;
    const member = await addMember(companyId, userId, "member");
    await access.setMemberPermissions(companyId, member.id, [
      { permissionKey: "tasks:assign_scope", scope: { kind: "agent_subtree", rootAgentId: root } },
    ], null);

    const actor: Request["actor"] = {
      type: "board", source: "session", userId, isInstanceAdmin: false, companyIds: [companyId],
    };
    const deps = { access, agentsSvc, canCreateAgentsLegacy };

    await expect(assertCanAssignTaskInScope(makeReq(actor), companyId, deps, { agentId: root })).resolves.toBeUndefined();
    await expect(assertCanAssignTaskInScope(makeReq(actor), companyId, deps, { agentId: grandchild })).resolves.toBeUndefined();
    await expect(assertCanAssignTaskInScope(makeReq(actor), companyId, deps, { agentId: sibling })).rejects.toMatchObject({ status: 403 });
    await expect(assertCanAssignTaskInScope(makeReq(actor), companyId, deps, {})).rejects.toMatchObject({ status: 403 });
    await expect(assertCanAssignTaskInScope(makeReq(actor), companyId, deps, { agentId: otherAgent })).rejects.toMatchObject({ status: 403 });

    const app = createMountedApp(actor);
    expect((await request(app).post(`/api/companies/${companyId}/issues`).send({ title: "In subtree", assigneeAgentId: grandchild })).status).toBe(201);
    expect((await request(app).post(`/api/companies/${companyId}/issues`).send({ title: "Out subtree", assigneeAgentId: sibling })).status).toBe(403);
  });

  it("2. enforces project-scoped tasks:assign and blocks other project or company-wide assignment", async () => {
    const companyId = await setupCompany();
    const [p1, p2] = [await addProject(companyId, "P1"), await addProject(companyId, "P2")];
    const worker = await addAgent(companyId, "Worker");
    const userId = `user-${randomUUID()}`;
    const member = await addMember(companyId, userId, "member");
    await access.setMemberPermissions(companyId, member.id, [
      { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p1 } },
    ], null);

    const actor: Request["actor"] = {
      type: "board", source: "session", userId, isInstanceAdmin: false, companyIds: [companyId],
    };
    const deps = { access, agentsSvc, canCreateAgentsLegacy };

    await expect(assertCanAssignTaskInScope(makeReq(actor), companyId, deps, { projectId: p1 })).resolves.toBeUndefined();
    await expect(assertCanAssignTaskInScope(makeReq(actor), companyId, deps, { projectId: p2 })).rejects.toMatchObject({ status: 403 });
    await expect(assertCanAssignTaskInScope(makeReq(actor), companyId, deps, {})).rejects.toMatchObject({ status: 403 });

    const app = createMountedApp(actor);
    expect((await request(app).post(`/api/companies/${companyId}/issues`).send({ title: "P1 task", projectId: p1, assigneeAgentId: worker })).status).toBe(201);
    expect((await request(app).post(`/api/companies/${companyId}/issues`).send({ title: "P2 task", projectId: p2, assigneeAgentId: worker })).status).toBe(403);
  });

  it("3. enforces subtree-scoped agents:create on child while blocking sibling and unscoped create", async () => {
    const companyId = await setupCompany();
    const root = await addAgent(companyId, "Lead");
    const child = await addAgent(companyId, "Sub", root);
    const sibling = await addAgent(companyId, "Peer");
    const userId = `user-${randomUUID()}`;
    const member = await addMember(companyId, userId, "member");
    await access.setMemberPermissions(companyId, member.id, [
      { permissionKey: "agents:create", scope: { kind: "agent_subtree", rootAgentId: root } },
    ], null);

    const actor: Request["actor"] = {
      type: "board", source: "session", userId, isInstanceAdmin: false, companyIds: [companyId],
    };
    const deps = { access, agentsSvc };

    await expect(assertCanManageAgentInScope(makeReq(actor), companyId, deps, child)).resolves.toBeUndefined();
    await expect(assertCanManageAgentInScope(makeReq(actor), companyId, deps, sibling)).rejects.toMatchObject({ status: 403 });
    await expect(assertCanManageAgentInScope(makeReq(actor), companyId, deps, null)).rejects.toMatchObject({ status: 403 });

    const app = createMountedApp(actor);
    expect((await request(app).post(`/api/agents/${child}/pause`)).status).toBe(200);
    expect((await request(app).post(`/api/agents/${sibling}/pause`)).status).toBe(403);
  });

  it("4. keeps hasCompanyWideTaskAssignGrant and GET /agents/:id access display accurate without drift", async () => {
    const companyId = await setupCompany();
    const p1 = await addProject(companyId, "Scoped Project");
    const agentScoped = await addAgent(companyId, "Scoped Agent");
    const agentCompany = await addAgent(companyId, "Company Agent");

    expect(hasCompanyWideTaskAssignGrant([
      { permissionKey: "tasks:assign", scopeKey: `project:${p1}`, scope: { kind: "project", projectId: p1 } },
    ])).toBe(false);
    expect(hasCompanyWideTaskAssignGrant([
      { permissionKey: "tasks:assign", scopeKey: `agent_subtree:${agentScoped}`, scope: { kind: "agent_subtree", rootAgentId: agentScoped } },
    ])).toBe(false);
    expect(hasCompanyWideTaskAssignGrant([
      { permissionKey: "tasks:assign", scopeKey: "company", scope: null },
    ])).toBe(true);

    await access.ensureMembership(companyId, "agent", agentScoped, "member", "active");
    await access.setPrincipalGrants(companyId, "agent", agentScoped, [
      { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p1 } },
    ], null);
    await access.ensureMembership(companyId, "agent", agentCompany, "member", "active");
    await access.setPrincipalGrants(companyId, "agent", agentCompany, [
      { permissionKey: "tasks:assign", scope: null },
    ], null);

    const app = createMountedApp({ type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true, companyIds: [companyId] });
    const scopedRes = await request(app).get(`/api/agents/${agentScoped}`);
    expect(scopedRes.status).toBe(200);
    expect(scopedRes.body.access.canAssignTasks).toBe(false);
    expect(scopedRes.body.access.taskAssignSource).toBe("none");

    const companyRes = await request(app).get(`/api/agents/${agentCompany}`);
    expect(companyRes.status).toBe(200);
    expect(companyRes.body.access.canAssignTasks).toBe(true);
    expect(companyRes.body.access.taskAssignSource).toBe("explicit_grant");
  });

  it("5. preserves bypass for board owner, isInstanceAdmin, and local_implicit actors", async () => {
    const companyId = await setupCompany();
    const agentId = await addAgent(companyId, "Target");
    const ownerId = `owner-${randomUUID()}`;
    await addMember(companyId, ownerId, "owner");

    const depsAssign = { access, agentsSvc, canCreateAgentsLegacy };
    const depsManage = { access, agentsSvc };
    const actors: Request["actor"][] = [
      { type: "board", source: "session", userId: ownerId, isInstanceAdmin: false, companyIds: [companyId] },
      { type: "board", source: "session", userId: `sys-${randomUUID()}`, isInstanceAdmin: true, companyIds: [] },
      { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true, companyIds: [companyId] },
    ];

    for (const actor of actors) {
      await expect(assertCanAssignTaskInScope(makeReq(actor), companyId, depsAssign, {})).resolves.toBeUndefined();
      await expect(assertCanManageAgentInScope(makeReq(actor), companyId, depsManage, agentId)).resolves.toBeUndefined();
      await expect(assertCanManageAgentInScope(makeReq(actor), companyId, depsManage, null)).resolves.toBeUndefined();
    }
  });
});
