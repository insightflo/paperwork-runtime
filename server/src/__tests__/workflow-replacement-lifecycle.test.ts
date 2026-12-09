import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, approvals, activityLog, companies, workflowDefinitions, workflowRuns, workflowRecoveryAuthorities, workflowRunDefinitions } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedReplacement } from "./helpers/replacement-scenario.js";
import * as lifecycle from "../services/workflow/replacement-approval.js";
import { admitReplacement } from "../services/workflow/replacement-admission.js";
import { approvalService } from "../services/approvals.js";
import { workflowService } from "../services/workflow/engine.js";

describe("replacement board lifecycle", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: ReturnType<typeof createDb>;
  const roots: string[] = [];
  beforeAll(async () => { temp = await startEmbeddedPostgresTestDatabase("replacement-lifecycle-"); db = createDb(temp.connectionString); }, 60_000);
  afterAll(async () => { await db.$client.end(); await temp.cleanup(); roots.forEach(r => rmSync(r, { recursive: true, force: true })); });
  async function seed() { const s = await seedReplacement(db, false); roots.push(s.tempRoot); return s; }
  async function row(id: string) { return (await db.select().from(approvals).where(eq(approvals.id, id)))[0]; }
  it("proposes only the approved contract, requests revision and resubmits before approval", async () => {
    const s = await seed();
    expect(s.proposal.payload).not.toHaveProperty("userFixDigest");
    expect(s.proposal.payload).not.toHaveProperty("approvedBaseHash");
    expect(s.proposal.payload).not.toHaveProperty("priorIntentKey");
    await lifecycle.resolveReplacement(db, s.companyId, s.proposal.id, s.board, "revision_requested", { decisionNote: "Fix inputs" });
    expect((await row(s.proposal.id)).status).toBe("revision_requested");
    await expect(lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board)).rejects.toThrow("replacement_approval_stale");
    const revised = await lifecycle.resubmitReplacement(db, s.companyId, s.proposal.id, s.board, { metadata: { note: "reviewed" } });
    expect(revised).toMatchObject({ status: "pending", decidedByUserId: null });
    expect(revised.payload).toMatchObject({ metadata: { note: "reviewed" }, targetRunId: s.proposal.payload.targetRunId });
    expect(revised.payload.inputHash).not.toBe(s.proposal.payload.inputHash);
    await lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board);
    const approved = await row(s.proposal.id);
    expect(approved.decidedByUserId).toBe("local-board");
    await expect(lifecycle.resubmitReplacement(db, s.companyId, s.proposal.id, s.board, {})).rejects.toThrow();
    await expect(lifecycle.resolveReplacement(db, s.companyId, s.proposal.id, s.board, "rejected", {})).rejects.toThrow();
    expect(await row(s.proposal.id)).toEqual(approved);
  });
  it("reject and revision require authenticated same-company board, never payload provenance", async () => {
    const s = await seed(), before = await row(s.proposal.id);
    for (const action of ["rejected", "revision_requested"] as const) {
      await expect(lifecycle.resolveReplacement(db, s.companyId, s.proposal.id, s.actor, action, {})).rejects.toThrow("replacement_operator_required");
      await expect(lifecycle.resolveReplacement(db, s.companyId, s.proposal.id, { type: "board", userId: "outsider", companyIds: [randomUUID()] }, action, {})).rejects.toThrow();
      await expect(lifecycle.resolveReplacement(db, randomUUID(), s.proposal.id, s.board, action, {})).rejects.toThrow();
      await expect(lifecycle.resolveReplacement(db, s.companyId, s.proposal.id, s.board, action, { decidedByUserId: "forged" })).rejects.toThrow();
    }
    expect(await row(s.proposal.id)).toEqual(before);
    const rejected = await lifecycle.resolveReplacement(db, s.companyId, s.proposal.id, s.board, "rejected", { decisionNote: "No restart" });
    expect(rejected).toMatchObject({ status: "rejected", decidedByUserId: "local-board", decisionNote: "No restart" });
    expect((await db.select().from(activityLog).where(eq(activityLog.entityId, s.proposal.id))).map(r => r.action)).toContain("workflow.replacement_rejected");
  });
  it("approve versus revision has one winner, approved payload is immutable", async () => {
    const s = await seed();
    const outcomes = await Promise.allSettled([
      lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board),
      lifecycle.resolveReplacement(db, s.companyId, s.proposal.id, s.board, "revision_requested", {}),
    ]);
    expect(outcomes.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect((await row(s.proposal.id)).payload).toEqual(s.proposal.payload);
  });
  it("comments remain readable without granting generic mutation authority", async () => {
    const s = await seed();
    expect(await approvalService(db).listComments(s.proposal.id)).toEqual([]);
    await expect(approvalService(db).requestRevision(s.proposal.id, "agent:pretend")).rejects.toThrow("board-only");
  });
  it("resubmit racing approval never changes an already approved payload", async () => {
    const s = await seed();
    await lifecycle.resolveReplacement(db, s.companyId, s.proposal.id, s.board, "revision_requested", {});
    const outcomes = await Promise.allSettled([
      lifecycle.resubmitReplacement(db, s.companyId, s.proposal.id, s.board, { metadata: { edit: "before approval" } }),
      lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board),
    ]);
    expect(outcomes[0].status).toBe("fulfilled");
    if ((await row(s.proposal.id)).status === "pending") await lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board);
    const approved = await row(s.proposal.id);
    expect(approved.payload.metadata).toEqual({ edit: "before approval" });
    await expect(lifecycle.resubmitReplacement(db, s.companyId, s.proposal.id, s.board, { metadata: {} })).rejects.toThrow();
    expect(await row(s.proposal.id)).toEqual(approved);
  });
  it("consumed approval cannot change; exact replay returns original terminal target", async () => {
    const s = await seed(); await lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board);
    const target = await admitReplacement(db, s.input, s.actor);
    const before = await row(s.proposal.id);
    await expect(lifecycle.resubmitReplacement(db, s.companyId, s.proposal.id, s.board, { metadata: { changed: true } })).rejects.toThrow();
    expect(await row(s.proposal.id)).toEqual(before);
    expect(await admitReplacement(db, s.input, s.actor)).toMatchObject({ replay: true, run: { id: target.run.id } });
    await expect(admitReplacement(db, { ...s.input, runDate: "1970-01-01" }, s.actor)).rejects.toThrow("replacement_scope_mismatch");
    expect(await admitReplacement(db, { ...s.input, runDate: target.run.runDate }, s.actor)).toMatchObject({ replay: true, run: { id: target.run.id } });
    await expect(admitReplacement(db, { ...s.input, replacementIntent: { ...s.input.replacementIntent, idempotencyKey: "new-key" } }, s.actor)).rejects.toThrow("replacement_authority_consumed");
  });
  it("replacement inherits a non-null source runDate", async () => {
    const s = await seed();
    await db.update(workflowRuns).set({ runDate: "2026-07-06" }).where(eq(workflowRuns.id, s.run.id));
    await lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board);
    const target = await admitReplacement(db, s.input, s.actor);
    expect(target.run.runDate).toBe("2026-07-06");
  });
  it("mismatched input runDate is rejected when the source runDate is set", async () => {
    const s = await seed();
    await db.update(workflowRuns).set({ runDate: "2026-07-06" }).where(eq(workflowRuns.id, s.run.id));
    await lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board);
    await expect(admitReplacement(db, { ...s.input, runDate: "2026-07-07" }, s.actor)).rejects.toThrow("replacement_scope_mismatch");
    expect(await db.select().from(workflowRuns).where(eq(workflowRuns.companyId, s.companyId))).toHaveLength(1);
    expect(await db.select().from(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.companyId, s.companyId))).toHaveLength(0);
  });
  it("legacy null source runDate falls back to the workflow timezone date", async () => {
    const s = await seed();
    await db.update(companies).set({ timezone: "America/New_York" }).where(eq(companies.id, s.companyId));
    await db.update(workflowDefinitions).set({ timezone: "Asia/Seoul" }).where(eq(workflowDefinitions.id, s.run.workflowId));
    await lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-07-06T15:00:00.000Z"));
    try {
      const target = await admitReplacement(db, s.input, s.actor);
      expect(target.run.runDate).toBe("2026-07-07");
    } finally { vi.useRealTimers(); }
  });
  it("legacy null source runDate rejects a mismatched input runDate", async () => {
    const s = await seed();
    await db.update(workflowDefinitions).set({ timezone: "Asia/Seoul" }).where(eq(workflowDefinitions.id, s.run.workflowId));
    await lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-07-06T15:00:00.000Z"));
    try {
      await expect(admitReplacement(db, { ...s.input, runDate: "2026-07-06" }, s.actor)).rejects.toThrow("replacement_scope_mismatch");
    } finally { vi.useRealTimers(); }
    expect(await db.select().from(workflowRuns).where(eq(workflowRuns.companyId, s.companyId))).toHaveLength(1);
    expect(await db.select().from(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.companyId, s.companyId))).toHaveLength(0);
  });
  it("inherited runDate lets a scheduled replacement block another scheduled claim", async () => {
    const s = await seed();
    await db.update(workflowRuns).set({ runDate: "2026-07-06" }).where(eq(workflowRuns.id, s.run.id));
    await db.update(workflowDefinitions).set({ schedule: "0 9 * * *", timezone: "UTC" }).where(eq(workflowDefinitions.id, s.run.workflowId));
    await lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board);
    const target = await admitReplacement(db, { ...s.input, triggerSource: "schedule" }, s.actor);
    expect(target.run).toMatchObject({ runDate: "2026-07-06", triggerSource: "schedule" });
    const claim = await workflowService.claimScheduledRun(db, { workflowId: s.run.workflowId, companyId: s.companyId,
      scheduledAt: new Date("2026-07-06T13:00:00.000Z"), runDate: "2026-07-06", timezone: "UTC" });
    expect(claim).toMatchObject({ claimed: false, scheduledSlotId: null, run: null });
  });
  it("missing frozen definition row rolls back the outer transaction", async () => {
    const s = await seed(); await lifecycle.approveReplacement(db, s.companyId, s.proposal.id, s.board);
    await db.$client.unsafe(`CREATE FUNCTION swallow_replacement_definition() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER swallow_replacement_definition BEFORE INSERT ON workflow_run_definitions FOR EACH ROW EXECUTE FUNCTION swallow_replacement_definition()`);
    const input = { ...s.input };
    Object.defineProperty(input, "missionId", { value: s.input.missionId, enumerable: false, writable: true, configurable: true });
    try { await expect(admitReplacement(db, input, s.actor)).rejects.toThrow("replacement_definition_missing"); }
    finally { await db.$client.unsafe("DROP TRIGGER swallow_replacement_definition ON workflow_run_definitions; DROP FUNCTION swallow_replacement_definition()"); }
    expect(await db.select().from(workflowRuns).where(eq(workflowRuns.companyId, s.companyId))).toHaveLength(1);
    expect(await db.select().from(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.companyId, s.companyId))).toHaveLength(0);
    expect(await db.select().from(workflowRunDefinitions).where(eq(workflowRunDefinitions.companyId, s.companyId))).toHaveLength(0);
  });
});
