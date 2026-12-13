// [파일 목적] KB 노드 L1 검색 모듈:
//   - Phase 1: 0135 GIN 인덱스(idx_knowledge_nodes_fts)와 동일한 to_tsvector('simple', ...) 표현식 FTS
//   - Phase 2: 후보가 limit 미만일 때만 이스케이프된 ILIKE 부분 문자열 폴백 (한글 등 접두/부분 일치)
//   - 두 단계 모두 db.select().from(knowledgeNodes) 로 동일한 Drizzle 타입 row 를 받아 scoreKbNode 로 재점수화
import { and, desc, eq, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import { knowledgeNodes, type Db, type KnowledgeNodeSourceRef } from "@paperwork/db";
import { badRequest } from "../../errors.js";

export const MAX_SEARCH_LIMIT = 8;
const MAX_SNIPPET_CHARS = 180;

export interface KbSearchHit {
  id: string; kbId: string; kbName: string; slug: string; title: string;
  summary: string; nodeType: string; certified: boolean; snippet: string;
  sourceRefs: KnowledgeNodeSourceRef[]; score: number;
}

export function tokenizeQuery(query: string): string[] {
  const seen = new Set<string>();
  for (const part of query.toLowerCase().split(/[\s,./:;!?()[\]{}"'`|_-]+/)) {
    if (part.length >= 2) seen.add(part);
  }
  return Array.from(seen).slice(0, 12);
}

export function scoreKbNode(
  node: { slug: string; title: string; summary: string; content: string; tags: string[]; nodeType: string; certified: boolean },
  queryTokens: string[],
): { score: number; snippet: string } {
  if (queryTokens.length === 0) return { score: 0, snippet: "" };
  const titleL = node.title.toLowerCase();
  const slugL = node.slug.toLowerCase();
  const summaryL = node.summary.toLowerCase();
  const contentL = node.content.toLowerCase();
  const tagsL = node.tags.map((t) => t.toLowerCase());

  let matchScore = 0;
  let firstHitIdx = -1;
  for (const tok of queryTokens) {
    if (titleL.includes(tok) || slugL.includes(tok)) matchScore += 4;
    if (tagsL.some((t) => t.includes(tok))) matchScore += 3;
    if (summaryL.includes(tok)) matchScore += 2;
    const idx = contentL.indexOf(tok);
    if (idx !== -1) {
      matchScore += 1;
      if (firstHitIdx === -1) firstHitIdx = idx;
    }
  }
  if (matchScore === 0) return { score: 0, snippet: "" };
  const boost = (node.certified ? 2 : 0) + (node.nodeType === "glossary" ? 1 : 0);
  const start = firstHitIdx > 30 ? firstHitIdx - 30 : 0;
  const rawSnippet = node.content
    ? node.content.slice(start, start + MAX_SNIPPET_CHARS).replace(/\s+/g, " ").trim()
    : node.summary.slice(0, MAX_SNIPPET_CHARS);
  return { score: matchScore + boost, snippet: rawSnippet };
}

// LIKE 메타문자(\, %, _)를 리터럴로 취급하도록 이스케이프 (백슬래시를 가장 먼저 치환).
export function escapeLikePattern(token: string): string {
  return token.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export async function runKbNodeSearch(
  db: Db,
  accessibleKbs: Array<{ id: string; name: string }>,
  input: { companyId: string; query: string; kbId?: string; limit?: number },
): Promise<KbSearchHit[]> {
  const tokens = tokenizeQuery(input.query);
  if (tokens.length === 0) throw badRequest("q must contain at least one search term (min 2 chars)");
  const rawLimit = input.limit;
  const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.floor(rawLimit), 1), MAX_SEARCH_LIMIT)
    : 5;
  const candidateLimit = Math.min(Math.max(limit * 4, 40), 200);

  const kbs = input.kbId ? accessibleKbs.filter((k) => k.id === input.kbId) : accessibleKbs;
  if (kbs.length === 0) return [];
  const kbIds = kbs.map((k) => k.id);
  const kbNameById = new Map(kbs.map((k) => [k.id, k.name]));
  const trimmedQuery = input.query.trim();

  const scope = and(
    eq(knowledgeNodes.companyId, input.companyId),
    inArray(knowledgeNodes.kbId, kbIds),
    eq(knowledgeNodes.status, "active"),
  );
  const recency = [desc(knowledgeNodes.certified), desc(knowledgeNodes.updatedAt), desc(knowledgeNodes.id)] as const;

  // 0135_knowledge_nodes.sql 의 GIN 인덱스 표현식과 동일해야 인덱스가 사용된다.
  const ftsVector = sql`to_tsvector('simple', coalesce(${knowledgeNodes.title}, '') || ' ' || coalesce(${knowledgeNodes.summary}, '') || ' ' || coalesce(${knowledgeNodes.content}, ''))`;
  const phase1Rows = await db.select().from(knowledgeNodes)
    .where(and(scope, sql`${ftsVector} @@ plainto_tsquery('simple', ${trimmedQuery})`))
    .orderBy(sql`ts_rank(${ftsVector}, plainto_tsquery('simple', ${trimmedQuery})) DESC`, ...recency)
    .limit(candidateLimit);

  let phase2Rows: typeof phase1Rows = [];
  if (phase1Rows.length < limit) {
    const likeClauses: SQL[] = tokens.map((tok) => {
      const pat = `%${escapeLikePattern(tok)}%`;
      return sql`(${knowledgeNodes.title} ILIKE ${pat} ESCAPE '\\' OR ${knowledgeNodes.summary} ILIKE ${pat} ESCAPE '\\' OR ${knowledgeNodes.content} ILIKE ${pat} ESCAPE '\\' OR ${knowledgeNodes.slug} ILIKE ${pat} ESCAPE '\\' OR array_to_string(${knowledgeNodes.tags}, ' ') ILIKE ${pat} ESCAPE '\\')`;
    });
    const seenIds = phase1Rows.map((r) => r.id);
    phase2Rows = await db.select().from(knowledgeNodes)
      .where(and(scope, or(...likeClauses), seenIds.length > 0 ? notInArray(knowledgeNodes.id, seenIds) : undefined))
      .orderBy(...recency)
      .limit(candidateLimit);
  }

  // id 기준 중복 제거 후 결정적 total-order (score, certified, updatedAt, id 내림차순)로 병합.
  const byId = new Map<string, (typeof phase1Rows)[number]>();
  for (const r of [...phase1Rows, ...phase2Rows]) if (!byId.has(r.id)) byId.set(r.id, r);
  return Array.from(byId.values())
    .map((r) => {
      const { score, snippet } = scoreKbNode(r, tokens);
      const hit: KbSearchHit = {
        id: r.id, kbId: r.kbId, kbName: kbNameById.get(r.kbId) ?? "", slug: r.slug, title: r.title,
        summary: r.summary, nodeType: r.nodeType, certified: r.certified, snippet,
        sourceRefs: Array.isArray(r.sourceRefs) ? r.sourceRefs : [], score,
      };
      return { hit, updatedAtMs: r.updatedAt.getTime() };
    })
    .filter((x) => x.hit.score > 0)
    .sort((a, b) =>
      b.hit.score - a.hit.score
      || Number(b.hit.certified) - Number(a.hit.certified)
      || b.updatedAtMs - a.updatedAtMs
      || (b.hit.id > a.hit.id ? 1 : b.hit.id < a.hit.id ? -1 : 0))
    .slice(0, limit)
    .map((x) => x.hit);
}
