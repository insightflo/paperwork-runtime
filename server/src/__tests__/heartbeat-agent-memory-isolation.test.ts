import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentMemoryFacts, agents, companies, createDb, heartbeatRuns } from "@paperwork/db";
import { eq, sql } from "drizzle-orm";
import {
  formatOperationalAgentMemoryBrief,
  loadHeartbeatAgentMemoryBrief,
  PRIVATE_AGENT_MEMORY_SNAPSHOT_KEYS,
  stripPrivateMemoryFromContextSnapshot,
} from "../services/heartbeat-agent-memory-context.js";
import {
  enrichWakeContextSnapshot,
  mergeCoalescedContextSnapshot,
} from "../services/heartbeat-wake-context.js";
import { upsertAgentMemoryFact } from "../services/agent-memory-store.js";
import { enqueueProcessLossRetry } from "../services/heartbeat-retry-enqueue.js";
import { prepareHeartbeatAdapterExecution } from "../services/heartbeat-execution-prepare.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const companyId = randomUUID();
const agentId = randomUUID();

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("hb-agent-memory-isolation-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values({ id: companyId, name: "Memory Iso Co", issuePrefix: "MEMI" });
  await db.insert(agents).values({ id: agentId, companyId, name: "Memory Iso Agent" });
}, 60_000);

beforeEach(async () => {
  await db.delete(agentMemoryFacts);
});

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

function privateSnapshotEntries() {
  return Object.fromEntries(
    PRIVATE_AGENT_MEMORY_SNAPSHOT_KEYS.map((key, index) => [key, `private-${index}`]),
  );
}

describe("formatOperationalAgentMemoryBrief", () => {
  it("hard-blocks dossier facts while including rule and suppression facts", () => {
    const brief = formatOperationalAgentMemoryBrief([
      { kind: "dossier", scopeKind: "company", memoryKey: "person-dossier", value: "private profile" },
      { kind: "rule", scopeKind: "company", memoryKey: "deploy-rule", value: "run migrations first" },
      { kind: "suppression", scopeKind: "company", memoryKey: "noon-ban", value: "do not deploy at noon" },
      { scopeKind: "company", memoryKey: "missing-kind", value: "must not appear" },
    ]);

    expect(brief).toContain("## Agent Operational Memory");
    expect(brief).toContain("- [rule] deploy-rule: run migrations first");
    expect(brief).toContain("- [suppression] noon-ban: do not deploy at noon");
    expect(brief).not.toContain("person-dossier");
    expect(brief).not.toContain("private profile");
    expect(brief).not.toContain("missing-kind");
  });

  it("enforces maxChars and returns null when only dossier facts exist", () => {
    const brief = formatOperationalAgentMemoryBrief([
      { kind: "rule", scopeKind: "company", memoryKey: "long-rule", value: "x".repeat(500) },
    ], 80);
    expect(brief).not.toBeNull();
    expect(brief!.length).toBeLessThanOrEqual(80);
    expect(brief!).toMatch(/^## Agent Operational Memory/);

    expect(formatOperationalAgentMemoryBrief([
      { kind: "dossier", scopeKind: "company", memoryKey: "only-dossier", value: "private" },
    ])).toBeNull();
  });
});

describe("loadHeartbeatAgentMemoryBrief", () => {
  it("recalls only active rule and suppression facts from embedded postgres", async () => {
    await upsertAgentMemoryFact(db, {
      companyId, agentId, memoryKey: "active-rule", value: "rule body",
    });
    await upsertAgentMemoryFact(db, {
      companyId, agentId, kind: "suppression", memoryKey: "active-suppression", value: "suppression body",
    });
    await upsertAgentMemoryFact(db, {
      companyId, agentId, kind: "dossier", memoryKey: "private-dossier", value: "dossier body",
    });
    const superseded = await upsertAgentMemoryFact(db, {
      companyId, agentId, memoryKey: "superseded-rule", value: "superseded body",
    });
    await db.update(agentMemoryFacts)
      .set({ supersededAt: sql`now()` })
      .where(eq(agentMemoryFacts.id, superseded.id));
    const expired = await upsertAgentMemoryFact(db, {
      companyId, agentId, memoryKey: "expired-rule", value: "expired body", ttlSeconds: 60,
    });
    await db.update(agentMemoryFacts)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(agentMemoryFacts.id, expired.id));

    const brief = await loadHeartbeatAgentMemoryBrief(db, {
      companyId,
      agentId,
      scopes: [{ scopeKind: "company" }],
      limit: 10,
    });

    expect(brief).toContain("- [rule] active-rule: rule body");
    expect(brief).toContain("- [suppression] active-suppression: suppression body");
    expect(brief).not.toContain("private-dossier");
    expect(brief).not.toContain("dossier body");
    expect(brief).not.toContain("superseded-rule");
    expect(brief).not.toContain("superseded body");
    expect(brief).not.toContain("expired-rule");
    expect(brief).not.toContain("expired body");
  });
});

