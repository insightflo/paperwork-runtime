// server/src/__tests__/heartbeat-run-start-status.test.ts
//
// [S1-19] 런 시작의 agents.status='running' 쓰기(heartbeat.ts executeRun)가 셋업 중
//   커밋된 pause/terminate 를 덮어써지 않는지(B, C) 실제 PG 로 검증한다. 통상 기동
//   (D-시작)은 오늘대로 running 마킹 + agent.status live event 1회다.
//   순서 확정 훅: prepareInstructionInjection 은 claim 의 getAgent 뒤·런 시작 UPDATE
//   전에 항상 await 되므로, 이 mock 안에서 pause/terminate 를 커밋한다(row lock·sleep 없음).
//   어댑터 stub 호출 사실이 실행이 UPDATE 지점을 지나갔음을 증명한다(계획 3항: 런 진행은
//   오늘대로 유지).
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { LiveEvent } from "@paperwork/shared";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, instanceSettings, type Db } from "@paperwork/db";
import { agentService } from "../services/agents.js";
import { heartbeatService } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { registerLiveEventTransport } from "../services/live-events.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", async original => ({
  ...await original<typeof import("../adapters/index.js")>(),
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
}));
const injection = vi.hoisted(() => ({ onPrepare: null as null | (() => Promise<void>) }));
vi.mock("../services/instruction-injection-ledger.js", async original => {
  const actual = await original<typeof import("../services/instruction-injection-ledger.js")>();
  return {
    ...actual,
    prepareInstructionInjection: async (input: Parameters<typeof actual.prepareInstructionInjection>[0]) => {
      if (injection.onPrepare) await injection.onPrepare();
      return actual.prepareInstructionInjection(input);
    },
  };
});

const completed = {
  exitCode: 0, signal: null, timedOut: false, usage: null,
  provider: "test", model: "test", resultJson: null, runtimeServices: [],
};
const published: LiveEvent[] = [];
const detachTransport = registerLiveEventTransport(event => published.push(event));

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let root: string;
const agentIds = new Set<string>();

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("heartbeat-run-start-status-");
  db = createDb(temp.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "heartbeat-run-start-status-"));
  vi.stubEnv("PAPERCLIP_STORAGE_PROVIDER", "local_disk");
  vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(root, "storage"));
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "11".repeat(32));
  await db.insert(instanceSettings).values({
    singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false },
  });
}, 60_000);
beforeEach(() => { adapter.mockReset().mockResolvedValue(completed); published.length = 0; });
afterEach(async () => {
  injection.onPrepare = null;
  if (agentIds.size) await db.update(agents).set({ status: "paused" }).where(inArray(agents.id, [...agentIds]));
  await waitForHeartbeatExecutionsToDrain(db);
  agentIds.clear();
}, 60_000);
afterAll(async () => {
  detachTransport();
  if (db) { await waitForHeartbeatExecutionsToDrain(db); await db.$client.end({ timeout: 5 }); }
  await temp?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
}, 60_000);

type World = { companyId: string; agentId: string };
async function world(status = "idle"): Promise<World> {
  const companyId = randomUUID(), agentId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Run start", issuePrefix: randomUUID() });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Worker", status, adapterType: "codex_local",
    adapterConfig: { cwd: root, promptTemplate: "Run start status test" },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
  });
  agentIds.add(agentId);
  return { companyId, agentId };
}
async function queuedRun(w: World) {
  const id = randomUUID(), wakeId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: wakeId, companyId: w.companyId, agentId: w.agentId, source: "assignment",
    triggerDetail: "system", reason: "issue_assigned", status: "queued", runId: id, payload: {},
  });
  await db.insert(heartbeatRuns).values({
    id, companyId: w.companyId, agentId: w.agentId, wakeupRequestId: wakeId,
    invocationSource: "assignment", triggerDetail: "system", status: "queued",
    startedAt: null, contextSnapshot: {},
  });
  return id;
}
const readAgent = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;
const agentStatusEvents = (agentId: string) => published
  .filter(event => event.type === "agent.status" && event.payload?.agentId === agentId);

// B: 셋업 중(claim 이후, 런 시작 UPDATE 이전) 커밋된 pause 는 상태를 유지한다. 런 자체는
//   오늘대로 계속 진행(어댑터 1회 호출)되며 agent.status live event 는 없다.
it("a pause committed during run setup keeps the paused status and emits no agent.status event", async () => {
  const w = await world("idle");
  await queuedRun(w);
  injection.onPrepare = async () => { await agentService(db).pause(w.agentId, "manual"); };
  await heartbeatService(db).resumeQueuedRuns(w.agentId);
  await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  await waitForHeartbeatExecutionsToDrain(db);
  const saved = await readAgent(w.agentId);
  expect(saved.status).toBe("paused");
  expect(saved.pauseReason).toBe("manual");
  expect(saved.pausedAt).toEqual(expect.any(Date));
  expect(saved.lastHeartbeatAt).toBeNull();
  expect(agentStatusEvents(w.agentId)).toHaveLength(0);
}, 30_000);

// C: 같은 경로의 terminate 도 유지된다.
it("a termination committed during run setup keeps the terminated status and emits no agent.status event", async () => {
  const w = await world("idle");
  await queuedRun(w);
  injection.onPrepare = async () => { await agentService(db).terminate(w.agentId); };
  await heartbeatService(db).resumeQueuedRuns(w.agentId);
  await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  await waitForHeartbeatExecutionsToDrain(db);
  const saved = await readAgent(w.agentId);
  expect(saved.status).toBe("terminated");
  expect(saved.lastHeartbeatAt).toBeNull();
  expect(agentStatusEvents(w.agentId)).toHaveLength(0);
}, 30_000);

// D(시작): 통상 기동은 오늘대로 running 마킹 + agent.status live event 1회, 종료 후 idle 정착.
//   실행은 정확히 1회(어댑터 1회 호출). 종료 시점의 "쓰기마다 이벤트 1회" 계약은 finalize
//   테스트가 직접 고정한다 — executeRun 은 정착(heartbeat.ts)과 청소(finishPauseExecution)
//   두 finalize 호출지점을 갖는 오늘 동작이라 여기서 종료 이벤트 총수를 1로 단정하지 않는다.
it("an ordinary start still marks the agent running once and settles back to idle", async () => {
  const w = await world("idle");
  await queuedRun(w);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  adapter.mockImplementation(async () => { await held; return completed; });
  try {
    await heartbeatService(db).resumeQueuedRuns(w.agentId);
    await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect((await readAgent(w.agentId)).status).toBe("running");
    const started = agentStatusEvents(w.agentId);
    expect(started).toHaveLength(1);
    expect(started[0]!.payload).toMatchObject({ agentId: w.agentId, status: "running", outcome: "running" });
  } finally {
    release();
  }
  await waitForHeartbeatExecutionsToDrain(db);
  expect(adapter).toHaveBeenCalledTimes(1);
  expect((await readAgent(w.agentId)).status).toBe("idle");
  const events = agentStatusEvents(w.agentId);
  expect(events.filter(e => (e.payload as { status?: string }).status === "running")).toHaveLength(1);
  expect(events.at(-1)!.payload).toMatchObject({ agentId: w.agentId, status: "idle", outcome: "succeeded" });
}, 30_000);
