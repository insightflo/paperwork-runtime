// P0-20 round 2: the missing-evidence exception card insert must take the shared per-mission
// terminal fence inside its write transaction, reject new cards on terminal missions with the
// shared stable code, and still replay an already-applied request key without a new write.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues, missions, operatorDecisions } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertMissingEvidenceOperatorCard } from "../services/missions/missing-evidence-card.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import {
  hasAdvisoryContention, holdsAdvisoryLock, waitForAdvisoryRows,
} from "./mission-superseded-plan-closeout.fixture.js";

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("p020-missev-fence-");
  db = createDb(temp.connectionString);
}, 60000);
afterAll(async () => { await db?.$client.end(); await temp?.cleanup(); });

async function seedIssue() {
  const companyId = randomUUID(), missionId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "MissEv Co", issuePrefix: `M${companyId.slice(0, 5)}` });
  await db.insert(agents).values({ id: agentId, companyId, name: "Writer" });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Mission", status: "active" });
  await db.insert(issues).values({ id: issueId, companyId, missionId, title: "Evidence issue", status: "in_progress",
    assigneeAgentId: agentId });
  return { companyId, missionId, agentId, issueId,
    entry: { companyId, issueId, agentId, missionId, attempt: 3, requiredAction: "Register the required work product." } };
}

const cards = (companyId: string) => db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));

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

describe("mission terminal missing-evidence card fence", () => {
  it("rejects card creation on a terminal mission with the shared stable error code", async () => {
    const f = await seedIssue();
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, f.missionId));
    await expect(insertMissingEvidenceOperatorCard(db, f.entry))
      .rejects.toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
    expect(await cards(f.companyId)).toHaveLength(0);
  });

  it("blocks at the mission fence behind a terminal commit, then rejects", async () => {
    const f = await seedIssue();
    const harnessDb = createDb(temp.connectionString);
    const writerDb = createDb(temp.connectionString);
    try {
      const harness = await holdMissionTerminalCommit(harnessDb, f.companyId, f.missionId);
      await harness.isHeld;
      await waitForAdvisoryRows(db, holdsAdvisoryLock, "terminal commit holds the mission fence");
      const write = insertMissingEvidenceOperatorCard(writerDb as never, f.entry)
        .then(() => "inserted", (error) => error);
      const contention = await waitForAdvisoryRows(db, hasAdvisoryContention,
        "missing-evidence writer waits for the mission fence");
      expect(new Set(contention.map((row) => row.pid)).size).toBeGreaterThan(1);
      harness.release();
      await harness.done;
      expect(await write).toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
      expect(await cards(f.companyId)).toHaveLength(0);
      expect((await db.select().from(missions).where(eq(missions.id, f.missionId)))[0].status).toBe("completed");
    } finally {
      await harnessDb.$client.end({ timeout: 5 });
      await writerDb.$client.end({ timeout: 5 });
    }
  });

  it("replays the applied request key on a terminal mission without a new write", async () => {
    const f = await seedIssue();
    expect(await insertMissingEvidenceOperatorCard(db, f.entry)).toBe("inserted");
    const before = await cards(f.companyId);
    expect(before).toHaveLength(1);
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, f.missionId));
    expect(await insertMissingEvidenceOperatorCard(db, f.entry)).toBe("replayed");
    expect(await cards(f.companyId)).toEqual(before);
  });
});
