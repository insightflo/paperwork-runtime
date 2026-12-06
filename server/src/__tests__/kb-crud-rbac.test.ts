import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { knowledgeBasesRoutes } from "../routes/knowledge-bases.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const KB_ID = "22222222-2222-4222-8222-222222222222";
const NODE_ID = "33333333-3333-4333-8333-333333333333";
const AGENT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const mockAccessService = vi.hoisted(() => ({ getMembership: vi.fn(), canUser: vi.fn() }));
const mockKbCrud = vi.hoisted(() => ({
  createKnowledgeBase: vi.fn(),
  patchKnowledgeNode: vi.fn(),
  deleteKnowledgeNode: vi.fn(),
}));

vi.mock("../services/access.js", () => ({ accessService: () => mockAccessService }));
vi.mock("../services/knowledge/kb-crud.js", () => ({
  createKnowledgeBase: mockKbCrud.createKnowledgeBase,
  patchKnowledgeNode: mockKbCrud.patchKnowledgeNode,
  deleteKnowledgeNode: mockKbCrud.deleteKnowledgeNode,
}));

type Actor = Record<string, unknown>;

function boardUser(userId: string, opts: { source?: string; isInstanceAdmin?: boolean } = {}): Actor {
  return {
    type: "board",
    userId,
    companyIds: [COMPANY_ID],
    source: opts.source ?? "session",
    isInstanceAdmin: opts.isInstanceAdmin ?? false,
  };
}

function agentActor(): Actor {
  return { type: "agent", agentId: AGENT_ID, companyId: COMPANY_ID, runId: null };
}

function setMembershipRole(role: "owner" | "admin" | "member" | "viewer" | null) {
  mockAccessService.getMembership.mockResolvedValue(role ? { status: "active", membershipRole: role } : null);
  mockAccessService.canUser.mockResolvedValue(false);
}

function createApp(actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", knowledgeBasesRoutes({} as any));
  app.use(errorHandler);
  return app;
}

async function mutationStatuses(app: express.Express) {
  const created = await request(app).post(`/api/companies/${COMPANY_ID}/knowledge-bases`).send({ name: "Ops Wiki" });
  const patched = await request(app).patch(`/api/companies/${COMPANY_ID}/knowledge-bases/nodes/${NODE_ID}`).send({ title: "Updated" });
  const deleted = await request(app).delete(`/api/companies/${COMPANY_ID}/knowledge-bases/nodes/${NODE_ID}`);
  return [created.status, patched.status, deleted.status];
}

describe("KB CRUD routes RBAC", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockKbCrud.createKnowledgeBase.mockResolvedValue({ id: KB_ID, name: "Ops Wiki", type: "wiki", description: "", grantCount: 0, nodes: [] });
    mockKbCrud.patchKnowledgeNode.mockResolvedValue({ id: NODE_ID, title: "Updated" });
    mockKbCrud.deleteKnowledgeNode.mockResolvedValue({ deletedIds: [NODE_ID], reparentedCount: 0 });
  });

  it("blocks viewer board users on all three mutations", async () => {
    setMembershipRole("viewer");
    expect(await mutationStatuses(createApp(boardUser("viewer-1")))).toEqual([403, 403, 403]);
    expect(mockKbCrud.createKnowledgeBase).not.toHaveBeenCalled();
    expect(mockKbCrud.patchKnowledgeNode).not.toHaveBeenCalled();
    expect(mockKbCrud.deleteKnowledgeNode).not.toHaveBeenCalled();
  });

  it("blocks agent actors on all three mutations before write access", async () => {
    expect(await mutationStatuses(createApp(agentActor()))).toEqual([403, 403, 403]);
    expect(mockAccessService.getMembership).not.toHaveBeenCalled();
    expect(mockKbCrud.createKnowledgeBase).not.toHaveBeenCalled();
  });

  it("allows member and admin board users on all three mutations", async () => {
    for (const role of ["member", "admin"] as const) {
      vi.clearAllMocks();
      setMembershipRole(role);
      expect(await mutationStatuses(createApp(boardUser(`${role}-1`)))).toEqual([201, 200, 200]);
      expect(mockKbCrud.createKnowledgeBase).toHaveBeenCalledTimes(1);
      expect(mockKbCrud.patchKnowledgeNode).toHaveBeenCalledTimes(1);
      expect(mockKbCrud.deleteKnowledgeNode).toHaveBeenCalledTimes(1);
    }
  });

  it("allows local_implicit board actors on all three mutations", async () => {
    setMembershipRole(null);
    expect(await mutationStatuses(createApp(boardUser("local-board", { source: "local_implicit" })))).toEqual([201, 200, 200]);
    expect(mockAccessService.getMembership).not.toHaveBeenCalled();
  });
});
