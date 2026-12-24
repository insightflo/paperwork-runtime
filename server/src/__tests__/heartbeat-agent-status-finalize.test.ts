// server/src/__tests__/heartbeat-agent-status-finalize.test.ts
//
// [S1-19] finalizeAgentStatus 의 read→count→UPDATE 사이에 커밋된 pause 가 정착 쓰기에
//   덮어써지지 않는지(A), 보존된 pause 의 resume 정착(E), 통상 정착의 idle/error +
//   live event 정확히 1회(D-끝)를 실제 PG 로 검증한다. 읽기와 쓰기의 순서는
//   createHeartbeatAgentStatusFinalize 의 getAgent 의존성 훅(행을 읽은 뒤 pause 커밋)으로
//   확정한다 — sleep 이나 agents 행 lock 없이.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, instanceSettings, type Db } from "@paperwork/db";
import { agentService } from "../services/agents.js";
import { createHeartbeatAgentStatusFinalize } from "../services/heartbeat-agent-status-finalize.js";
import { publishLiveEvent } from "../services/live-events.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("heartbeat-agent-status-finalize-");
  db = createDb(temp.connectionString);
  await db.insert(instanceSettings).values({
    singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false },
  });
}, 60_000);
beforeEach(() => { vi.mocked(publishLiveEvent).mockClear(); });
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
}, 60_000);

type World = { companyId: string; agentId: string };
async function world(status = "running"): Promise<World> {
  const companyId = randomUUID(), agentId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Finalize", issuePrefix: randomUUID() });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Worker", status,
    adapterType: "codex_local", adapterConfig: {},
  });
  return { companyId, agentId };
}
const readAgent = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;

/** 실제 heartbeatService 클로저와 같은 deps 계약으로 finalize 를 만든다. onAfterRead 훅은
 *   getAgent 가 행을 읽은 뒤(count/UPDATE 이전)에 pause 를 커밋해 경합 순서를 확정한다. */
function buildFinalize(onAfterRead?: (agentId: string) => Promise<void>) {
  return createHeartbeatAgentStatusFinalize({
    db,
    retryEnqueueDeps: {
      db,
      resolveSessionBeforeForWakeup: async () => null,
      appendRunEvent: async () => {},
    },
    getAgent: async (agentId) => {
      const row = (await db.select().from(agents).where(eq(agents.id, agentId)))[0] ?? null;
      if (onAfterRead) await onAfterRead(agentId);
      return row;
    },
    appendRunEvent: async () => {},
  });
}
const agentStatusEvents = (agentId: string) => vi.mocked(publishLiveEvent).mock.calls
  .filter(([event]) => event.type === "agent.status" && event.payload?.agentId === agentId);

// A: 읽기와 UPDATE 사이에 커밋된 pause 는 status/pauseReason/pausedAt 그대로, live event 없음.
it.each(["succeeded", "failed"] as const)(
  "keeps a pause committed between the read and the update when the run %s",
  async (outcome) => {
    const w = await world("running");
    const finalize = buildFinalize(async (agentId) => { await agentService(db).pause(agentId, "manual"); });
    await finalize.finalizeAgentStatus(w.agentId, outcome);
    const saved = await readAgent(w.agentId);
    expect(saved.status).toBe("paused");
    expect(saved.pauseReason).toBe("manual");
    expect(saved.pausedAt).toEqual(expect.any(Date));
    expect(saved.lastHeartbeatAt).toBeNull();
    expect(agentStatusEvents(w.agentId)).toHaveLength(0);
  }, 30_000);

// E: A에서 보존된 pause 는 기존 resume 규칙 그대로 정착한다 — 점유 run 이 없으면 idle.
it("resume after a preserved pause settles to idle when no run occupies the agent", async () => {
  const w = await world("running");
  const finalize = buildFinalize(async (agentId) => { await agentService(db).pause(agentId, "manual"); });
  await finalize.finalizeAgentStatus(w.agentId, "succeeded");
  expect((await readAgent(w.agentId)).status).toBe("paused");
  const resumed = await agentService(db).resume(w.agentId);
  expect(resumed?.status).toBe("idle");
  const saved = await readAgent(w.agentId);
  expect(saved.pauseReason).toBeNull();
  expect(saved.pausedAt).toBeNull();
}, 30_000);

// E(나머지 분기): lifecycle-active run 이 슬롯을 점유 중이면 resume 은 running 으로 정착.
it("resume after a preserved pause settles to running while a run still occupies the slot", async () => {
  const w = await world("running");
  await db.insert(heartbeatRuns).values({
    id: randomUUID(), companyId: w.companyId, agentId: w.agentId,
    invocationSource: "on_demand", status: "running", startedAt: new Date(),
  });
  const finalize = buildFinalize(async (agentId) => { await agentService(db).pause(agentId, "manual"); });
  await finalize.finalizeAgentStatus(w.agentId, "succeeded");
  expect((await readAgent(w.agentId)).status).toBe("paused");
  const resumed = await agentService(db).resume(w.agentId);
  expect(resumed?.status).toBe("running");
}, 30_000);

// D(끝): 통상 정착은 오늘대로 idle/error 로 재분류하고 live event 는 정확히 1번.
it.each(["succeeded", "failed"] as const)(
  "an ordinary %s settlement still reclassifies the agent once",
  async (outcome) => {
    const w = await world("running");
    await buildFinalize().finalizeAgentStatus(w.agentId, outcome);
    const expected = outcome === "succeeded" ? "idle" : "error";
    const saved = await readAgent(w.agentId);
    expect(saved.status).toBe(expected);
    expect(saved.lastHeartbeatAt).toEqual(expect.any(Date));
    const events = agentStatusEvents(w.agentId);
    expect(events).toHaveLength(1);
    expect(events[0]![0].payload).toMatchObject({ agentId: w.agentId, status: expected, outcome });
  }, 30_000);
