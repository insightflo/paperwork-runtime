import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentMemoryFacts, agents, companies, createDb } from "@paperwork/db";
import { and, eq, sql } from "drizzle-orm";
import { HttpError } from "../errors.js";
import {
  cleanupExpiredAgentMemoryFacts,
  createAgentMemoryFactsCleanupJob,
} from "../services/agent-memory-facts-cleanup.js";
import {
  deleteAgentMemoryFact,
  recallAgentMemoryFacts,
  upsertAgentMemoryFact,
} from "../services/agent-memory-store.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const [companyA, companyB, agentA, agentA2, agentB] = Array.from({ length: 5 }, () => randomUUID());

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("amf-store-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values([
    { id: companyA, name: "Store Co A", issuePrefix: "STOA" },
    { id: companyB, name: "Store Co B", issuePrefix: "STOB" },
  ]);
  await db.insert(agents).values([
    { id: agentA, companyId: companyA, name: "Store Agent A" },
    { id: agentA2, companyId: companyA, name: "Store Agent A2" },
    { id: agentB, companyId: companyB, name: "Store Agent B" },
  ]);
}, 60_000);

beforeEach(async () => {
  await db.delete(agentMemoryFacts);
});

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

async function expectBadRequest(work: Promise<unknown>) {
  let caught: unknown = null;
  try {
    await work;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HttpError);
  expect((caught as HttpError).status).toBe(400);
}

