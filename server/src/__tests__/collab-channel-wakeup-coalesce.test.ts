// Real embedded PostgreSQL tests for BOT-MEM-1C bounded 4s collab channel wakeup coalescing.
import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, collabChannels, collabThreads, companies, createDb } from "@paperwork/db";
import { collabChannelsService } from "../services/collab-channels.js";
import {
  DEFAULT_CHANNEL_WAKEUP_COALESCE_WINDOW_MS,
  enqueueCoalescedChannelWakeup,
  MAX_COALESCED_MESSAGE_IDS,
} from "../services/collab-channel-wakeup-coalesce.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("collab channel wakeup burst coalescing", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let coA: string, coB: string, agentA: string, agentB: string, chA: string, chA2: string, chB: string;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("collab-wakeup-coalesce-");
    db = createDb(temp.connectionString);
    const [companyA] = await db.insert(companies).values({ name: `CoA-${randomUUID()}`, issuePrefix: randomUUID() }).returning();
    const [companyB] = await db.insert(companies).values({ name: `CoB-${randomUUID()}`, issuePrefix: randomUUID() }).returning();
    coA = companyA.id; coB = companyB.id;
    const [agA] = await db.insert(agents).values({ companyId: coA, name: "alpha", status: "running" }).returning();
    const [agA2] = await db.insert(agents).values({ companyId: coA, name: "beta", status: "running" }).returning();
    agentA = agA.id; agentB = agA2.id;
    const [agB] = await db.insert(agents).values({ companyId: coB, name: "gamma", status: "running" }).returning();
    const [chanA] = await db.insert(collabChannels).values({
      companyId: coA, slug: `ch-a-${randomUUID()}`, name: "Chan A", memberAgentIds: [agA.id, agA2.id], leadAgentId: agA.id,
    }).returning();
    const [chanA2] = await db.insert(collabChannels).values({
      companyId: coA, slug: `ch-a2-${randomUUID()}`, name: "Chan A2", memberAgentIds: [agA.id], leadAgentId: agA.id,
    }).returning();
    const [chanB] = await db.insert(collabChannels).values({
      companyId: coB, slug: `ch-b-${randomUUID()}`, name: "Chan B", memberAgentIds: [agB.id], leadAgentId: agB.id,
    }).returning();
    chA = chanA.id; chA2 = chanA2.id; chB = chanB.id;
  }, 60_000);

  afterAll(async () => {
    try { await db?.$client.end({ timeout: 5 }); } finally { await temp?.cleanup(); }
  });

  async function seedThread(companyId = coA, channelId = chA, title = "Thread") {
    const [thread] = await db.insert(collabThreads).values({
      companyId, channelId, title, status: "open", createdByActorType: "agent", createdByActorId: agentA,
    }).returning();
    return thread;
  }

  async function listThreadWakeups(companyId: string, threadId: string) {
    return db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.triggerDetail, "collab_channel"),
      sql`${agentWakeupRequests.payload}->>'threadId' = ${threadId}`,
    )).orderBy(asc(agentWakeupRequests.requestedAt), asc(agentWakeupRequests.id));
  }

  it("coalesces 3 rapid agent postMessage wakeups within 4s E2E", async () => {
    const svc = collabChannelsService(db);
    const thread = await seedThread(coA, chA, "E2E Burst");
    const m1 = await svc.postMessage(coA, chA, thread.id, {
      body: "assign 1", authorType: "agent", authorId: agentB, actionKind: "channel_assign", targetAgentId: agentA,
    });
    const m2 = await svc.postMessage(coA, chA, thread.id, {
      body: "assign 2", authorType: "agent", authorId: agentB, actionKind: "channel_assign", targetAgentId: agentA,
    });
    const m3 = await svc.postMessage(coA, chA, thread.id, {
      body: "assign 3", authorType: "agent", authorId: agentB, actionKind: "channel_assign", targetAgentId: agentA,
    });

    const rows = await listThreadWakeups(coA, thread.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("queued");
    expect(rows[0].requestedByActorType).toBe("agent");
    expect(rows[0].coalescedCount).toBe(2);
    expect(rows[0].payload?.messageId).toBe(m3.id);
    expect(rows[0].payload?.coalescedMessageIds).toEqual([m1.id, m2.id, m3.id]);
    expect(DEFAULT_CHANNEL_WAKEUP_COALESCE_WINDOW_MS).toBe(4_000);
  });

  it("enforces a fixed non-sliding window anchored on immutable requested_at", async () => {
    const thread = await seedThread(coA, chA, "Fixed Window");
    const first = await enqueueCoalescedChannelWakeup(db, {
      companyId: coA, agentId: agentA, requestedByActorType: "agent", requestedByActorId: agentB,
      channelId: chA, threadId: thread.id, messageId: "win-1", actionKind: "channel_assign",
    });
    expect(first.status).toBe("inserted");

    await db.update(agentWakeupRequests).set({
      requestedAt: sql`now() - interval '10 seconds'`,
      updatedAt: sql`now()`,
    }).where(eq(agentWakeupRequests.id, first.wakeupId));

    const second = await enqueueCoalescedChannelWakeup(db, {
      companyId: coA, agentId: agentA, requestedByActorType: "agent", requestedByActorId: agentB,
      channelId: chA, threadId: thread.id, messageId: "win-2", actionKind: "channel_assign",
    });
    expect(second.status).toBe("inserted");
    expect(second.wakeupId).not.toBe(first.wakeupId);

    const rows = await listThreadWakeups(coA, thread.id);
    expect(rows).toHaveLength(2);
    expect(rows[0].coalescedCount).toBe(0);
    expect(rows[1].payload?.messageId).toBe("win-2");
  });

  it("atomically merges 5 concurrent Promise.all wakeups without losing IDs or unknown payload keys", async () => {
    const thread = await seedThread(coA, chA, "Concurrent Merge");
    const [seed] = await db.insert(agentWakeupRequests).values({
      companyId: coA, agentId: agentA, source: "on_demand", triggerDetail: "collab_channel",
      reason: "collab_thread_message", requestedByActorType: "agent", requestedByActorId: agentB,
      payload: { channelId: chA, threadId: thread.id, messageId: "conc-0", actionKind: "channel_assign", customMeta: "keep-me" },
    }).returning({ id: agentWakeupRequests.id });

    const ids = ["conc-1", "conc-2", "conc-3", "conc-4", "conc-5"];
    const results = await Promise.all(ids.map((messageId) => enqueueCoalescedChannelWakeup(db, {
      companyId: coA, agentId: agentA, requestedByActorType: "agent", requestedByActorId: agentB,
      channelId: chA, threadId: thread.id, messageId, actionKind: "channel_assign",
    })));
    expect(results.every((r) => r.status === "coalesced" && r.wakeupId === seed.id)).toBe(true);

    const rows = await listThreadWakeups(coA, thread.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].coalescedCount).toBe(5);
    expect(rows[0].payload?.customMeta).toBe("keep-me");
    const mergedIds = rows[0].payload?.coalescedMessageIds as string[];
    expect(mergedIds).toHaveLength(6);
    expect(mergedIds[0]).toBe("conc-0");
    expect(new Set(mergedIds)).toEqual(new Set(["conc-0", ...ids]));
  });

  it("falls back cleanly to INSERT when candidate row is claimed concurrently", async () => {
    const thread = await seedThread(coA, chA, "Claim Race");
    const first = await enqueueCoalescedChannelWakeup(db, {
      companyId: coA, agentId: agentA, requestedByActorType: "agent", requestedByActorId: agentB,
      channelId: chA, threadId: thread.id, messageId: "claim-1", actionKind: "channel_assign",
    });
    await db.update(agentWakeupRequests)
      .set({ status: "claimed", runId: randomUUID(), claimedAt: sql`now()` })
      .where(eq(agentWakeupRequests.id, first.wakeupId));

    const second = await enqueueCoalescedChannelWakeup(db, {
      companyId: coA, agentId: agentA, requestedByActorType: "agent", requestedByActorId: agentB,
      channelId: chA, threadId: thread.id, messageId: "claim-2", actionKind: "channel_assign",
    });
    expect(second.status).toBe("inserted");
    expect(second.wakeupId).not.toBe(first.wakeupId);

    const rows = await listThreadWakeups(coA, thread.id);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.status)).toEqual(["claimed", "queued"]);
  });

  it("never coalesces user_steer, keeps default user messages uncoalesced, and prevents mixed-actor coalescing", async () => {
    const steerThread = await seedThread(coA, chA, "User Steer");
    const optInSvc = collabChannelsService(db, undefined, { wakeupCoalesce: { coalesceUserMessages: true } });
    await optInSvc.postMessage(coA, chA, steerThread.id, {
      body: "hi @alpha", authorType: "user", authorId: "u-1", actionKind: "message",
    });
    await optInSvc.postMessage(coA, chA, steerThread.id, {
      body: "hi again @alpha", authorType: "user", authorId: "u-1", actionKind: "message",
    });
    await optInSvc.postMessage(coA, chA, steerThread.id, {
      body: "stop @alpha", authorType: "user", authorId: "u-1", actionKind: "user_steer",
    });
    const steerRows = await listThreadWakeups(coA, steerThread.id);
    expect(steerRows).toHaveLength(2);
    expect(steerRows[0].coalescedCount).toBe(1);
    expect(steerRows[1].payload?.actionKind).toBe("user_steer");

    const defaultThread = await seedThread(coA, chA, "Default User");
    const defaultSvc = collabChannelsService(db);
    await defaultSvc.postMessage(coA, chA, defaultThread.id, {
      body: "first @alpha", authorType: "user", authorId: "u-1", actionKind: "message",
    });
    await defaultSvc.postMessage(coA, chA, defaultThread.id, {
      body: "second @alpha", authorType: "user", authorId: "u-1", actionKind: "message",
    });
    // Mixed-actor guard: agent wakeup must NOT coalesce into user-authored queued row.
    await defaultSvc.postMessage(coA, chA, defaultThread.id, {
      body: "agent assign", authorType: "agent", authorId: agentB, actionKind: "channel_assign", targetAgentId: agentA,
    });
    const rows = await listThreadWakeups(coA, defaultThread.id);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.requestedByActorType)).toEqual(["user", "user", "agent"]);
  });

  it("caps coalescedMessageIds at 20 and isolates distinct company, agent, channel, and thread scopes", async () => {
    const thread = await seedThread(coA, chA, "Cap 20");
    for (let i = 1; i <= 25; i += 1) {
      await enqueueCoalescedChannelWakeup(db, {
        companyId: coA, agentId: agentA, requestedByActorType: "agent", requestedByActorId: agentB,
        channelId: chA, threadId: thread.id, messageId: `msg-${String(i).padStart(2, "0")}`, actionKind: "channel_assign",
      });
    }
    const cappedRows = await listThreadWakeups(coA, thread.id);
    expect(cappedRows).toHaveLength(1);
    expect(cappedRows[0].coalescedCount).toBe(24);
    expect(cappedRows[0].payload?.messageId).toBe("msg-25");
    const expectedTail = Array.from({ length: MAX_COALESCED_MESSAGE_IDS }, (_, idx) => `msg-${String(idx + 6).padStart(2, "0")}`);
    expect(cappedRows[0].payload?.coalescedMessageIds).toEqual(expectedTail);

    const otherThread = await seedThread(coA, chA, "Other Thread");
    const otherChanThread = await seedThread(coA, chA2, "Other Channel");
    const otherCoThread = await seedThread(coB, chB, "Other Company");
    const [coBAgent] = await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, coB)).limit(1);

    const rAgent = await enqueueCoalescedChannelWakeup(db, {
      companyId: coA, agentId: agentB, requestedByActorType: "agent", requestedByActorId: agentA,
      channelId: chA, threadId: thread.id, messageId: "iso-agent", actionKind: "channel_assign",
    });
    const rThread = await enqueueCoalescedChannelWakeup(db, {
      companyId: coA, agentId: agentA, requestedByActorType: "agent", requestedByActorId: agentB,
      channelId: chA, threadId: otherThread.id, messageId: "iso-thread", actionKind: "channel_assign",
    });
    const rChan = await enqueueCoalescedChannelWakeup(db, {
      companyId: coA, agentId: agentA, requestedByActorType: "agent", requestedByActorId: agentB,
      channelId: chA2, threadId: otherChanThread.id, messageId: "iso-chan", actionKind: "channel_assign",
    });
    const rCo = await enqueueCoalescedChannelWakeup(db, {
      companyId: coB, agentId: coBAgent.id, requestedByActorType: "agent", requestedByActorId: null,
      channelId: chB, threadId: otherCoThread.id, messageId: "iso-co", actionKind: "channel_assign",
    });
    expect([rAgent.status, rThread.status, rChan.status, rCo.status]).toEqual(["inserted", "inserted", "inserted", "inserted"]);
  });

  it("cancels a coalesced queued wakeup cleanly via interruptThread", async () => {
    const svc = collabChannelsService(db);
    const thread = await seedThread(coA, chA, "Interrupt Coalesced");
    await svc.postMessage(coA, chA, thread.id, {
      body: "assign A", authorType: "agent", authorId: agentB, actionKind: "channel_assign", targetAgentId: agentA,
    });
    await svc.postMessage(coA, chA, thread.id, {
      body: "assign B", authorType: "agent", authorId: agentB, actionKind: "channel_assign", targetAgentId: agentA,
    });
    const before = await listThreadWakeups(coA, thread.id);
    expect(before).toHaveLength(1);
    expect(before[0].coalescedCount).toBe(1);

    const interrupted = await svc.interruptThread(coA, chA, thread.id);
    expect(interrupted.cancelledWakeups).toBe(1);
    const after = await listThreadWakeups(coA, thread.id);
    expect(after).toHaveLength(1);
    expect(after[0].status).toBe("cancelled");
    expect(after[0].error).toBe("thread_interrupted_by_operator");
  });
});