describe("private agent memory snapshot stripping", () => {
  it("strips every private memory key without mutating the source snapshot", () => {
    const source = {
      issueId: "issue-1",
      missionId: "mission-1",
      nested: { keep: true },
      ...privateSnapshotEntries(),
    };
    const stripped = stripPrivateMemoryFromContextSnapshot(source);

    for (const key of PRIVATE_AGENT_MEMORY_SNAPSHOT_KEYS) {
      expect(stripped[key]).toBeUndefined();
      expect(source[key]).toBe(`private-${PRIVATE_AGENT_MEMORY_SNAPSHOT_KEYS.indexOf(key)}`);
    }
    expect(stripped).toMatchObject({ issueId: "issue-1", missionId: "mission-1", nested: { keep: true } });
  });

  it("keeps normal wake keys while stripping private memory keys in enrich and coalesce merge", () => {
    const enriched = enrichWakeContextSnapshot({
      contextSnapshot: {
        issueId: "issue-1",
        missionId: "mission-1",
        ...privateSnapshotEntries(),
      },
      reason: "retry_failed_run",
      source: "automation",
      triggerDetail: "test",
      payload: null,
    });
    for (const key of PRIVATE_AGENT_MEMORY_SNAPSHOT_KEYS) {
      expect(enriched.contextSnapshot[key]).toBeUndefined();
    }
    expect(enriched.contextSnapshot).toMatchObject({
      issueId: "issue-1",
      missionId: "mission-1",
      wakeReason: "retry_failed_run",
    });

    const merged = mergeCoalescedContextSnapshot(
      {
        issueId: "issue-1",
        missionId: "mission-1",
        wakeReason: "existing_reason",
        ...privateSnapshotEntries(),
      },
      { note: "operator note", ...privateSnapshotEntries() },
    );
    for (const key of PRIVATE_AGENT_MEMORY_SNAPSHOT_KEYS) {
      expect(merged[key]).toBeUndefined();
    }
    expect(merged).toMatchObject({
      issueId: "issue-1",
      missionId: "mission-1",
      wakeReason: "existing_reason",
      note: "operator note",
    });
  });
});

describe("prepareHeartbeatAdapterExecution agentMemoryBrief", () => {
  it("joins memory as a prompt section without template expansion or context mutation", async () => {
    const context: Record<string, unknown> = { issueId: "issue-1" };
    const memory = "## Agent Operational Memory\n- [rule] literal: keep {{context}} and {{agent.name}} verbatim";
    const prepared = await prepareHeartbeatAdapterExecution({
      adapterType: "process",
      runId: "run-memory-1",
      agent: { id: agentId, companyId, name: "Memory Agent", adapterType: "process", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { promptTemplate: "Heartbeat {{agent.name}} {{context.issueId}}" },
      context,
      agentMemoryBrief: memory,
    });

    expect(prepared.prompt).toContain(memory);
    expect(prepared.prompt).toContain("keep {{context}} and {{agent.name}} verbatim");
    expect(prepared.prompt).toContain("Heartbeat Memory Agent issue-1");
    expect(context).toEqual({ issueId: "issue-1" });
  });
});

describe("enqueueProcessLossRetry private memory stripping", () => {
  it("strips private memory keys from the cloned retry contextSnapshot", async () => {
    const [parentRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "test",
      status: "failed",
      startedAt: new Date(Date.now() - 2_000),
      finishedAt: new Date(Date.now() - 1_000),
      contextSnapshot: { note: "parent", ...privateSnapshotEntries() },
    }).returning();
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const child = await enqueueProcessLossRetry({
      db,
      resolveSessionBeforeForWakeup: async () => null,
      appendRunEvent: async () => undefined,
    }, parentRun!, agent!, new Date());

    expect(child).not.toBeNull();
    const childContext = child!.contextSnapshot ?? {};
    for (const key of PRIVATE_AGENT_MEMORY_SNAPSHOT_KEYS) {
      expect(childContext[key]).toBeUndefined();
    }
    expect(childContext).toMatchObject({ note: "parent", retryOfRunId: parentRun!.id });
    expect(parentRun!.contextSnapshot?.agentMemoryBrief).toBe("private-0");
  });
});
