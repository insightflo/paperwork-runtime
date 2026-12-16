import type { Db } from "@paperwork/db";
import { AGENT_MEMORY_KINDS, type AgentMemoryKind } from "@paperwork/db/schema/agent_memory_facts";
import {
  normalizeQueryTokens,
  recallAgentMemoryFacts,
  type AgentMemoryScopeFilter,
} from "./agent-memory-store.js";

export const PRIVATE_AGENT_MEMORY_SNAPSHOT_KEYS = [
  "agentMemoryBrief",
  "agentMemoryDossiers",
  "agentMemoryFacts",
  "dossierSnapshot",
  "privateAgentMemory",
] as const;

const OPERATIONAL_AGENT_MEMORY_KINDS = new Set<AgentMemoryKind>(
  AGENT_MEMORY_KINDS.filter((kind) => kind === "rule" || kind === "suppression"),
);

export function stripPrivateMemoryFromContextSnapshot<T extends Record<string, unknown>>(snapshot: T): T {
  const clone: Record<string, unknown> = { ...snapshot };
  for (const key of PRIVATE_AGENT_MEMORY_SNAPSHOT_KEYS) delete clone[key];
  return clone as T;
}

export function formatOperationalAgentMemoryBrief(
  facts: readonly {
    kind?: string;
    scopeKind: string;
    memoryKey: string;
    value: string;
    importance?: string;
  }[],
  maxChars = 1600,
): string | null {
  const lines = facts
    .filter((fact) => OPERATIONAL_AGENT_MEMORY_KINDS.has(fact.kind as AgentMemoryKind))
    .map((fact) => `- [${fact.kind}] ${fact.memoryKey}: ${fact.value}`);
  if (lines.length === 0) return null;

  const brief = ["## Agent Operational Memory", ...lines].join("\n");
  const budget = Math.floor(maxChars);
  if (!Number.isFinite(budget) || budget <= 0) return null;
  return brief.length <= budget ? brief : brief.slice(0, budget);
}

export async function loadHeartbeatAgentMemoryBrief(
  db: Db,
  opts: {
    companyId: string;
    agentId: string;
    scopes: AgentMemoryScopeFilter[];
    query?: string;
    limit?: number;
    maxChars?: number;
  },
): Promise<string | null> {
  const recalled = await recallAgentMemoryFacts(db, {
    companyId: opts.companyId,
    agentId: opts.agentId,
    scopes: opts.scopes,
    kinds: ["rule", "suppression"],
    queryTokens: opts.query === undefined ? undefined : normalizeQueryTokens(opts.query.split(/\s+/)),
    maxItems: opts.limit,
    maxChars: opts.maxChars,
  });
  return formatOperationalAgentMemoryBrief(recalled.facts, opts.maxChars);
}