describe("agent-memory-store & agent-memory-facts-cleanup", () => {
  it("handles concurrent upserts atomically and normalizes company scopeId to empty string", async () => {
    const initial = await upsertAgentMemoryFact(db, {
      companyId: companyA,
      agentId: agentA,
      scopeKind: "company",
      scopeId: "ignored-id",
      memoryKey: "deploy-policy",
      value: "v0",
    });
    const [aged] = await db
      .update(agentMemoryFacts)
      .set({ updatedAt: sql`now() - interval '5 minutes'` })
      .where(eq(agentMemoryFacts.id, initial.id))
      .returning();

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        upsertAgentMemoryFact(db, {
          companyId: companyA,
          agentId: agentA,
          scopeKind: "company",
          scopeId: "ignored-id",
          memoryKey: "deploy-policy",
          value: `v${n}`,
        }),
      ),
    );
    expect(results).toHaveLength(5);

    const rows = await db
      .select()
      .from(agentMemoryFacts)
      .where(and(eq(agentMemoryFacts.companyId, companyA), eq(agentMemoryFacts.agentId, agentA)));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.scopeId).toBe("");
    expect(rows[0]?.accessCount).toBeGreaterThanOrEqual(1);
    expect(rows[0] && aged ? rows[0].updatedAt.getTime() > aged.updatedAt.getTime() : false).toBe(true);
  });

  it("filters expired rows on DB clock, sweeps only expired rows, and clears TTL on upsert without ttlSeconds", async () => {
    const expired = await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, memoryKey: "expired-fact", value: "stale", ttlSeconds: 60,
    });
    await db
      .update(agentMemoryFacts)
      .set({ expiresAt: sql`now() - interval '2 minutes'` })
      .where(eq(agentMemoryFacts.id, expired.id));

    await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, memoryKey: "active-ttl", value: "fresh", ttlSeconds: 3600,
    });
    await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, memoryKey: "permanent", value: "forever",
    });

    const recalled = await recallAgentMemoryFacts(db, { companyId: companyA, agentId: agentA });
    expect(recalled.facts.map((f) => f.memoryKey).sort()).toEqual(["active-ttl", "permanent"]);

    const swept = await cleanupExpiredAgentMemoryFacts(db, { batchSize: 10 });
    expect(swept).toBe(1);
    const remaining = await db.select().from(agentMemoryFacts);
    expect(remaining.map((r) => r.memoryKey).sort()).toEqual(["active-ttl", "permanent"]);

    const promoted = await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, memoryKey: "active-ttl", value: "now-permanent",
    });
    expect(promoted.expiresAt).toBeNull();
  });

  it("ranks by computed score and importance, normalizes/dedups/caps queryTokens, and enforces dedup and budgets", async () => {
    const fAlpha = await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, scopeKind: "mission", scopeId: "m-tok",
      memoryKey: "alpha-plan", value: "blue green rollout", importance: "normal",
    });
    const fHint = await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, scopeKind: "mission", scopeId: "m-tok",
      memoryKey: "beta-plan", value: "alpha mentioned in body", importance: "normal", scoreHint: 1,
    });
    const f17 = await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, scopeKind: "mission", scopeId: "m-tok",
      memoryKey: "seventeenth-key", value: "tail payload", importance: "normal",
    });
    const tokScope = [{ scopeKind: "mission" as const, scopeId: "m-tok" }];

    const emptyTok = await recallAgentMemoryFacts(db, {
      companyId: companyA, agentId: agentA, scopes: tokScope, queryTokens: ["", "   "],
    });
    expect(emptyTok.selected.find((i) => i.id === fAlpha.id)?.score).toBe(0);
    expect(emptyTok.selected.find((i) => i.id === f17.id)?.score).toBe(0);

    const dupTok = await recallAgentMemoryFacts(db, {
      companyId: companyA, agentId: agentA, scopes: tokScope, queryTokens: ["alpha", "ALPHA", " alpha "],
    });
    expect(dupTok.selected.find((i) => i.id === fAlpha.id)?.score).toBe(2);
    expect(dupTok.selected.find((i) => i.id === fHint.id)?.score).toBe(2);
    expect(dupTok.selected.find((i) => i.id === f17.id)?.score).toBe(0);

    const boostRank = await recallAgentMemoryFacts(db, {
      companyId: companyA, agentId: agentA, scopes: tokScope, queryTokens: ["alpha", "rollout"],
    });
    expect(boostRank.selected[0]?.id).toBe(fAlpha.id);
    expect(boostRank.selected[0]?.score).toBe(3);

    const capTokens = [...Array.from({ length: 16 }, (_, i) => `tok${i + 1}`), "seventeenth"];
    const capped = await recallAgentMemoryFacts(db, {
      companyId: companyA, agentId: agentA, scopes: tokScope, queryTokens: capTokens,
    });
    expect(capped.selected.find((i) => i.id === f17.id)?.score).toBe(0);

    await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, scopeKind: "project", scopeId: "p1",
      memoryKey: "dup-key", value: "same text", importance: "critical",
    });
    await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, scopeKind: "thread", scopeId: "t1",
      memoryKey: "dup-key", value: "SAME   TEXT", importance: "low",
    });
    await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, scopeKind: "project", scopeId: "p2",
      memoryKey: "low-key", value: "x".repeat(40), importance: "low",
    });

    const budgeted = await recallAgentMemoryFacts(db, {
      companyId: companyA, agentId: agentA, maxItems: 2, maxChars: 60,
    });
    expect(budgeted.selected[0]?.importance).toBe("critical");
    expect(budgeted.deduplicatedCount).toBeGreaterThanOrEqual(1);
    expect(budgeted.selected.length).toBeLessThanOrEqual(2);
    expect(budgeted.totalChars).toBeLessThanOrEqual(60);
    expect(budgeted.droppedCount).toBeGreaterThanOrEqual(1);
  });

  it("enforces cross-tenant and cross-agent isolation for recall and delete", async () => {
    const factA = await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA, memoryKey: "secret-a", value: "tenant-a",
    });
    await upsertAgentMemoryFact(db, {
      companyId: companyA, agentId: agentA2, memoryKey: "secret-a2", value: "peer-agent",
    });
    await upsertAgentMemoryFact(db, {
      companyId: companyB, agentId: agentB, memoryKey: "secret-b", value: "tenant-b",
    });

    const recalled = await recallAgentMemoryFacts(db, { companyId: companyA, agentId: agentA });
    expect(recalled.facts.map((f) => f.id)).toEqual([factA.id]);

    const emptyScopes = await recallAgentMemoryFacts(db, {
      companyId: companyA, agentId: agentA, scopes: [],
    });
    expect(emptyScopes).toEqual({
      selected: [], droppedCount: 0, deduplicatedCount: 0, totalChars: 0, facts: [],
    });

    expect(await deleteAgentMemoryFact(db, companyB, agentA, factA.id)).toBe(false);
    expect(await deleteAgentMemoryFact(db, companyA, agentA2, factA.id)).toBe(false);
    expect(await deleteAgentMemoryFact(db, companyA, agentA, factA.id)).toBe(true);
    expect(await deleteAgentMemoryFact(db, companyA, agentA, factA.id)).toBe(false);
  });

  it("drains in-flight cleanup, stops intervals, swallows cleanup errors, and fails closed on invalid inputs", async () => {
    let enteredResolve = () => {};
    const entered = new Promise<void>((r) => { enteredResolve = r; });
    let gateResolve = (_count: number) => {};
    const gate = new Promise<number>((r) => { gateResolve = r; });
    let calls = 0;

    const job = createAgentMemoryFactsCleanupJob(db, {
      intervalMs: 25,
      runCleanup: async () => {
        calls += 1;
        enteredResolve();
        return gate;
      },
    });
    job.start();
    await entered;
    job.stop();

    let drained = false;
    const drainPromise = job.drain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    gateResolve(2);
    await drainPromise;
    expect(drained).toBe(true);

    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(1);

    const errJob = createAgentMemoryFactsCleanupJob(db, {
      intervalMs: 60_000,
      runCleanup: async () => { throw new Error("simulated cleanup failure"); },
    });
    errJob.start();
    errJob.stop();
    await expect(errJob.drain()).resolves.toBeUndefined();

    await expectBadRequest(upsertAgentMemoryFact(db, { companyId: companyA, agentId: agentA, memoryKey: "", value: "ok" }));
    await expectBadRequest(upsertAgentMemoryFact(db, { companyId: companyA, agentId: agentA, memoryKey: "k", value: "ok", ttlSeconds: 0 }));
    await expectBadRequest(upsertAgentMemoryFact(db, { companyId: companyA, agentId: agentA, memoryKey: "k", value: "ok", scoreHint: Number.NaN }));
    await expectBadRequest(upsertAgentMemoryFact(db, { companyId: "not-a-uuid", agentId: agentA, memoryKey: "k", value: "ok" }));
    await expectBadRequest(recallAgentMemoryFacts(db, { companyId: "", agentId: agentA }));
    await expectBadRequest(recallAgentMemoryFacts(db, { companyId: companyA, agentId: "bad" }));
    await expectBadRequest(recallAgentMemoryFacts(db, { companyId: companyA, agentId: agentA, maxItems: 0 }));
    await expectBadRequest(recallAgentMemoryFacts(db, { companyId: companyA, agentId: agentA, maxChars: -1 }));
    await expectBadRequest(recallAgentMemoryFacts(db, { companyId: companyA, agentId: agentA, scopes: [{ scopeKind: "workspace" as "company" }] }));
    await expectBadRequest(deleteAgentMemoryFact(db, companyA, agentA, ""));
    await expectBadRequest(deleteAgentMemoryFact(db, "not-a-uuid", agentA, randomUUID()));
  });
});
