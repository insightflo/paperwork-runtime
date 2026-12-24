// S1-10 acceptance d: a promoted run that fails before the adapter starts settles its step
// through the existing terminal path (settleDispatchBoundTerminalFailure), exactly like the
// pre-promotion world: running and pending steps both settle to failed with the issue blocked.
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { heartbeatRuns, workflowTransitionEvents } from "@paperwork/db";
import {
  database, insertQueuedStepWake, promoteQueuedDirect, promotionDeps,
  readIssueRow, readStep, seedStepWorld, type StepWorld,
} from "./helpers/promoted-step-fixture.js";
import { insertInitialWakeupRun } from "../services/heartbeat-followup-promotion.js";
import { claimHeartbeatWithRecoveryGuard } from "../services/heartbeat-recovery-guard.js";
import { settleDispatchBoundTerminalFailure } from "../services/heartbeat-dispatch-settle.js";
import type { Db } from "@paperwork/db";

vi.setConfig({ testTimeout: 30_000 });

async function failBeforeAdapter(db: Db, w: StepWorld, run: typeof heartbeatRuns.$inferSelect) {
  const [failed] = await db.update(heartbeatRuns).set({
    status: "failed", error: "adapter setup failed before invocation", finishedAt: new Date(),
  }).where(eq(heartbeatRuns.id, run.id)).returning();
  await settleDispatchBoundTerminalFailure({ db, run: failed! });
}

describe("S1-10 promoted run failing before the adapter starts settles through the existing paths (embedded PostgreSQL)", () => {
  it("d: promoted (running) step settles to failed with the issue blocked, like an immediately started run", async () => {
    const w = await seedStepWorld();
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteQueuedDirect(w, wake);
    expect((await readStep(w.stepRun.id)).status).toBe("running");
    const claimed = await claimHeartbeatWithRecoveryGuard(database(), promoted, new Date());
    expect(claimed).toMatchObject({ status: "running", workflowStepRunId: w.stepRun.id });

    await failBeforeAdapter(database(), w, claimed!);
    const step = await readStep(w.stepRun.id);
    expect(step.status).toBe("failed");
    expect(step.completedAt).not.toBeNull();
    expect(step.lastDispatchErrorSummary).toContain("adapter setup failed");
    expect(step.workflowRunId).toBe(w.run.id);
    expect(await readIssueRow(w.issue.id)).toMatchObject({ status: "blocked" });
    const [transition] = await database().select().from(workflowTransitionEvents)
      .where(eq(workflowTransitionEvents.workflowStepRunId, w.stepRun.id));
    expect(transition).toMatchObject({ fromStatus: "running", toStatus: "failed" });
  });

  it("d: the same settle path also covers a still-pending step (the pre-fix promoted shape)", async () => {
    // The immediate path (insertInitialWakeupRun) leaves step status to its caller's sync;
    // a still-pending bound step is exactly the shape the promotion produced before this fix.
    const w = await seedStepWorld();
    const wake = await insertQueuedStepWake(w);
    const initial = await database().transaction(tx => insertInitialWakeupRun(promotionDeps, tx, {
      agent: w.agent, request: wake, contextSnapshot: { issueId: w.issue.id, missionId: w.mission.id },
      taskKey: null, sessionBefore: null, issue: w.issue, isWorkflowStepResume: false,
    }));
    expect((await readStep(w.stepRun.id)).status).toBe("pending");
    const claimed = await claimHeartbeatWithRecoveryGuard(database(), initial, new Date());
    expect(claimed).toMatchObject({ status: "running", workflowStepRunId: w.stepRun.id });

    await failBeforeAdapter(database(), w, claimed!);
    const step = await readStep(w.stepRun.id);
    expect(step.status).toBe("failed");
    expect(step.completedAt).not.toBeNull();
    expect(await readIssueRow(w.issue.id)).toMatchObject({ status: "blocked" });
    const [transition] = await database().select().from(workflowTransitionEvents)
      .where(eq(workflowTransitionEvents.workflowStepRunId, w.stepRun.id));
    expect(transition).toMatchObject({ fromStatus: "pending", toStatus: "failed" });
  });
});
