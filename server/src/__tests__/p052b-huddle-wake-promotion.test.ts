import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildThinAdapterBaseEnv } from "@paperclipai/adapter-utils";
import {
  agents,
  agentWakeupRequests,
  companies,
  heartbeatRuns,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  type Db,
} from "@paperclipai/db";
import { conveneExceptionHuddle } from "../services/missions/exception-huddle-service.js";
import {
  promoteQueuedWakeupRequestsForAgent,
  type HeartbeatFollowupQueueDeps,
} from "../services/heartbeat-followup-queue.js";
import {
  promoteQueuedWakeupRequest,
  type HeartbeatFollowupPromotionDeps,
} from "../services/heartbeat-followup-promotion.js";
import { enrichWakeContextSnapshot } from "../services/heartbeat-wake-context.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

let db: Db;
let closeDb: () => void = () => undefined;

beforeAll(async () => {
  const terminal = await terminalDatabase();
  db = terminal.db;
  closeDb = terminal.close;
}, 60_000);

afterAll(() => closeDb());

function makeFollowupDeps(): HeartbeatFollowupQueueDeps {
  const promotionDeps: HeartbeatFollowupPromotionDeps = {
    deferredWakeContextKey: "deferredWakeContext",
    issueRunStartStatuses: ["backlog", "todo", "in_progress", "blocked"],
    enrichWakeContextSnapshot,
    resolveSessionBeforeForWakeup: async () => null,
  };
  return {
    db,
    deferredWakeContextKey: "deferredWakeContext",
    promotedRejectIssueStatuses: new Set(["done", "cancelled"]),
    enrichWakeContextSnapshot,
    isWorkflowStepResumeWake,
    getInvocationBlock: async () => null,
    promote: (tx, input) => promoteQueuedWakeupRequest(promotionDeps, tx, input),
  };
}

async function seedWorld(issueStatus: "done" | "cancelled") {
  const companyId = randomUUID();
  const [company] = await db.insert(companies).values({
    id: companyId,
    name: `P052b-${companyId.slice(0, 8)}`,
    issuePrefix: `H${companyId.replace(/-/g, "").slice(0, 7).toUpperCase()}`,
    status: "active",
    requireBoardApprovalForNewAgents: false,
  }).returning();
  const makeAgent = async (name: string) => {
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: `${name}-${randomUUID().slice(0, 6)}`,
      status: "idle",
      adapterType: "process",
    }).returning();
    return agent!;
  };
  const owner = await makeAgent("owner");
  const producer = await makeAgent("producer");
  const validator = await makeAgent("validator");
  const [mission] = await db.insert(missions).values({
    companyId: company!.id,
    ownerAgentId: owner.id,
    title: "P052b mission",
    status: "active",
  }).returning();
  const [workflow] = await db.insert(workflowDefinitions).values({
    companyId: company!.id,
    missionId: mission!.id,
    name: "p052b-wf",
    stepsJson: [],
  }).returning();
  const [run] = await db.insert(workflowRuns).values({
    companyId: company!.id,
    missionId: mission!.id,
    workflowId: workflow!.id,
    status: "running",
    triggeredBy: "test",
  }).returning();
  const [sourceIssue] = await db.insert(issues).values({
    companyId: company!.id,
    missionId: mission!.id,
    assigneeAgentId: producer.id,
    title: "Producer work",
    status: issueStatus,
  }).returning();
  return { company: company!, owner, producer, validator, mission: mission!, run: run!, sourceIssue: sourceIssue! };
}

