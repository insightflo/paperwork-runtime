import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, approvals, companies, companyMemberships, createDb, type Db,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { errorHandler } from "../middleware/index.js";
import { companyInstructionRoutes } from "../routes/company-instructions.js";
import { approvalService } from "../services/approvals.js";
import { computeInstructionSha256 } from "../services/company-instructions.js";

let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;
let tempHome: string;
let prevHome: string | undefined;

beforeAll(async () => {
  prevHome = process.env.PAPERCLIP_HOME;
  tempHome = mkdtempSync(path.join(os.tmpdir(), "p111-p21-org-mem-"));
  process.env.PAPERCLIP_HOME = tempHome;
  tempDb = await startEmbeddedPostgresTestDatabase("p111-p21-org-mem-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterAll(async () => {
  if (prevHome === undefined) delete process.env.PAPERCLIP_HOME;
  else process.env.PAPERCLIP_HOME = prevHome;
  await db?.$client.end();
  await tempDb?.cleanup();
  if (tempHome) rmSync(tempHome, { recursive: true, force: true });
});

type Actor = Record<string, unknown>;
function appWithActor(actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { actor?: unknown }).actor = actor;
    next();
  });
  app.use("/api", companyInstructionRoutes(db));
  app.use(errorHandler);
  return app;
}

const sessionActor = (userId: string, companyIds: string[]): Actor => ({
  type: "board", userId, companyIds, source: "session", isInstanceAdmin: false,
});
const localActor = (): Actor => ({
  type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true,
});

async function seedCompanyWorld() {
  const suffix = randomUUID().slice(0, 8);
  const [companyA] = await db.insert(companies).values({ name: `OrgA-${suffix}`, issuePrefix: randomUUID() }).returning();
  const [companyB] = await db.insert(companies).values({ name: `OrgB-${suffix}`, issuePrefix: randomUUID() }).returning();
  const [agentA] = await db.insert(agents).values({ companyId: companyA.id, name: "MemAgent", status: "running" }).returning();
  const [agentB] = await db.insert(agents).values({ companyId: companyB.id, name: "OtherAgent", status: "running" }).returning();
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
  return { companyA, companyB, agentA, agentB, users };
}

function diskMemoryPath(companyId: string, rel = "MEMORY.md") {
  return path.join(resolvePaperclipInstanceRoot(), "companies", companyId, "instructions", rel);
}

