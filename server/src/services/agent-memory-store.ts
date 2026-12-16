import type { Db } from "@paperwork/db";
import {
  AGENT_MEMORY_IMPORTANCES,
  AGENT_MEMORY_KINDS,
  AGENT_MEMORY_SCOPE_KINDS,
  agentMemoryFacts,
  type AgentMemoryFact,
  type AgentMemoryImportance,
  type AgentMemoryKind,
  type AgentMemoryScopeKind,
} from "@paperwork/db/schema/agent_memory_facts";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { badRequest } from "../errors.js";
import { selectMemoriesWithinBudget, type MemoryRecallBudgetResult, type RecalledMemoryItem } from "./memory-recall-budget.js";

export const MAX_MEMORY_KEY_CHARS = 200;
export const MAX_SCOPE_ID_CHARS = 200;
export const MAX_MEMORY_VALUE_CHARS = 8000;
export const MAX_TTL_SECONDS = 31_536_000;
export const MAX_RECALL_CANDIDATES = 200;
export const MAX_RECALL_QUERY_TOKENS = 16;
export const DEFAULT_RECALL_MEMORY_KINDS: readonly AgentMemoryKind[] = ["rule", "suppression"];

const MAX_SOURCE_CHARS = 120;
const MIN_SCORE_HINT = -1_000_000;
const MAX_SCORE_HINT = 1_000_000;
const MAX_RECALL_MAX_ITEMS = 100;
const MAX_RECALL_MAX_CHARS = 50_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_SCOPE_KINDS = new Set<string>(AGENT_MEMORY_SCOPE_KINDS);
const VALID_IMPORTANCES = new Set<string>(AGENT_MEMORY_IMPORTANCES);
const VALID_MEMORY_KINDS = new Set<string>(AGENT_MEMORY_KINDS);

export interface NormalizedScopeKey { scopeKind: AgentMemoryScopeKind; scopeId: string; }
export interface AgentMemoryScopeFilter { scopeKind: AgentMemoryScopeKind; scopeId?: string; }

export interface UpsertAgentMemoryFactInput {
  companyId: string;
  agentId: string;
  scopeKind?: AgentMemoryScopeKind;
  scopeId?: string;
  kind?: AgentMemoryKind;
  memoryKey: string;
  value: string;
  importance?: AgentMemoryImportance;
  scoreHint?: number | null;
  ttlSeconds?: number;
  sourceMessageId?: string | null;
  source?: string;
}

export interface RecallAgentMemoryFactsInput {
  companyId: string;
  agentId: string;
  scopes?: readonly AgentMemoryScopeFilter[];
  kinds?: readonly AgentMemoryKind[];
  queryTokens?: readonly string[];
  maxItems?: number;
  maxChars?: number;
}

export interface RecallAgentMemoryFactsResult extends MemoryRecallBudgetResult { facts: AgentMemoryFact[]; }

function requireUuid(value: string, field: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!UUID_RE.test(trimmed)) throw badRequest(`${field} must be a valid UUID`);
  return trimmed;
}

function requireTrimmedString(value: unknown, field: string, min: number, max: number): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length < min || trimmed.length > max) {
    throw badRequest(`${field} must be between ${min} and ${max} characters`);
  }
  return trimmed;
}