describe("P0-52b exception-huddle wake identity, done-issue exemption & env delivery", () => {
  it("promotes all 3 participant wakeups on a done producer issue with full huddle context", async () => {
    const world = await seedWorld("done");
    const convened = await conveneExceptionHuddle(db, {
      companyId: world.company.id,
      missionId: world.mission.id,
      workflowRunId: world.run.id,
      sourceStepId: "produce",
      sourceIssueId: world.sourceIssue.id,
      ownerAgentId: world.owner.id,
      producerAgentId: world.producer.id,
      validatorAgentId: world.validator.id,
      workProductLinks: ["work-product://draft"],
      failureSummary: "QA rejected draft",
      verdict: "REQUEST_CHANGES",
      failureKind: "qa_rejection",
      qaFailureCount: 1,
    });
    expect(convened.convened).toBe(true);
    if (!convened.convened) throw new Error("expected convene");

    const deps = makeFollowupDeps();
    const promotedRuns = [
      ...(await promoteQueuedWakeupRequestsForAgent(deps, world.owner, 5)),
      ...(await promoteQueuedWakeupRequestsForAgent(deps, world.producer, 5)),
      ...(await promoteQueuedWakeupRequestsForAgent(deps, world.validator, 5)),
    ];
    expect(promotedRuns).toHaveLength(3);

    for (const run of promotedRuns) {
      expect(run.issueId).toBe(world.sourceIssue.id);
      const snap = run.contextSnapshot as Record<string, unknown>;
      expect(snap).toMatchObject({
        channelId: convened.channelId,
        threadId: convened.threadId,
        workflowRunId: world.run.id,
        sourceStepId: "produce",
        sourceIssueId: world.sourceIssue.id,
        issueId: world.sourceIssue.id,
        wakeReason: "exception_huddle_convened",
      });
      expect(typeof snap.messageId).toBe("string");
    }

    const [issueAfter] = await db.select().from(issues).where(eq(issues.id, world.sourceIssue.id));
    expect(issueAfter!.status).toBe("done");
  });

  it("promotes exception_huddle_timeout_chair_decision_required on a done issue", async () => {
    const world = await seedWorld("done");
    const threadId = randomUUID();
    const channelId = randomUUID();
    const messageId = randomUUID();
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: world.company.id,
      agentId: world.owner.id,
      source: "on_demand",
      triggerDetail: "exception_huddle_timeout",
      reason: "exception_huddle_timeout_chair_decision_required",
      requestedByActorType: "system",
      idempotencyKey: `timeout-test:${threadId}`,
      missionId: world.mission.id,
      issueId: world.sourceIssue.id,
      workflowRunId: world.run.id,
      payload: {
        channelId,
        threadId,
        messageId,
        missionId: world.mission.id,
        workflowRunId: world.run.id,
        sourceStepId: "produce",
        sourceIssueId: world.sourceIssue.id,
      },
    }).returning();

    const promoted = await promoteQueuedWakeupRequestsForAgent(makeFollowupDeps(), world.owner, 5);
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.issueId).toBe(world.sourceIssue.id);
    expect(promoted[0]!.wakeupRequestId).toBe(wake!.id);
    expect(promoted[0]!.contextSnapshot).toMatchObject({
      channelId,
      threadId,
      messageId,
      workflowRunId: world.run.id,
      sourceStepId: "produce",
      sourceIssueId: world.sourceIssue.id,
    });
  });

  it("still rejects cancelled producer issues on huddle wake promotion", async () => {
    const world = await seedWorld("cancelled");
    const convened = await conveneExceptionHuddle(db, {
      companyId: world.company.id,
      missionId: world.mission.id,
      workflowRunId: world.run.id,
      sourceStepId: "produce",
      sourceIssueId: world.sourceIssue.id,
      ownerAgentId: world.owner.id,
      producerAgentId: world.producer.id,
      validatorAgentId: world.validator.id,
      workProductLinks: [],
      failureSummary: "QA rejected draft",
      verdict: "REQUEST_CHANGES",
      failureKind: "qa_rejection",
      qaFailureCount: 1,
    });
    expect(convened.convened).toBe(true);

    const promoted = await promoteQueuedWakeupRequestsForAgent(makeFollowupDeps(), world.owner, 5);
    expect(promoted).toHaveLength(0);

    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, world.owner.id));
    expect(wake!.status).toBe("failed");
    expect(wake!.error).toContain("status=cancelled");
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, world.owner.id));
    expect(runs).toHaveLength(0);
  });

  it("emits PAPERCLIP_HUDDLE_* and PAPERCLIP_WORKFLOW_RUN_ID env vars from buildThinAdapterBaseEnv", () => {
    const built = buildThinAdapterBaseEnv({
      runId: "run-1",
      agent: { id: "agent-1", companyId: "company-1" },
      config: {},
      context: {
        channelId: "ch-1",
        threadId: "th-1",
        workflowRunId: "wf-1",
        sourceStepId: "step-1",
      },
    });
    expect(built.runtimeEnv).toMatchObject({
      PAPERCLIP_HUDDLE_CHANNEL_ID: "ch-1",
      PAPERCLIP_HUDDLE_THREAD_ID: "th-1",
      PAPERCLIP_WORKFLOW_RUN_ID: "wf-1",
      PAPERCLIP_HUDDLE_SOURCE_STEP_ID: "step-1",
    });
  });
});
