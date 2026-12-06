// [파일 목적] 보드 전용 KB 생성·노드 수정·노드 삭제 트랜잭션 서비스.
//   top-level side effect 없음: 라우트/레거시 RBAC 테스트가 mock 없이 import해도 안전하다.
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { activityLog, agentKbGrants, agents, knowledgeBases, knowledgeNodes, type Db } from "@paperwork/db";
import { badRequest, conflict, notFound } from "../../errors.js";
import { isPgUniqueViolation } from "../pg-error.js";

const MAX_TREE_DEPTH = 64;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Actor = { actorId: string; actorType?: string };

const sourceRefSchema = z.object({
  type: z.enum(["mission", "url", "file", "pr", "issue", "manual"]),
  id: z.string().optional(), label: z.string().optional(), url: z.string().optional(), updatedAt: z.string().optional(),
}).strict();

export const createKnowledgeBaseBodySchema = z.object({
  name: z.string().trim().min(1), type: z.enum(["static", "rag", "ontology"]).default("ontology"),
  description: z.string().nullable().optional(), grantAllActiveAgents: z.boolean().default(true),
}).strict();

export const patchKnowledgeNodeBodySchema = z.object({
  title: z.string().trim().min(1).optional(), slug: z.string().trim().min(1).optional(),
  summary: z.string().optional(), content: z.string().optional(), parentId: z.string().uuid().nullable().optional(),
  nodeType: z.enum(["concept", "entity", "glossary", "fact", "index", "policy"]).optional(),
  tags: z.array(z.string()).optional(), linkedNodeIds: z.array(z.string().uuid()).optional(),
  sourceRefs: z.array(sourceRefSchema).optional(), certified: z.boolean().optional(),
}).strict();

const normalizeSlug = (slug: string) => slug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
const dedupe = (values: string[]) => Array.from(new Set(values));
const nodeScope = (companyId: string, kbId: string) => and(eq(knowledgeNodes.companyId, companyId), eq(knowledgeNodes.kbId, kbId));

function textArraySql(values: string[]) {
  if (values.length === 0) return sql`ARRAY[]::text[]`;
  return sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;
}

async function lockNode(tx: Tx, companyId: string, nodeId: string) {
  const [node] = await tx.select().from(knowledgeNodes)
    .where(and(eq(knowledgeNodes.id, nodeId), eq(knowledgeNodes.companyId, companyId))).for("update").limit(1);
  if (!node) throw notFound("Knowledge node not found in company");
  return node;
}

async function logActivity(
  tx: Tx,
  input: Actor & { companyId: string; action: string; entityType: string; entityId: string; details: Record<string, unknown> },
) {
  await tx.insert(activityLog).values({
    companyId: input.companyId, actorType: input.actorType ?? "user", actorId: input.actorId,
    action: input.action, entityType: input.entityType, entityId: input.entityId, details: input.details,
  });
}

async function assertNoAncestorCycle(tx: Tx, input: { companyId: string; kbId: string; nodeId: string; parentId: string }) {
  const rows = (await tx.execute(sql`
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, 1 AS depth FROM knowledge_nodes
      WHERE company_id = ${input.companyId} AND kb_id = ${input.kbId} AND id = ${input.parentId}
      UNION ALL
      SELECT kn.id, kn.parent_id, ancestors.depth + 1 FROM knowledge_nodes kn JOIN ancestors ON kn.id = ancestors.parent_id
      WHERE kn.company_id = ${input.companyId} AND kn.kb_id = ${input.kbId} AND ancestors.depth < ${MAX_TREE_DEPTH}
    ) SELECT id::text AS id, depth FROM ancestors
  `)) as unknown as Array<{ id: string; depth: number | string }>;
  if (rows.some((row) => row.id === input.nodeId)) throw badRequest("parentId cannot create a knowledge node cycle");
  if (rows.some((row) => Number(row.depth) >= MAX_TREE_DEPTH)) throw badRequest("Knowledge node parent ancestry exceeds depth cap");
}

