// P0-20 round 2: the QA-rebind direct card insert must take the shared per-mission terminal
// fence inside its write transaction, reject new cards on terminal missions with the shared
// stable code, and still replay the stored row for an already-applied request key.
// The seed is synthetic but exercises the real ensureQaRebindCard production path to the insert.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, missions, operatorDecisions, workflowDefinitions,
  workflowQaRebindClaims, workflowRuns, workflowStepRuns,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { ensureQaRebindCard } from "../services/workflow/qa-rebind-card.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import { hashStructuredValue } from "../services/issue-execution-cards/hash.js";
import {
  isFenceBlockingPair, isFenceHeldBy, missionFenceKey, sessionDb, waitForFenceLock,
} from "./mission-superseded-plan-closeout.fixture.js";

const COMMIT_SESSION = "p020-qarebind-terminal-commit";
const WRITER_SESSION = "p020-qarebind-writer";

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("p020-qarebind-fence-");
  db = createDb(temp.connectionString);
}, 60000);
afterAll(async () => { await db?.$client.end(); await temp?.cleanup(); });

async function seedCandidate() {
  const companyId = randomUUID(), missionId = randomUUID(), agentId = randomUUID();
  const workflowId = randomUUID(), runId = randomUUID(), stepRunId = randomUUID();
  const requestId = `${runId}:consume:1`;
  await db.insert(companies).values({ id: companyId, name: "Rebind Co", issuePrefix: `R${companyId.slice(0, 5)}` });
  await db.insert(agents).values({ id: agentId, companyId, name: "Owner" });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Rebind mission", status: "active" });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "wf", stepsJson: [] });
  await db.insert(workflowRuns).values({ id: runId, workflowId, companyId, missionId, status: "failed", triggeredBy: "test" });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: runId, stepId: "consume", status: "failed",
    executionGeneration: 1, lastDispatchRequestId: requestId, metadata: {} });
  const bundleDigest = hashStructuredValue({ schemaVersion: "workflow.qa-rebind-evidence-gap.v1",
    consumerStepRunId: stepRunId, requestId });
  const [candidate] = await db.insert(workflowQaRebindClaims).values({ companyId, workflowRunId: runId,
    consumerStepRunId: stepRunId, consumerStepId: "consume", bundleDigest, status: "card_required",
    authorityVersion: 0, executionGeneration: 1, requestId }).returning();
  return { companyId, missionId, runId, stepRunId, candidate };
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

describe("mission terminal QA-rebind card fence", () => {
  it("rejects card creation on a terminal mission with the shared stable error code", async () => {
    const f = await seedCandidate();
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, f.missionId));
    await expect(ensureQaRebindCard(db, f.companyId, f.candidate.id))
      .rejects.toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
    expect(await cards(f.companyId)).toHaveLength(0);
  });

  it("blocks at the mission fence behind a terminal commit, then rejects", async () => {
    const f = await seedCandidate();
    const harnessDb = sessionDb(temp.connectionString, COMMIT_SESSION);
    const writerDb = sessionDb(temp.connectionString, WRITER_SESSION);
    const fenceKey = missionFenceKey(f.companyId, f.missionId);
    try {
      const harness = await holdMissionTerminalCommit(harnessDb, f.companyId, f.missionId);
      await harness.isHeld;
      await waitForFenceLock(db, fenceKey, isFenceHeldBy(COMMIT_SESSION), "terminal commit holds the mission fence");
      const write = ensureQaRebindCard(writerDb as never, f.companyId, f.candidate.id)
        .then(() => "created", (error) => error);
      const contention = await waitForFenceLock(db, fenceKey, isFenceBlockingPair(COMMIT_SESSION, WRITER_SESSION),
        "qa-rebind writer waits for the mission fence");
      expect(contention.filter((row) => !row.granted)[0]?.query).toContain("pg_advisory_xact_lock");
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

  it("replays the stored card on a terminal mission without a new write", async () => {
    const f = await seedCandidate();
    const first = await ensureQaRebindCard(db, f.companyId, f.candidate.id);
    expect(first?.replayed).toBe(false);
    const before = await cards(f.companyId);
    expect(before).toHaveLength(1);
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, f.missionId));
    const replay = await ensureQaRebindCard(db, f.companyId, f.candidate.id);
    expect(replay?.replayed).toBe(true);
    expect(replay?.decision.id).toBe(before[0].id);
    expect(await cards(f.companyId)).toEqual(before);
  });
});
