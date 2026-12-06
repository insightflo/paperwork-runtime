import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentKbGrants,
  agents,
  companies,
  createDb,
  knowledgeBases,
  knowledgeNodes,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { knowledgeBasesRoutes } from "../routes/knowledge-bases.js";
import { runCompanyKbLint } from "../services/knowledge/kb-auto-compile.js";

const support = await getEmbeddedPostgresTestSupport();
const describePg = support.supported ? describe : describe.skip;

if (!support.supported) {
  console.warn(`Skipping KB CRUD integration tests: ${support.reason ?? "unsupported environment"}`);
}

describePg("KB CRUD routes (embedded PostgreSQL)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-kb-crud-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  function app() {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => {
      (req as any).actor = { type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true };
      next();
    });
    instance.use("/api", knowledgeBasesRoutes(db));
    instance.use(errorHandler);
    return instance;
  }

  async function seedCompany(agentStatuses: string[] = []) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `KB Co ${companyId.slice(0, 8)}`,
      issuePrefix: `K${companyId.replaceAll("-", "").slice(0, 7).toUpperCase()}`,
    });
    for (const [index, status] of agentStatuses.entries()) {
      await db.insert(agents).values({
        id: randomUUID(), companyId, name: `Agent ${index}`, role: "engineer", status,
        adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
    }
    return companyId;
  }

  async function insertKb(companyId: string, name = "Operations Wiki") {
    const [kb] = await db.insert(knowledgeBases).values({ companyId, name, type: "ontology" }).returning();
    return kb;
  }

  async function insertNode(
    companyId: string,
    kbId: string,
    input: {
      slug: string; parentId?: string | null; certified?: boolean; status?: string; linkedNodeIds?: string[];
    },
  ) {
    const [node] = await db.insert(knowledgeNodes).values({
      companyId,
      kbId,
      slug: input.slug,
      title: input.slug.replaceAll("-", " "),
      parentId: input.parentId ?? null,
      certified: input.certified ?? false,
      status: input.status ?? "active",
      linkedNodeIds: input.linkedNodeIds ?? [],
    }).returning();
    return node;
  }

  async function seedTree(companyId: string, kbId: string, opts: { certifiedMid?: boolean; certifiedLeaf?: boolean } = {}) {
    const root = await insertNode(companyId, kbId, { slug: "root" });
    const mid = await insertNode(companyId, kbId, { slug: "mid", parentId: root.id, certified: opts.certifiedMid });
    const leaf = await insertNode(companyId, kbId, { slug: "leaf", parentId: mid.id, certified: opts.certifiedLeaf });
    return { root, mid, leaf };
  }

  async function brokenLinkCount(companyId: string) {
    const lint = await runCompanyKbLint(db, { companyId, actorId: "kb-crud-test" });
    return lint.findings.filter((finding) => finding.code === "broken_link_missing").length;
  }

  it("creates a KB, grants all non-terminated agents, logs activity, and rejects duplicate names", async () => {
    const companyId = await seedCompany(["active", "idle", "terminated"]);
    const created = await request(app())
      .post(`/api/companies/${companyId}/knowledge-bases`)
      .send({ name: "  Ops Wiki  ", description: "operational knowledge" });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "Ops Wiki", type: "ontology", description: "operational knowledge", grantCount: 2, nodes: [],
    });
    const grants = await db.select().from(agentKbGrants).where(eq(agentKbGrants.kbId, created.body.id));
    expect(grants).toHaveLength(2);
    const logs = await db.select().from(activityLog).where(eq(activityLog.entityId, created.body.id));
    expect(logs.some((row) => row.action === "knowledge_base.created" && row.actorType === "user")).toBe(true);

    const duplicate = await request(app())
      .post(`/api/companies/${companyId}/knowledge-bases`)
      .send({ name: "Ops Wiki" });
    expect(duplicate.status).toBe(409);
  });

  it("patches nodes and rejects self/descendant cycles, invalid links, duplicate slugs, and inactive nodes", async () => {
    const companyId = await seedCompany();
    const kb = await insertKb(companyId);
    const root = await insertNode(companyId, kb.id, { slug: "root" });
    const child = await insertNode(companyId, kb.id, { slug: "child", parentId: root.id });
    const leaf = await insertNode(companyId, kb.id, { slug: "leaf", parentId: child.id });
    await insertNode(companyId, kb.id, { slug: "other" });

    const selfCycle = await request(app())
      .patch(`/api/companies/${companyId}/knowledge-bases/nodes/${child.id}`)
      .send({ parentId: child.id });
    expect(selfCycle.status).toBe(400);

    const descendantCycle = await request(app())
      .patch(`/api/companies/${companyId}/knowledge-bases/nodes/${child.id}`)
      .send({ parentId: leaf.id });
    expect(descendantCycle.status).toBe(400);

    const invalidLink = await request(app())
      .patch(`/api/companies/${companyId}/knowledge-bases/nodes/${child.id}`)
      .send({ linkedNodeIds: [randomUUID()] });
    expect(invalidLink.status).toBe(400);

    const patched = await request(app())
      .patch(`/api/companies/${companyId}/knowledge-bases/nodes/${child.id}`)
      .send({
        title: "Updated child", slug: "Updated Child", nodeType: "policy", tags: ["kb", "ops", "kb"],
        linkedNodeIds: [root.id, child.id, root.id],
        sourceRefs: [{ type: "manual", id: "manual-1", label: "Manual", updatedAt: new Date().toISOString() }],
        certified: true,
      });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({
      id: child.id, title: "Updated child", slug: "updated-child", nodeType: "policy",
      tags: ["kb", "ops"], linkedNodeIds: [root.id], certified: true,
    });

    const duplicateSlug = await request(app())
      .patch(`/api/companies/${companyId}/knowledge-bases/nodes/${child.id}`)
      .send({ slug: "other" });
    expect(duplicateSlug.status).toBe(409);

    await db.update(knowledgeNodes).set({ status: "retired" }).where(eq(knowledgeNodes.id, child.id));
    const inactive = await request(app())
      .patch(`/api/companies/${companyId}/knowledge-bases/nodes/${child.id}`)
      .send({ title: "Cannot update" });
    expect(inactive.status).toBe(400);
  });

  it("reparents children on default delete and cleans cross-KB linked_node_ids before lint", async () => {
    const companyId = await seedCompany();
    const kb = await insertKb(companyId);
    const otherKb = await insertKb(companyId, "Reference Wiki");
    const { root, mid, leaf } = await seedTree(companyId, kb.id);
    const reference = await insertNode(companyId, otherKb.id, {
      slug: "reference", linkedNodeIds: [mid.id, leaf.id],
    });

    const invalidMode = await request(app())
      .delete(`/api/companies/${companyId}/knowledge-bases/nodes/${mid.id}?childrenMode=invalid`);
    expect(invalidMode.status).toBe(400);

    const deleted = await request(app()).delete(`/api/companies/${companyId}/knowledge-bases/nodes/${mid.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deletedIds: [mid.id], reparentedCount: 1 });

    const [remainingLeaf] = await db.select().from(knowledgeNodes).where(eq(knowledgeNodes.id, leaf.id));
    expect(remainingLeaf.parentId).toBe(root.id);
    const [remainingReference] = await db.select().from(knowledgeNodes).where(eq(knowledgeNodes.id, reference.id));
    expect(remainingReference.linkedNodeIds).toEqual([leaf.id]);
    expect(await brokenLinkCount(companyId)).toBe(0);
  });

  it("enforces certified protection for reparent and cascade deletes unless force=true", async () => {
    const companyId = await seedCompany();
    const reparentKb = await insertKb(companyId, "Reparent Wiki");
    const reparentTree = await seedTree(companyId, reparentKb.id, { certifiedMid: true });

    const blockedReparent = await request(app())
      .delete(`/api/companies/${companyId}/knowledge-bases/nodes/${reparentTree.mid.id}`);
    expect(blockedReparent.status).toBe(409);
    const forcedReparent = await request(app())
      .delete(`/api/companies/${companyId}/knowledge-bases/nodes/${reparentTree.mid.id}?force=true`);
    expect(forcedReparent.status).toBe(200);
    const [reparentedLeaf] = await db.select().from(knowledgeNodes).where(eq(knowledgeNodes.id, reparentTree.leaf.id));
    expect(reparentedLeaf.parentId).toBe(reparentTree.root.id);

    const cascadeKb = await insertKb(companyId, "Cascade Wiki");
    const cascadeTree = await seedTree(companyId, cascadeKb.id, { certifiedLeaf: true });
    const referenceKb = await insertKb(companyId, "Cascade Reference Wiki");
    const reference = await insertNode(companyId, referenceKb.id, {
      slug: "cascade-reference", linkedNodeIds: [cascadeTree.leaf.id],
    });

    const blockedCascade = await request(app())
      .delete(`/api/companies/${companyId}/knowledge-bases/nodes/${cascadeTree.root.id}?childrenMode=cascade`);
    expect(blockedCascade.status).toBe(409);
    const forcedCascade = await request(app())
      .delete(`/api/companies/${companyId}/knowledge-bases/nodes/${cascadeTree.root.id}?childrenMode=cascade&force=true`);
    expect(forcedCascade.status).toBe(200);
    expect(new Set(forcedCascade.body.deletedIds)).toEqual(new Set([cascadeTree.root.id, cascadeTree.mid.id, cascadeTree.leaf.id]));
    expect(forcedCascade.body.reparentedCount).toBe(0);

    const [remainingReference] = await db.select().from(knowledgeNodes).where(eq(knowledgeNodes.id, reference.id));
    expect(remainingReference.linkedNodeIds).toEqual([]);
    expect(await brokenLinkCount(companyId)).toBe(0);
  });
});
