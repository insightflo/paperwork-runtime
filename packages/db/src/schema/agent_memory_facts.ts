import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

export const AGENT_MEMORY_SCOPE_KINDS = ["company", "project", "mission", "thread", "agent"] as const;
export type AgentMemoryScopeKind = (typeof AGENT_MEMORY_SCOPE_KINDS)[number];

export const AGENT_MEMORY_IMPORTANCES = ["low", "normal", "high", "critical"] as const;
export type AgentMemoryImportance = (typeof AGENT_MEMORY_IMPORTANCES)[number];

export const agentMemoryFacts = pgTable(
  "agent_memory_facts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    scopeKind: text("scope_kind").$type<AgentMemoryScopeKind>().notNull().default("company"),
    scopeId: text("scope_id").notNull().default(""),
    memoryKey: text("memory_key").notNull(),
    value: text("value").notNull(),
    importance: text("importance").$type<AgentMemoryImportance>().notNull().default("normal"),
    scoreHint: real("score_hint"),
    accessCount: integer("access_count").notNull().default(0),
    lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    sourceMessageId: uuid("source_message_id"),
    source: text("source").notNull().default("agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // DB-clock ownership: service UPDATE / ON CONFLICT paths must set updatedAt: sql`now()`.
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    scopeKindCheck: check("agent_memory_facts_scope_kind_chk", sql`${t.scopeKind} IN ('company', 'project', 'mission', 'thread', 'agent')`),
    importanceCheck: check("agent_memory_facts_importance_chk", sql`${t.importance} IN ('low', 'normal', 'high', 'critical')`),
    keyLenCheck: check("agent_memory_facts_key_len_chk", sql`length(${t.memoryKey}) BETWEEN 1 AND 200`),
    scopeIdLenCheck: check("agent_memory_facts_scope_id_len_chk", sql`length(${t.scopeId}) <= 200`),
    accessCountCheck: check("agent_memory_facts_access_count_chk", sql`${t.accessCount} >= 0`),
    scoreHintCheck: check("agent_memory_facts_score_hint_chk", sql`${t.scoreHint} IS NULL OR (${t.scoreHint} >= -1000000 AND ${t.scoreHint} <= 1000000)`),
    // Composite cross-tenant FK (company_id, agent_id) -> agents(company_id, id) ON DELETE CASCADE is enforced by 0160 DDL (backed by SQL-only agents_company_id_id_uq); Drizzle keeps single-column FK to agents.id so PGlite pushSchema works without modifying agents.ts.
    scopeKeyUq: uniqueIndex("agent_memory_facts_scope_key_uq").on(t.companyId, t.agentId, t.scopeKind, t.scopeId, t.memoryKey),
    recallIdx: index("idx_agent_memory_facts_recall").on(t.companyId, t.agentId, t.scopeKind, t.scopeId, t.importance, t.lastAccessedAt.desc()),
    expiryIdx: index("idx_agent_memory_facts_expiry").on(t.expiresAt).where(sql`${t.expiresAt} IS NOT NULL`),
  }),
);

export type AgentMemoryFact = typeof agentMemoryFacts.$inferSelect;
export type NewAgentMemoryFact = typeof agentMemoryFacts.$inferInsert;