async function collectSubtree(tx: Tx, input: { companyId: string; kbId: string; nodeId: string }) {
  const rows = (await tx.execute(sql`
    WITH RECURSIVE subtree AS (
      SELECT id, parent_id, 1 AS depth FROM knowledge_nodes
      WHERE company_id = ${input.companyId} AND kb_id = ${input.kbId} AND id = ${input.nodeId}
      UNION ALL
      SELECT kn.id, kn.parent_id, subtree.depth + 1 FROM knowledge_nodes kn JOIN subtree ON kn.parent_id = subtree.id
      WHERE kn.company_id = ${input.companyId} AND kn.kb_id = ${input.kbId} AND subtree.depth < ${MAX_TREE_DEPTH}
    ) SELECT id::text AS id, parent_id::text AS "parentId", depth FROM subtree
  `)) as unknown as Array<{ id: string; parentId: string | null; depth: number | string }>;
  if (rows.some((row) => Number(row.depth) >= MAX_TREE_DEPTH)) throw badRequest("Knowledge node subtree exceeds depth cap");
  return rows;
}

async function removeDeletedLinks(tx: Tx, companyId: string, deletedIds: string[]) {
  const deletedArray = textArraySql(deletedIds);
  await tx.execute(sql`
    UPDATE knowledge_nodes
    SET linked_node_ids = ARRAY(
      SELECT link.id FROM unnest(linked_node_ids) AS link(id) WHERE NOT (link.id = ANY(${deletedArray}))
    ), updated_at = now()
    WHERE company_id = ${companyId} AND linked_node_ids && ${deletedArray}
  `);
}

export async function createKnowledgeBase(db: Db, input: Actor & { companyId: string; body: unknown }) {
  const body = createKnowledgeBaseBodySchema.parse(input.body ?? {});
  try {
    return await db.transaction(async (tx) => {
      const [kb] = await tx.insert(knowledgeBases).values({
        companyId: input.companyId, name: body.name, type: body.type, description: body.description ?? "",
      }).returning();
      if (!kb) throw conflict("Knowledge base insert conflict");

      let grantCount = 0;
      if (body.grantAllActiveAgents) {
        const activeAgents = await tx.select({ id: agents.id }).from(agents)
          .where(and(eq(agents.companyId, input.companyId), ne(agents.status, "terminated")));
        if (activeAgents.length > 0) {
          const inserted = await tx.insert(agentKbGrants).values(activeAgents.map((agent) => ({
            agentId: agent.id, kbId: kb.id, grantedBy: input.actorId,
          }))).onConflictDoNothing().returning({ id: agentKbGrants.id });
          grantCount = inserted.length;
        }
      }

      await logActivity(tx, {
        ...input, action: "knowledge_base.created", entityType: "knowledge_base", entityId: kb.id,
        details: { name: kb.name, type: kb.type, grantCount },
      });
      return { id: kb.id, name: kb.name, type: kb.type, description: kb.description, grantCount, nodes: [] };
    });
  } catch (error) {
    if (isPgUniqueViolation(error)) throw conflict("Knowledge base name already exists in company");
    throw error;
  }
}