function requireSafeIntInRange(value: number, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw badRequest(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function requireMemoryKind(value: unknown): AgentMemoryKind {
  if (typeof value !== "string" || !VALID_MEMORY_KINDS.has(value)) {
    throw badRequest("kind must be a valid agent memory kind");
  }
  return value as AgentMemoryKind;
}

function normalizeRecallKinds(kinds?: readonly AgentMemoryKind[]): AgentMemoryKind[] {
  if (kinds === undefined) return [...DEFAULT_RECALL_MEMORY_KINDS];
  return [...new Set(kinds.map((kind) => requireMemoryKind(kind)))];
}

export function normalizeScopeKey(scopeKind: AgentMemoryScopeKind, scopeId?: string): NormalizedScopeKey {
  if (typeof scopeKind !== "string" || !VALID_SCOPE_KINDS.has(scopeKind)) {
    throw badRequest("scopeKind must be a valid agent memory scope kind");
  }
  if (scopeKind === "company") return { scopeKind: "company", scopeId: "" };
  if (scopeId !== undefined && typeof scopeId !== "string") throw badRequest("scopeId must be a string");
  const trimmed = (scopeId ?? "").trim();
  if (trimmed.length > MAX_SCOPE_ID_CHARS) {
    throw badRequest(`scopeId must be at most ${MAX_SCOPE_ID_CHARS} characters`);
  }
  return { scopeKind, scopeId: trimmed };
}

export function normalizeQueryTokens(tokens?: readonly string[]): string[] {
  if (!tokens || tokens.length === 0) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of tokens) {
    if (typeof raw !== "string") continue;
    const token = raw.trim().toLowerCase();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    normalized.push(token);
    if (normalized.length >= MAX_RECALL_QUERY_TOKENS) break;
  }
  return normalized;
}

function tokenMatchBoost(row: Pick<AgentMemoryFact, "memoryKey" | "value">, tokens: readonly string[]): number {
  if (tokens.length === 0) return 0;
  const keyLower = row.memoryKey.toLowerCase();
  const valueLower = row.value.toLowerCase();
  let boost = 0;
  for (const token of tokens) {
    if (keyLower.includes(token)) boost += 2;
    if (valueLower.includes(token)) boost += 1;
  }
  return boost;
}

function normalizeFactValues(input: UpsertAgentMemoryFactInput) {
  const companyId = requireUuid(input.companyId, "companyId");
  const agentId = requireUuid(input.agentId, "agentId");
  const scope = normalizeScopeKey(input.scopeKind ?? "company", input.scopeId);
  const memoryKey = requireTrimmedString(input.memoryKey, "memoryKey", 1, MAX_MEMORY_KEY_CHARS);
  const value = requireTrimmedString(input.value, "value", 1, MAX_MEMORY_VALUE_CHARS);
  const importance = input.importance ?? "normal";
  if (typeof importance !== "string" || !VALID_IMPORTANCES.has(importance)) {
    throw badRequest("importance must be a valid agent memory importance");
  }
  const kind = requireMemoryKind(input.kind ?? "rule");

  let scoreHint: number | null = null;
  if (input.scoreHint !== undefined && input.scoreHint !== null) {
    if (typeof input.scoreHint !== "number" || !Number.isFinite(input.scoreHint) || input.scoreHint < MIN_SCORE_HINT || input.scoreHint > MAX_SCORE_HINT) {
      throw badRequest(`scoreHint must be a finite number between ${MIN_SCORE_HINT} and ${MAX_SCORE_HINT}`);
    }
    scoreHint = input.scoreHint;
  }

  const ttlSeconds = input.ttlSeconds !== undefined ? requireSafeIntInRange(input.ttlSeconds, "ttlSeconds", 1, MAX_TTL_SECONDS) : undefined;
  const sourceMessageId = input.sourceMessageId !== undefined && input.sourceMessageId !== null ? requireUuid(input.sourceMessageId, "sourceMessageId") : null;
  const source = input.source !== undefined ? requireTrimmedString(input.source, "source", 1, MAX_SOURCE_CHARS) : "agent";
  const expiresAt = ttlSeconds !== undefined ? sql`now() + make_interval(secs => ${ttlSeconds})` : null;
  return {
    companyId, agentId, scopeKind: scope.scopeKind, scopeId: scope.scopeId, kind,
    memoryKey, value, importance, scoreHint, expiresAt, sourceMessageId, source,
  };
}

/**
 * Atomically upserts a scoped fact using the PostgreSQL DB clock.
 * - Omitting `ttlSeconds` sets `expires_at = NULL` (explicitly promotes to durable/no-expiry).
 * - Updates refresh `last_accessed_at = now()` and `updated_at = now()` for recall recency.
 */
export async function upsertAgentMemoryFact(db: Db, input: UpsertAgentMemoryFactInput): Promise<AgentMemoryFact> {
  const values = normalizeFactValues(input);
  const [row] = await db
    .insert(agentMemoryFacts)
    .values(values)
    .onConflictDoUpdate({
      target: [
        agentMemoryFacts.companyId, agentMemoryFacts.agentId,
        agentMemoryFacts.scopeKind, agentMemoryFacts.scopeId, agentMemoryFacts.kind, agentMemoryFacts.memoryKey,
      ],
      targetWhere: isNull(agentMemoryFacts.supersededAt),
      set: {
        value: sql`excluded.value`,
        importance: sql`excluded.importance`,
        scoreHint: sql`excluded.score_hint`,
        expiresAt: sql`excluded.expires_at`,
        sourceMessageId: sql`excluded.source_message_id`,
        source: sql`excluded.source`,
        accessCount: sql`${agentMemoryFacts.accessCount} + 1`,
        lastAccessedAt: sql`now()`,
        updatedAt: sql`now()`,
      },
    })
    .returning();

  if (!row) throw new Error("Failed to upsert agent memory fact");
  return row;
}

export async function supersedeAgentMemoryFact(db: Db, input: UpsertAgentMemoryFactInput): Promise<AgentMemoryFact> {
  const values = normalizeFactValues(input);
  return await db.transaction(async (tx) => {
    const superseded = await tx
      .update(agentMemoryFacts)
      .set({ supersededAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(
        eq(agentMemoryFacts.companyId, values.companyId),
        eq(agentMemoryFacts.agentId, values.agentId),
        eq(agentMemoryFacts.scopeKind, values.scopeKind),
        eq(agentMemoryFacts.scopeId, values.scopeId),
        eq(agentMemoryFacts.kind, values.kind),
        eq(agentMemoryFacts.memoryKey, values.memoryKey),
        isNull(agentMemoryFacts.supersededAt),
      ))
      .returning({ id: agentMemoryFacts.id });

    const [inserted] = await tx.insert(agentMemoryFacts).values(values).returning();
    if (!inserted) throw new Error("Failed to insert replacement agent memory fact");
    if (superseded.length > 0) {
      await tx
        .update(agentMemoryFacts)
        .set({ supersededBy: inserted.id, updatedAt: sql`now()` })
        .where(inArray(agentMemoryFacts.id, superseded.map((row) => row.id)));
    }
    return inserted;
  });
}

export async function recallAgentMemoryFacts(db: Db, input: RecallAgentMemoryFactsInput): Promise<RecallAgentMemoryFactsResult> {
  const companyId = requireUuid(input.companyId, "companyId");
  const agentId = requireUuid(input.agentId, "agentId");
  const maxItems = input.maxItems !== undefined ? requireSafeIntInRange(input.maxItems, "maxItems", 1, MAX_RECALL_MAX_ITEMS) : undefined;
  const maxChars = input.maxChars !== undefined ? requireSafeIntInRange(input.maxChars, "maxChars", 1, MAX_RECALL_MAX_CHARS) : undefined;
  const kinds = normalizeRecallKinds(input.kinds);
  if (kinds.length === 0) return { selected: [], droppedCount: 0, deduplicatedCount: 0, totalChars: 0, facts: [] };

  let normalizedScopes: NormalizedScopeKey[] | undefined;
  if (input.scopes !== undefined) {
    normalizedScopes = input.scopes.map((s) => normalizeScopeKey(s.scopeKind, s.scopeId));
    if (normalizedScopes.length === 0) {
      return { selected: [], droppedCount: 0, deduplicatedCount: 0, totalChars: 0, facts: [] };
    }
  }

  const normalizedTokens = normalizeQueryTokens(input.queryTokens);
  const conditions = [
    eq(agentMemoryFacts.companyId, companyId),
    eq(agentMemoryFacts.agentId, agentId),
    inArray(agentMemoryFacts.kind, kinds),
    isNull(agentMemoryFacts.supersededAt),
    or(isNull(agentMemoryFacts.expiresAt), sql`${agentMemoryFacts.expiresAt} > now()`),
  ];
  if (normalizedScopes) {
    conditions.push(
      or(...normalizedScopes.map((s) => and(eq(agentMemoryFacts.scopeKind, s.scopeKind), eq(agentMemoryFacts.scopeId, s.scopeId)))),
    );
  }

  const rows = await db
    .select()
    .from(agentMemoryFacts)
    .where(and(...conditions))
    .orderBy(desc(agentMemoryFacts.lastAccessedAt), desc(agentMemoryFacts.id))
    .limit(MAX_RECALL_CANDIDATES);

  const factById = new Map<string, AgentMemoryFact>();
  const items: RecalledMemoryItem[] = rows.map((row) => {
    factById.set(row.id, row);
    return {
      id: row.id,
      text: `[${row.memoryKey}] ${row.value}`,
      score: (row.scoreHint ?? 0) + tokenMatchBoost(row, normalizedTokens),
      importance: row.importance,
      updatedAtMs: row.updatedAt.getTime(),
    };
  });

  const budgetResult = selectMemoriesWithinBudget(items, { maxItems, maxChars });
  const facts = budgetResult.selected.flatMap((item) => {
    const fact = factById.get(item.id);
    return fact ? [fact] : [];
  });
  return { ...budgetResult, facts };
}

export async function deleteAgentMemoryFact(db: Db, companyId: string, agentId: string, id: string): Promise<boolean> {
  const validCompanyId = requireUuid(companyId, "companyId");
  const validAgentId = requireUuid(agentId, "agentId");
  const validId = requireUuid(id, "id");
  const deleted = await db
    .delete(agentMemoryFacts)
    .where(and(eq(agentMemoryFacts.companyId, validCompanyId), eq(agentMemoryFacts.agentId, validAgentId), eq(agentMemoryFacts.id, validId)))
    .returning({ id: agentMemoryFacts.id });
  return deleted.length > 0;
}
