import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_MEMORY_KINDS,
  agentMemoryFacts,
  agents,
  companies,
  createDb,
  type AgentMemoryKind,
} from "@paperwork/db";
import { eq, sql } from "drizzle-orm";
import { cleanupExpiredAgentMemoryFacts } from "../services/agent-memory-facts-cleanup.js";
import {
  recallAgentMemoryFacts,
  supersedeAgentMemoryFact,
  upsertAgentMemoryFact,
  type UpsertAgentMemoryFactInput,
} from "../services/agent-memory-store.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const companyId = randomUUID();
const agentId = randomUUID();

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("amf-kind-supersede-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values({ id: companyId, name: "Kind Co", issuePrefix: "KIND" });
  await db.insert(agents).values({ id: agentId, companyId, name: "Kind Agent" });
}, 60_000);

beforeEach(async () => {
  await db.delete(agentMemoryFacts);
});

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

function memoryInput(
  memoryKey: string,
  value: string,
  overrides: Partial<UpsertAgentMemoryFactInput> = {},
): UpsertAgentMemoryFactInput {
  return { companyId, agentId, memoryKey, value, ...overrides };
}

async function rowsFor(memoryKey: string) {
  return db.select().from(agentMemoryFacts).where(eq(agentMemoryFacts.memoryKey, memoryKey));
}

describe("agent memory kind isolation and supersede lifecycle", () => {
  it("defaults recall to rule and suppression rows while excluding dossier rows unless requested", async () => {
    const exportedKinds: readonly AgentMemoryKind[] = AGENT_MEMORY_KINDS;
    expect(exportedKinds).toEqual(["rule", "suppression", "dossier"]);

    await upsertAgentMemoryFact(db, memoryInput("kind-rule", "rule body"));
    await upsertAgentMemoryFact(db, memoryInput("kind-suppression", "suppression body", { kind: "suppression" }));
    await upsertAgentMemoryFact(db, memoryInput("kind-dossier", "dossier body", { kind: "dossier" }));

    const recalled = await recallAgentMemoryFacts(db, { companyId, agentId });
    expect(recalled.facts.map((fact) => fact.memoryKey).sort()).toEqual(["kind-rule", "kind-suppression"]);
    expect(recalled.facts.every((fact) => fact.kind !== "dossier")).toBe(true);

    const dossiers = await recallAgentMemoryFacts(db, { companyId, agentId, kinds: ["dossier"] });
    expect(dossiers.facts.map((fact) => fact.memoryKey)).toEqual(["kind-dossier"]);
    expect(dossiers.facts[0]?.kind).toBe("dossier");
  });

  it("allows the same scoped memory key to coexist across rule and dossier kinds without overwrite", async () => {
    const rule = await upsertAgentMemoryFact(db, memoryInput("shared-key", "rule value"));
    const dossier = await upsertAgentMemoryFact(db, memoryInput("shared-key", "dossier value", { kind: "dossier" }));

    expect(dossier.id).not.toBe(rule.id);
    const rows = await rowsFor("shared-key");
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === rule.id)).toMatchObject({ kind: "rule", value: "rule value" });
    expect(rows.find((row) => row.id === dossier.id)).toMatchObject({ kind: "dossier", value: "dossier value" });

    const defaultRecall = await recallAgentMemoryFacts(db, { companyId, agentId });
    expect(defaultRecall.facts.map((fact) => fact.id)).toEqual([rule.id]);
    const dossierRecall = await recallAgentMemoryFacts(db, { companyId, agentId, kinds: ["dossier"] });
    expect(dossierRecall.facts.map((fact) => fact.id)).toEqual([dossier.id]);
  });

  it("deletes an expired superseded middle version without resurrecting the chain head", async () => {
    const key = "zombie-key";
    const v1 = await upsertAgentMemoryFact(db, memoryInput(key, "v1"));
    const v2 = await supersedeAgentMemoryFact(db, memoryInput(key, "v2", { ttlSeconds: 3600 }));
    await db
      .update(agentMemoryFacts)
      .set({ expiresAt: sql`now() - interval '2 seconds'` })
      .where(eq(agentMemoryFacts.id, v2.id));
    const v3 = await supersedeAgentMemoryFact(db, memoryInput(key, "v3"));

    const deleted = await cleanupExpiredAgentMemoryFacts(db);
    expect(deleted).toBe(1);

    const rows = await rowsFor(key);
    expect(rows.map((row) => row.id).sort()).toEqual([v1.id, v3.id].sort());
    const v1After = rows.find((row) => row.id === v1.id);
    expect(v1After?.supersededBy).toBeNull();
    expect(v1After?.supersededAt).not.toBeNull();

    const recalled = await recallAgentMemoryFacts(db, { companyId, agentId });
    expect(recalled.facts.map((fact) => fact.id)).toEqual([v3.id]);
    expect(recalled.facts[0]).toMatchObject({ memoryKey: key, value: "v3", supersededAt: null });
  });

  it("upserts only the active row in place and leaves superseded history untouched", async () => {
    const key = "upsert-history-key";
    const v1 = await upsertAgentMemoryFact(db, memoryInput(key, "original"));
    const v2 = await supersedeAgentMemoryFact(db, memoryInput(key, "replacement"));
    const beforeRows = await rowsFor(key);
    const v1Before = beforeRows.find((row) => row.id === v1.id);

    const updated = await upsertAgentMemoryFact(db, memoryInput(key, "updated active", { importance: "high" }));
    expect(updated.id).toBe(v2.id);
    expect(updated.value).toBe("updated active");
    expect(updated.importance).toBe("high");
    expect(updated.accessCount).toBe(1);

    const rows = await rowsFor(key);
    expect(rows).toHaveLength(2);
    const activeRows = rows.filter((row) => row.supersededAt === null);
    expect(activeRows.map((row) => row.id)).toEqual([v2.id]);

    const v1After = rows.find((row) => row.id === v1.id);
    expect(v1After).toMatchObject({
      value: "original",
      supersededBy: v2.id,
    });
    expect(v1After?.supersededAt?.getTime()).toBe(v1Before?.supersededAt?.getTime());
    expect(v1After?.updatedAt.getTime()).toBe(v1Before?.updatedAt.getTime());
  });
});
