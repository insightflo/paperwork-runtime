import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { enqueueHeartbeatWakeup, type HeartbeatEnqueueWakeupDeps } from "../services/heartbeat-enqueue-wakeup.js";
import { enrichWakeContextSnapshot } from "../services/heartbeat-wake-context.js";
import { ISSUE_RUN_START_STATUSES } from "../services/heartbeat-queue-lifecycle.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import {
  isFenceBlockingPair, isFenceHeldBy, missionFenceKey, seedCloseoutMission, sessionDb, waitForFenceLock,
  type CloseoutDb, type Seed,
} from "./mission-superseded-plan-closeout.fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping wake enqueue lock-order tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
let fakeRustDir: string | null = null;
beforeAll(async () => {
  fakeRustDir = mkdtempSync(path.join(os.tmpdir(), "p020-run-context-rust-"));
  const fakeBin = path.join(fakeRustDir, "paperwork-heartbeat-core");
  writeFileSync(fakeBin, `#!/usr/bin/env python3
import sys,json
req=json.load(sys.stdin)
def text(v):
    return v.strip() if isinstance(v,str) and v.strip() else None
def task_key():
    for obj in (req.get("contextSnapshot"),req.get("payload")):
        if isinstance(obj,dict):
            for key in ("taskKey","taskId","issueId"):
                value=text(obj.get(key))
                if value: return value
    return None
def fallback():
    obj=req.get("contextRaw")
    value=obj.get("fallbackAttempt") if isinstance(obj,dict) else None
    return value if isinstance(value,int) and value>0 else 0
agent=text(req.get("agentName"))
print(json.dumps({"readNonEmptyString":text(req.get("value")),"taskKey":task_key(),"fallbackAttempt":fallback(),"agentNameKey":agent.lower() if agent else None,"sameTaskScope":req.get("left")==req.get("right")}))
`);
  chmodSync(fakeBin, 0o755);
  vi.stubEnv("PAPERWORK_HEARTBEAT_CORE_BIN", fakeBin);
  vi.stubEnv("PAPERCLIP_HEARTBEAT_CORE_BIN", fakeBin);
  tempDb = await startEmbeddedPostgresTestDatabase("mission-terminal-wake-enqueue-lock-");
}, 60_000);
afterAll(async () => {
  await tempDb?.cleanup();
  if (fakeRustDir) rmSync(fakeRustDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function enqueueDeps(db: CloseoutDb): HeartbeatEnqueueWakeupDeps {
  const followupPromotionDeps = {
    deferredWakeContextKey: "_paperclipWakeContext",
    issueRunStartStatuses: [...ISSUE_RUN_START_STATUSES],
    enrichWakeContextSnapshot,
    resolveSessionBeforeForWakeup: async () => null,
  };
  return {
    db,
    deferredWakeContextKey: "_paperclipWakeContext",
    budgets: { getInvocationBlock: async () => null } as HeartbeatEnqueueWakeupDeps["budgets"],
    followupPromotionDeps,
    getAgent: async (agentId) => await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null),
    startNextQueuedRunForAgent: async () => null,
    recordQueueTransitionEvent: async () => {},
    resolveSessionBeforeForWakeup: async () => null,
    deferOperationsMissionIssueToMainExecutor: async () => null,
    connectCorrectionDelivery: (async () => { throw new Error("unexpected correction delivery"); }) as HeartbeatEnqueueWakeupDeps["connectCorrectionDelivery"],
  };
}

function wakeOptions(seed: Seed) {
  return {
    source: "assignment" as const,
    triggerDetail: "system" as const,
    reason: "issue_assigned",
    payload: { issueId: seed.candidateIssueId, mutation: "create" },
    contextSnapshot: { issueId: seed.candidateIssueId, missionId: seed.missionId },
    requestedByActorType: "system" as const,
    requestedByActorId: "p020-lock-order-test",
    idempotencyKey: `wake-enqueue-lock-${randomUUID()}`,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describeDb("mission terminal real wake enqueue lock order", () => {
  it("closeout can take the mission row while a real enqueue waits on the fence, then the enqueue proceeds", async () => {
    const closeoutDb = sessionDb(tempDb!.connectionString, "p020-real-closeout");
    const writerDb = sessionDb(tempDb!.connectionString, "p020-real-writer");
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const fenceKey = missionFenceKey(seed.companyId, seed.missionId);
    const closeoutHeld = deferred<null>();
    const closeoutMayLockRow = deferred<null>();
    const closeoutDone = closeoutDb.transaction(async (tx) => {
      await lockMissionTerminalFence(tx as never, seed.companyId, seed.missionId);
      closeoutHeld.resolve(null);
      await closeoutMayLockRow.promise;
      await tx.execute(sql`select set_config('statement_timeout', '1500', true)`);
      await tx.execute(sql`select id from missions where id = ${seed.missionId}::uuid for no key update`);
    });
    try {
      await closeoutHeld.promise;
      await waitForFenceLock(seed.db, fenceKey, isFenceHeldBy("p020-real-closeout"), "closeout holds the mission fence");
      const wakeKey = wakeOptions(seed);
      const writer = enqueueHeartbeatWakeup(enqueueDeps(writerDb), seed.ownerAgentId, wakeKey)
        .then((run) => run, (error) => error);
      const contention = await waitForFenceLock(seed.db, fenceKey, isFenceBlockingPair("p020-real-closeout", "p020-real-writer"),
        "real enqueue waits for the mission fence");
      expect(contention.filter((row) => !row.granted)[0]?.query).toContain("pg_advisory_xact_lock");
      closeoutMayLockRow.resolve(null);
      await closeoutDone;
      const run = await writer;
      expect(run).toMatchObject({ agentId: seed.ownerAgentId, issueId: seed.candidateIssueId, status: "queued" });
      const [wake] = await seed.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, wakeKey.idempotencyKey));
      expect(wake).toMatchObject({ status: "queued", missionId: seed.missionId });
    } finally {
      closeoutMayLockRow.resolve(null);
      await Promise.allSettled([closeoutDone]);
      await writerDb.$client.end({ timeout: 5 });
      await closeoutDb.$client.end({ timeout: 5 });
    }
  }, 15_000);
});
