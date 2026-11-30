// P0-20 round 2: the owner-human renewal producer transactions (owner-unblock-anchor is the
// exercised path; tool-recovery-card shares the same fence-at-entry contract) must serialize
// on the shared per-mission terminal fence BEFORE the mission row lock, so a renewal racing
// closeout waits at the advisory fence and is then rejected by the in-transaction terminal
// revalidation instead of writing operator-visible state for a terminal mission.
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, missions, operatorDecisions, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { unblockWorld, anchors } from "./helpers/unblock-nesting-fixture.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import {
  hasAdvisoryContention, holdsAdvisoryLock, waitForAdvisoryRows,
} from "./mission-superseded-plan-closeout.fixture.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("p020-renewal-fence-");
  db = createDb(temp.connectionString);
}, 60000);
afterAll(async () => { await db?.$client.end(); await temp?.cleanup(); });

const owner = (w: Awaited<ReturnType<typeof unblockWorld>>, connection = db) =>
  createOwnerActions({ db: connection, deps: {} }).ensureMainExecutorUnblockIssue(w.mission, w.source);

/** Closeout lock-contract harness: holds the real mission fence and commits the terminal write. */
async function holdMissionTerminalCommit(conn: ReturnType<typeof createDb>, companyId: string, missionId: string) {
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const isHeld = new Promise<void>((resolve) => { held = resolve; });
  const done = conn.transaction(async (tx) => {
    await lockMissionTerminalFence(tx, companyId, missionId);
    await tx.update(missions).set({ status: "completed", updatedAt: new Date() })
      .where(and(eq(missions.companyId, companyId), eq(missions.id, missionId)));
    held();
    await gate;
  });
  return { isHeld, release, done };
}

describe("mission terminal owner-human renewal fence", () => {
  it("rejects the renewal-producing path on a terminal mission with the stable error code", async () => {
    const w = await unblockWorld(db);
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, w.missionId));
    await expect(owner(w)).rejects.toMatchObject({ status: 409, details: { reason: "owner_unblock_anchor_changed" } });
    expect(await anchors(db, w)).toHaveLength(0);
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId))).toHaveLength(0);
  });

  it("blocks at the mission fence behind a terminal commit, then rejects without writes", async () => {
    const w = await unblockWorld(db);
    const harnessDb = createDb(temp.connectionString);
    const writerDb = createDb(temp.connectionString);
    try {
      const harness = await holdMissionTerminalCommit(harnessDb, w.companyId, w.missionId);
      await harness.isHeld;
      await waitForAdvisoryRows(db, holdsAdvisoryLock, "terminal commit holds the mission fence");
      const write = owner(w, writerDb as never).then(() => "created", (error) => error);
      const contention = await waitForAdvisoryRows(db, hasAdvisoryContention,
        "renewal producer waits for the mission fence");
      expect(new Set(contention.map((row) => row.pid)).size).toBeGreaterThan(1);
      harness.release();
      await harness.done;
      expect(await write).toMatchObject({ status: 409, details: { reason: "owner_unblock_anchor_changed" } });
      expect(await anchors(db, w)).toHaveLength(0);
      expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId))).toHaveLength(0);
      expect((await db.select().from(missions).where(eq(missions.id, w.missionId)))[0].status).toBe("completed");
    } finally {
      await harnessDb.$client.end({ timeout: 5 });
      await writerDb.$client.end({ timeout: 5 });
    }
  });

  it("creates the anchor exactly once across a retried call on an active mission", async () => {
    const w = await unblockWorld(db);
    const first = await owner(w);
    const retry = await owner(w);
    expect(retry.id).toBe(first.id);
    expect(await anchors(db, w)).toHaveLength(1);
    const anchorRows = await db.select().from(issues).where(and(
      eq(issues.companyId, w.companyId), eq(issues.originKind, "mission_main_executor_unblock")));
    expect(anchorRows).toHaveLength(1);
  });
});