export async function patchKnowledgeNode(db: Db, input: Actor & { companyId: string; nodeId: string; body: unknown }) {
  const body = patchKnowledgeNodeBodySchema.parse(input.body ?? {});
  try {
    return await db.transaction(async (tx) => {
      const nodeId = input.nodeId.toLowerCase();
      const target = await lockNode(tx, input.companyId, nodeId);
      if (target.status !== "active") throw badRequest("Only active knowledge nodes can be updated");

      const updates: Partial<typeof knowledgeNodes.$inferInsert> = { updatedAt: new Date() };
      if (body.title !== undefined) updates.title = body.title;
      if (body.slug !== undefined) {
        const slug = normalizeSlug(body.slug);
        if (!slug) throw badRequest("slug must contain at least one alphanumeric character");
        updates.slug = slug;
      }
      if (body.summary !== undefined) updates.summary = body.summary.trim();
      if (body.content !== undefined) updates.content = body.content;
      if (body.nodeType !== undefined) updates.nodeType = body.nodeType;
      if (body.tags !== undefined) updates.tags = dedupe(body.tags.map((tag) => tag.trim()).filter(Boolean));
      if (body.sourceRefs !== undefined) updates.sourceRefs = body.sourceRefs;
      if (body.certified !== undefined) updates.certified = body.certified;

      if (body.parentId !== undefined) {
        if (body.parentId === null) {
          updates.parentId = null;
        } else {
          if (body.parentId.toLowerCase() === nodeId) throw badRequest("parentId cannot be the node itself");
          const [parent] = await tx.select({ id: knowledgeNodes.id }).from(knowledgeNodes)
            .where(and(eq(knowledgeNodes.id, body.parentId), nodeScope(input.companyId, target.kbId), eq(knowledgeNodes.status, "active"))).limit(1);
          if (!parent) throw badRequest("parentId must reference an active node in the same knowledge base");
          await assertNoAncestorCycle(tx, { companyId: input.companyId, kbId: target.kbId, nodeId, parentId: body.parentId.toLowerCase() });
          updates.parentId = body.parentId;
        }
      }

      if (body.linkedNodeIds !== undefined) {
        const linkedIds = dedupe(body.linkedNodeIds.map((id) => id.toLowerCase()).filter((id) => id !== nodeId));
        if (linkedIds.length > 0) {
          const rows = await tx.select({ id: knowledgeNodes.id }).from(knowledgeNodes)
            .where(and(eq(knowledgeNodes.companyId, input.companyId), inArray(knowledgeNodes.id, linkedIds), eq(knowledgeNodes.status, "active")));
          const found = new Set(rows.map((row) => row.id));
          const invalidIds = linkedIds.filter((id) => !found.has(id));
          if (invalidIds.length > 0) throw badRequest("linkedNodeIds must reference active knowledge nodes in the same company", { invalidIds });
        }
        updates.linkedNodeIds = linkedIds;
      }

      const [updated] = await tx.update(knowledgeNodes).set(updates)
        .where(and(eq(knowledgeNodes.id, nodeId), eq(knowledgeNodes.companyId, input.companyId))).returning();
      if (!updated) throw notFound("Knowledge node not found in company");
      await logActivity(tx, {
        ...input, action: "knowledge_node.updated", entityType: "knowledge_node", entityId: updated.id,
        details: { kbId: updated.kbId, slug: updated.slug, fields: Object.keys(body) },
      });
      return updated;
    });
  } catch (error) {
    if (isPgUniqueViolation(error)) throw conflict("Knowledge node slug already exists in knowledge base");
    throw error;
  }
}

export async function deleteKnowledgeNode(
  db: Db,
  input: Actor & { companyId: string; nodeId: string; force: boolean; childrenMode: "cascade" | "reparent" },
) {
  return db.transaction(async (tx) => {
    const target = await lockNode(tx, input.companyId, input.nodeId);
    let deletedIds = [target.id];
    let reparentedCount = 0;

    if (input.childrenMode === "reparent") {
      if (target.certified && !input.force) throw conflict("Certified knowledge node requires force=true to delete");
      const moved = await tx.update(knowledgeNodes).set({ parentId: target.parentId, updatedAt: new Date() })
        .where(and(nodeScope(input.companyId, target.kbId), eq(knowledgeNodes.parentId, target.id))).returning({ id: knowledgeNodes.id });
      reparentedCount = moved.length;
    } else {
      const subtree = await collectSubtree(tx, { companyId: input.companyId, kbId: target.kbId, nodeId: target.id });
      deletedIds = subtree.map((row) => row.id);
      const locked = await tx.select().from(knowledgeNodes)
        .where(and(nodeScope(input.companyId, target.kbId), inArray(knowledgeNodes.id, deletedIds)))
        .orderBy(asc(knowledgeNodes.id)).for("update");
      if (locked.length !== deletedIds.length) throw conflict("Knowledge node subtree changed concurrently");
      const lockedById = new Map(locked.map((row) => [row.id, row]));
      for (const row of subtree) {
        if (lockedById.get(row.id)?.parentId !== row.parentId) throw conflict("Knowledge node subtree changed concurrently");
      }
      if (locked.some((row) => row.certified) && !input.force) {
        throw conflict("Certified knowledge node subtree requires force=true to delete");
      }
    }

    await removeDeletedLinks(tx, input.companyId, deletedIds);
    const deleted = await tx.delete(knowledgeNodes)
      .where(and(nodeScope(input.companyId, target.kbId), inArray(knowledgeNodes.id, deletedIds))).returning({ id: knowledgeNodes.id });
    if (deleted.length !== deletedIds.length) throw conflict("Knowledge node subtree changed concurrently");

    await logActivity(tx, {
      ...input, action: "knowledge_node.deleted", entityType: "knowledge_node", entityId: target.id,
      details: { kbId: target.kbId, deletedIds, reparentedCount, childrenMode: input.childrenMode },
    });
    return { deletedIds, reparentedCount };
  });
}
