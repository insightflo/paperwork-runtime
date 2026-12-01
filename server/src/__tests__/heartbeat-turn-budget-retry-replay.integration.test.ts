import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, agentWakeupRequests, agents, companies, heartbeatRuns, issues, missions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { handleTurnBudgetFailureRetry } from "../services/heartbeat-turn-budget-retry.js";
import { TURN_BUDGET_CONTINUATION_ADMISSION_KEY } from "../services/heartbeat-retry-context.js";
import { parseObject } from "../adapters/utils.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

async function writeSessionFile(messageCount: number) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-tb-replay-"));
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, [
    JSON.stringify({ type: "session", id: "s1" }),
    ...Array.from({ length: messageCount }, (_, i) => JSON.stringify({ type: "message", id: `m${i}`, role: "user" })),
  ].join("\n"), "utf8");
  return { dir, file };
}

async function seedParentRun(db: Db, sessionFile: string) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Replay Co", issuePrefix: `RP${companyId.slice(0, 3)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Replay Agent", role: "engineer", status: "active",
    adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Replay mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "Replay issue", status: "todo",
    assigneeAgentId: agentId, identifier: `RP-${companyId.slice(0, 3)}`,
  });
  const runId = randomUUID();
  await db.insert(heartbeatRuns).values({
    id: runId, companyId, agentId, issueId,
    invocationSource: "automation", triggerDetail: "system", status: "failed",
    errorCode: "turn_budget_exceeded", sessionIdAfter: sessionFile,
    contextSnapshot: { issueId, missionId },
  });
  const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0]!);
  const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0]!);
  return { companyId, agentId, missionId, issueId, runId, run, agent };
}

function makeDeps(db: Db, appendRunEventImpl?: (event: unknown) => Promise<unknown>) {
  return {
    db,
    resolveSessionBeforeForWakeup: async () => null,
    appendRunEvent: async () => undefined,
  };
}

function checkpointFor(sessionFile: string) {
  return {
    version: 1 as const, adapterType: "pi_local", sessionId: sessionFile,
    sessionParams: { sessionId: sessionFile, cwd: "/tmp" }, displayId: sessionFile, cwd: "/tmp",
  };
}

async function childRunsOf(db: Db, parentRunId: string) {
  return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, parentRunId));
}

function admissionOf(run: { contextSnapshot: unknown }) {
  return parseObject(parseObject(run.contextSnapshot)[TURN_BUDGET_CONTINUATION_ADMISSION_KEY]);
}

describeEmbeddedPostgres("turn-budget continuation disposition replay authority", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-tb-replay-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    await tempDb?.cleanup();
  });

  function handlerInput(seeded: Awaited<ReturnType<typeof seedParentRun>>, sessionFile: string, appendRunEvent?: (event: unknown) => Promise<unknown>) {
    return {
      deps: makeDeps(db),
      run: seeded.run,
      agent: seeded.agent,
      errorCode: "turn_budget_exceeded",
      errorMessage: "turn budget exhausted",
      exitCode: 1,
      overload: false,
      checkpoint: checkpointFor(sessionFile),
      appendRunEvent: appendRunEvent ?? (async () => undefined),
    };
  }

  it("reuses the committed continuation on re-entry instead of minting a second run", async () => {
    const { dir, file } = await writeSessionFile(2);
    tempDirs.push(dir);
    const seeded = await seedParentRun(db, file);
    const first = await handleTurnBudgetFailureRetry(handlerInput(seeded, file));
    expect(first.continuationQueued).toBe(true);
    const second = await handleTurnBudgetFailureRetry(handlerInput(seeded, file));
    expect(second.continuationQueued).toBe(true);
    const children = await childRunsOf(db, seeded.runId);
    expect(children.length).toBe(1);
    const wakes = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.runId, children[0]!.id));
    expect(wakes.length).toBe(1);
  });

  it("persists the admitted disposition with the child identity on the parent run", async () => {
    const { dir, file } = await writeSessionFile(2);
    tempDirs.push(dir);
    const seeded = await seedParentRun(db, file);
    await handleTurnBudgetFailureRetry(handlerInput(seeded, file));
    const children = await childRunsOf(db, seeded.runId);
    expect(children.length).toBe(1);
    const parent = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId)).then((rows) => rows[0]!);
    const admission = admissionOf(parent);
    expect(admission.outcome).toBe("admitted");
    expect(admission.childRunId).toBe(children[0]!.id);
  });

  it("keeps a blocked disposition durable when diagnostics fail and re-entry does not mint", async () => {
    const { dir, file } = await writeSessionFile(2);
    tempDirs.push(dir);
    const seeded = await seedParentRun(db, file);
    const failingAppend = async () => { throw new Error("event sink down"); };
    const input = handlerInput(seeded, file, failingAppend);
    const blocked = await handleTurnBudgetFailureRetry({ ...input, checkpoint: null });
    expect(blocked.continuationQueued).toBe(false);
    const parent = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId)).then((rows) => rows[0]!);
    expect(admissionOf(parent).outcome).toBe("blocked");
    const reentry = await handleTurnBudgetFailureRetry(handlerInput(seeded, file));
    expect(reentry.continuationQueued).toBe(false);
    expect((await childRunsOf(db, seeded.runId)).length).toBe(0);
  });

  it("mints exactly one continuation across concurrent duplicate invocations", async () => {
    const { dir, file } = await writeSessionFile(2);
    tempDirs.push(dir);
    const seeded = await seedParentRun(db, file);
    await Promise.all([
      handleTurnBudgetFailureRetry(handlerInput(seeded, file)),
      handleTurnBudgetFailureRetry(handlerInput(seeded, file)),
    ]);
    expect((await childRunsOf(db, seeded.runId)).length).toBe(1);
  });

  it("propagates enqueue failure without an orphan admitted disposition or child run", async () => {
    const { dir, file } = await writeSessionFile(2);
    tempDirs.push(dir);
    const seeded = await seedParentRun(db, file);
    await db.update(agents).set({ status: "archived" }).where(eq(agents.id, seeded.agentId));
    await expect(handleTurnBudgetFailureRetry(handlerInput(seeded, file))).rejects.toMatchObject({
      code: "heartbeat_agent_not_invokable",
    });
    expect((await childRunsOf(db, seeded.runId)).length).toBe(0);
    const parent = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId)).then((rows) => rows[0]!);
    expect(admissionOf(parent).outcome).toBeUndefined();
  });


  it("serializes adversarial blocked and admitted arrivals without a second continuation", async () => {
    const { dir, file } = await writeSessionFile(2);
    tempDirs.push(dir);
    const seeded = await seedParentRun(db, file);
    const admittedInput = handlerInput(seeded, file);
    const blockedInput = { ...handlerInput(seeded, file), checkpoint: null };
    const results = await Promise.all([
      handleTurnBudgetFailureRetry(admittedInput),
      handleTurnBudgetFailureRetry(blockedInput),
    ]);
    const parent = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId)).then((rows) => rows[0]!);
    const outcome = admissionOf(parent).outcome;
    expect(["admitted", "blocked"]).toContain(outcome);
    const children = await childRunsOf(db, seeded.runId);
    expect(children.length).toBe(outcome === "admitted" ? 1 : 0);
    expect(results.some((result) => result.continuationQueued)).toBe(outcome === "admitted");
  });

});