describe("P1-11 Phase 2.1 durable org memory proposals", () => {
  it("allows member and same-company agent to propose with durable approvals + activity_log", async () => {
    const w = await seedCompanyWorld();
    const memberApp = appWithActor(sessionActor(w.users.member, [w.companyA.id]));
    const agentApp = appWithActor({ type: "agent", agentId: w.agentA.id, companyId: w.companyA.id, runId: null });

    const r1 = await request(memberApp)
      .post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# Org Memory\n- Rule 1", rationale: "Add rule 1" });
    expect(r1.status).toBe(201);
    expect(r1.body.type).toBe("org_memory_proposal");
    expect(r1.body.status).toBe("pending");
    expect(r1.body.requestedByUserId).toBe(w.users.member);
    expect(r1.body.payload.baseSha256).toBe(computeInstructionSha256(""));
    expect(r1.body.payload.diffLines).toContain("+ # Org Memory");

    const r2 = await request(agentApp)
      .post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# Agent Note", rationale: "Agent insight" });
    expect(r2.status).toBe(201);
    expect(r2.body.requestedByAgentId).toBe(w.agentA.id);
    expect(r2.body.requestedByUserId).toBeNull();

    const logs = await db.select().from(activityLog).where(eq(activityLog.entityId, r1.body.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      companyId: w.companyA.id, actorType: "user", actorId: w.users.member,
      action: "org_memory.proposed", entityType: "approval", entityId: r1.body.id,
    });
  });

  it("enforces viewer read-only, member/agent approve/reject 403, and cross-company 403", async () => {
    const w = await seedCompanyWorld();
    const memberApp = appWithActor(sessionActor(w.users.member, [w.companyA.id]));
    const viewerApp = appWithActor(sessionActor(w.users.viewer, [w.companyA.id]));
    const agentApp = appWithActor({ type: "agent", agentId: w.agentA.id, companyId: w.companyA.id });
    const outsiderApp = appWithActor(sessionActor(w.users.outsider, [w.companyB.id]));
    const otherAgentApp = appWithActor({ type: "agent", agentId: w.agentB.id, companyId: w.companyB.id });

    const created = (await request(memberApp)
      .post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# v1", rationale: "init" })).body;

    expect((await request(viewerApp).get(`/api/companies/${w.companyA.id}/org-memory/proposals`)).status).toBe(200);
    expect((await request(viewerApp).get(`/api/companies/${w.companyA.id}/org-memory/proposals/${created.id}`)).status).toBe(200);
    expect((await request(viewerApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "x", rationale: "r" })).status).toBe(403);
    expect((await request(viewerApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${created.id}/approve`).send({})).status).toBe(403);
    expect((await request(viewerApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${created.id}/reject`).send({})).status).toBe(403);

    expect((await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${created.id}/approve`).send({})).status).toBe(403);
    expect((await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${created.id}/reject`).send({})).status).toBe(403);
    expect((await request(agentApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${created.id}/approve`).send({})).status).toBe(403);
    expect((await request(agentApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${created.id}/reject`).send({})).status).toBe(403);

    expect((await request(outsiderApp).get(`/api/companies/${w.companyA.id}/org-memory/proposals`)).status).toBe(403);
    expect((await request(outsiderApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "x", rationale: "r" })).status).toBe(403);
    expect((await request(otherAgentApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "x", rationale: "r" })).status).toBe(403);
  });

  it("allows admin, owner, and local_implicit to approve and atomically write disk + ignore body userId", async () => {
    const w = await seedCompanyWorld();
    const memberApp = appWithActor(sessionActor(w.users.member, [w.companyA.id]));
    const adminApp = appWithActor(sessionActor(w.users.admin, [w.companyA.id]));
    const ownerApp = appWithActor(sessionActor(w.users.owner, [w.companyA.id]));
    const localApp = appWithActor(localActor());

    const p1 = (await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# First\nline", rationale: "step 1" })).body;
    const a1 = await request(adminApp)
      .post(`/api/companies/${w.companyA.id}/org-memory/proposals/${p1.id}/approve`)
      .send({ decisionNote: "LGTM", userId: "spoofed-user", decidedByUserId: "spoofed-user" });
    expect(a1.status).toBe(200);
    expect(a1.body.approval.status).toBe("approved");
    expect(a1.body.approval.decidedByUserId).toBe(w.users.admin);
    expect(readFileSync(diskMemoryPath(w.companyA.id), "utf8")).toBe("# First\nline");

    const p2 = (await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# Second\nline", rationale: "step 2" })).body;
    const a2 = await request(ownerApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${p2.id}/approve`).send({});
    expect(a2.status).toBe(200);
    expect(a2.body.approval.decidedByUserId).toBe(w.users.owner);
    expect(readFileSync(diskMemoryPath(w.companyA.id), "utf8")).toBe("# Second\nline");

    const p3 = (await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# Third\nline", rationale: "step 3" })).body;
    const a3 = await request(localApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${p3.id}/approve`).send({});
    expect(a3.status).toBe(200);
    expect(a3.body.approval.decidedByUserId).toBe("local-board");
    expect(readFileSync(diskMemoryPath(w.companyA.id), "utf8")).toBe("# Third\nline");

    const logs = await db.select().from(activityLog).where(eq(activityLog.entityId, p1.id));
    expect(logs.some((l) => l.action === "org_memory.approved" && l.actorId === w.users.admin)).toBe(true);
  });

  it("enforces baseSha256 CAS conflict (409) on stale approve and stale propose", async () => {
    const w = await seedCompanyWorld();
    const memberApp = appWithActor(sessionActor(w.users.member, [w.companyA.id]));
    const adminApp = appWithActor(sessionActor(w.users.admin, [w.companyA.id]));

    const pA = (await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# Winner A", rationale: "A" })).body;
    const pB = (await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# Stale B", rationale: "B" })).body;

    expect((await request(adminApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${pA.id}/approve`).send({})).status).toBe(200);
    const failB = await request(adminApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${pB.id}/approve`).send({});
    expect(failB.status).toBe(409);
    expect(failB.body.error).toBe("org_memory_base_conflict");
    expect(readFileSync(diskMemoryPath(w.companyA.id), "utf8")).toBe("# Winner A");

    const [rowB] = await db.select().from(approvals).where(eq(approvals.id, pB.id));
    expect(rowB.status).toBe("pending");

    const stalePropose = await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# New", rationale: "stale", baseSha256: "0".repeat(64) });
    expect(stalePropose.status).toBe(409);
    expect(stalePropose.body.error).toBe("org_memory_base_conflict");
  });

  it("blocks generic approvalService create/approve/reject/requestRevision on org_memory_proposal with 422", async () => {
    const w = await seedCompanyWorld();
    const memberApp = appWithActor(sessionActor(w.users.member, [w.companyA.id]));
    const p = (await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# Safe", rationale: "guard" })).body;

    const svc = approvalService(db);
    await expect(svc.create(w.companyA.id, { type: "org_memory_proposal", payload: {} })).rejects.toMatchObject({ status: 422 });
    await expect(svc.approve(p.id, w.users.admin)).rejects.toMatchObject({ status: 422 });
    await expect(svc.reject(p.id, w.users.admin)).rejects.toMatchObject({ status: 422 });
    await expect(svc.requestRevision(p.id, w.users.admin)).rejects.toMatchObject({ status: 422 });
  });

  it("rejects proposal without writing disk, logs org_memory.rejected, and blocks re-approve with 409", async () => {
    const w = await seedCompanyWorld();
    const memberApp = appWithActor(sessionActor(w.users.member, [w.companyA.id]));
    const adminApp = appWithActor(sessionActor(w.users.admin, [w.companyA.id]));

    const p = (await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "MEMORY.md", proposedContent: "# Unwanted", rationale: "reject me" })).body;
    const rej = await request(adminApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${p.id}/reject`)
      .send({ decisionNote: "No thanks" });
    expect(rej.status).toBe(200);
    expect(rej.body.status).toBe("rejected");
    expect(rej.body.decidedByUserId).toBe(w.users.admin);
    expect(() => readFileSync(diskMemoryPath(w.companyA.id), "utf8")).toThrow();

    const logs = await db.select().from(activityLog).where(eq(activityLog.entityId, p.id));
    expect(logs.some((l) => l.action === "org_memory.rejected" && l.actorId === w.users.admin)).toBe(true);

    const reApprove = await request(adminApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals/${p.id}/approve`).send({});
    expect(reApprove.status).toBe(409);
  });

  it("rejects path traversal targetPath with 422", async () => {
    const w = await seedCompanyWorld();
    const memberApp = appWithActor(sessionActor(w.users.member, [w.companyA.id]));
    const res = await request(memberApp).post(`/api/companies/${w.companyA.id}/org-memory/proposals`)
      .send({ targetPath: "../escape.md", proposedContent: "bad", rationale: "escape" });
    expect(res.status).toBe(422);
  });
});
