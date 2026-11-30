import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, missions, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";
import { missionService } from "../services/missions.js";
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("owner unblock wake suppression", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("owner-unblock-wake-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function seedMission() {
    const companyId = randomUUID(), ownerAgentId = randomUUID(), workerAgentId = randomUUID(), missionId = randomUUID();
    const onOwnerActionCreated = vi.fn();
    await db.insert(companies).values({ id: companyId, name: "Wake suppression", issuePrefix: randomUUID(),
      requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values([
      { id: ownerAgentId, companyId, name: "Owner", status: "active" },
      { id: workerAgentId, companyId, name: "Worker", status: "active" },
    ]);
    const [mission] = await db.insert(missions).values({ id: missionId, companyId, ownerAgentId,
      title: "Wake suppression mission", status: "active" }).returning();
    const svc = missionService(db, { onOwnerActionCreated });
    return { companyId, ownerAgentId, workerAgentId, missionId, mission: mission!, svc, onOwnerActionCreated };
  }
  type World = Awaited<ReturnType<typeof seedMission>>;

  const seedTerminalSourceRun = (w: World, sourceIssueId: string, run: {
    errorCode: string | null; error?: string | null; settled?: boolean; status?: string;
  }) => db.insert(heartbeatRuns).values({ id: randomUUID(), companyId: w.companyId, agentId: w.workerAgentId,
    issueId: sourceIssueId, status: run.status ?? "failed", errorCode: run.errorCode, error: run.error ?? null,
    settledAt: run.settled === false ? null : new Date(), startedAt: new Date("2026-06-02T00:01:00.000Z"),
    finishedAt: new Date("2026-06-02T00:02:00.000Z") });

  const unblockAnchors = (w: World) => db.select().from(issues).where(and(
    eq(issues.companyId, w.companyId), eq(issues.originKind, "mission_main_executor_unblock")));

  async function seedBlockedSource(w: World) {
    return issueService(db).create(w.companyId, { assigneeAgentId: w.workerAgentId, missionId: w.missionId,
      originKind: "workflow_execution", status: "blocked", title: "Blocked source" });
  }

  it("creates the durable anchor but fires no owner wake for a rate-limited auto-recoverable source", async () => {
    const w = await seedMission();
    const source = await seedBlockedSource(w);
    await seedTerminalSourceRun(w, source.id, { errorCode: "adapter_failed", error: "HTTP 429 rate limit" });
    const anchor = await w.svc.ensureMainExecutorUnblockIssue(w.mission, source);
    expect(anchor).toEqual(expect.objectContaining({ originId: source.id, assigneeAgentId: w.ownerAgentId, status: "todo" }));
    expect(await unblockAnchors(w)).toEqual([expect.objectContaining({ id: anchor.id })]);
    expect(w.onOwnerActionCreated).not.toHaveBeenCalled();
  });

  it("still wakes the owner when creating an anchor while source settlement is pending", async () => {
    const w = await seedMission();
    const source = await seedBlockedSource(w);
    await seedTerminalSourceRun(w, source.id, { errorCode: null, settled: false });
    const anchor = await w.svc.ensureMainExecutorUnblockIssue(w.mission, source);
    expect(anchor).toEqual(expect.objectContaining({ originId: source.id, assigneeAgentId: w.ownerAgentId, status: "todo" }));
    expect(w.onOwnerActionCreated).toHaveBeenCalledTimes(1);
    expect(w.onOwnerActionCreated).toHaveBeenCalledWith(expect.objectContaining({
      issue: expect.objectContaining({ id: anchor.id }), sourceIssue: expect.objectContaining({ id: source.id }),
      reason: "mission_unblock_action_created",
    }));
  });

  it("still wakes the owner when creating an anchor for a non-auto-recoverable source", async () => {
    const w = await seedMission();
    const source = await seedBlockedSource(w);
    await seedTerminalSourceRun(w, source.id, { errorCode: "commandcode_permission_denied" });
    const anchor = await w.svc.ensureMainExecutorUnblockIssue(w.mission, source);
    expect(w.onOwnerActionCreated).toHaveBeenCalledTimes(1);
    expect(w.onOwnerActionCreated).toHaveBeenCalledWith(expect.objectContaining({
      issue: expect.objectContaining({ id: anchor.id }), sourceIssue: expect.objectContaining({ id: source.id }),
      reason: "mission_unblock_action_created",
    }));
  });

  async function seedStalledOwnerAction(sourceRun: { errorCode: string | null; error?: string | null; settled?: boolean }) {
    const w = await seedMission();
    await w.svc.ensureMissionExecutionPlan({ companyId: w.companyId, missionId: w.missionId,
      sourceHints: { workflowName: "Wake suppression workflow" } });
    const source = await issueService(db).create(w.companyId, { assigneeAgentId: w.workerAgentId, missionId: w.missionId,
      originKind: "workflow_execution", status: "todo", title: "Stale source" });
    const anchor = await issueService(db).create(w.companyId, { assigneeAgentId: null, missionId: w.missionId,
      originKind: "mission_main_executor_unblock", originId: source.id, status: "todo", title: "Existing owner action" });
    const staleAt = new Date("2026-06-02T00:00:00.000Z");
    await db.update(issues).set({ createdAt: staleAt, updatedAt: staleAt }).where(inArray(issues.id, [source.id, anchor.id]));
    await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId: w.companyId, agentId: w.ownerAgentId,
      issueId: anchor.id, status: "failed", errorCode: "process_lost", error: "owner action process lost",
      settledAt: new Date("2026-06-02T00:03:00.000Z"), startedAt: new Date("2026-06-02T00:01:00.000Z"),
      finishedAt: new Date("2026-06-02T00:02:00.000Z") });
    await seedTerminalSourceRun(w, source.id, sourceRun);
    return { ...w, source, anchor };
  }

  const runStalledSweep = (w: Awaited<ReturnType<typeof seedStalledOwnerAction>>) =>
    w.svc.runActiveMissionOwnerSupervision({ companyId: w.companyId, staleAfterMinutes: 1,
      now: new Date("2026-06-02T00:10:00.000Z") });

  it("skips the stalled owner-action re-wake when the source cause is auto-recoverable", async () => {
    const w = await seedStalledOwnerAction({ errorCode: "adapter_failed", error: "HTTP 429 rate limit" });
    const result = await runStalledSweep(w);
    expect(result.missions.find((row) => row.missionId === w.missionId)?.findings).toEqual(expect.arrayContaining([
      expect.stringContaining("owner_action_stalled_after_failed_run"),
    ]));
    expect(await unblockAnchors(w)).toEqual([expect.objectContaining({ id: w.anchor.id })]);
    expect(w.onOwnerActionCreated).not.toHaveBeenCalled();
  });

  it("keeps the stalled owner-action re-wake while source settlement is pending", async () => {
    const w = await seedStalledOwnerAction({ errorCode: null, settled: false });
    await runStalledSweep(w);
    expect(w.onOwnerActionCreated).toHaveBeenCalledTimes(1);
    expect(w.onOwnerActionCreated).toHaveBeenCalledWith(expect.objectContaining({
      issue: expect.objectContaining({ id: w.anchor.id }), sourceIssue: expect.objectContaining({ id: w.source.id }),
      reason: "mission_unblock_action_stalled",
    }));
  });

  it("keeps the stalled owner-action re-wake for a real blocked non-auto-recoverable cause", async () => {
    const w = await seedStalledOwnerAction({ errorCode: "commandcode_permission_denied" });
    await runStalledSweep(w);
    expect(w.onOwnerActionCreated).toHaveBeenCalledTimes(1);
    expect(w.onOwnerActionCreated).toHaveBeenCalledWith(expect.objectContaining({
      issue: expect.objectContaining({ id: w.anchor.id }), sourceIssue: expect.objectContaining({ id: w.source.id }),
      reason: "mission_unblock_action_stalled",
    }));
  });
});
