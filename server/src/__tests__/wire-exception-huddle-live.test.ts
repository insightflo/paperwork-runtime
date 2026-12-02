// [purpose] P1-4 live workflow wiring proof: first structured QA rejection opens an
// exception huddle; second/non-collaborative failures preserve the human-card fallback.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  collabMessages,
  collabThreads,
  issues,
  operatorDecisions,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperclipai/db";
import { applyBackEdgeReworkPass } from "../services/workflow/control-flow/loop-driver.js";
import { listMissionExceptionHuddles } from "../services/missions/exception-huddle-queries.js";
import { runExceptionHuddleTimeoutSweep } from "../services/missions/exception-huddle-timeout-db.js";
import { maybeConveneQaFailureHuddle, type QaFailureHuddleInput } from "../services/missions/exception-huddle-qa-hook.js";
import type { ConveneExceptionHuddleInput } from "../services/missions/exception-huddle-service.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";
import {
  FINDINGS_SOURCE_ONLY,
  seedQaSourceDefectScenario,
} from "./helpers/qa-source-defect-seed.js";

const FINDINGS_ARTIFACT_ONLY = [
  { id: "mobile-overflow", summary: "report table overflows on mobile", layer: "artifact" as const },
];

let db: Db;
let closeDb: () => void = () => undefined;

beforeAll(async () => {
  const terminal = await terminalDatabase();
  db = terminal.db;
  closeDb = terminal.close;
}, 60_000);
afterAll(() => closeDb());

const originalHuddleLiveHandoff = process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF;
beforeEach(() => { process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF = "1"; });
afterEach(() => {
  if (originalHuddleLiveHandoff === undefined) delete process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF;
  else process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF = originalHuddleLiveHandoff;
});

type Seed = Awaited<ReturnType<typeof seedScenario>>;
async function seedScenario(dbArg: Db, findings: unknown[] | null) {
  return seedQaSourceDefectScenario(
    dbArg as unknown as Parameters<typeof seedQaSourceDefectScenario>[0],
    findings,
  );
}

async function seedLiveScenario(iterationIndex = 0, findings: unknown[] = FINDINGS_SOURCE_ONLY) {
  const seed = await seedScenario(db, findings);
  const [producerAgent] = await db.insert(agents).values({
    companyId: seed.companyId,
    name: `producer-${randomUUID()}`,
    status: "running",
  }).returning();
  const [validatorAgent] = await db.insert(agents).values({
    companyId: seed.companyId,
    name: `validator-${randomUUID()}`,
    status: "running",
  }).returning();
  await db.update(issues).set({ assigneeAgentId: producerAgent.id }).where(eq(issues.id, seed.producerIssueId));
  await db.update(issues).set({ assigneeAgentId: validatorAgent.id }).where(eq(issues.id, seed.qaIssueId));
  if (iterationIndex !== 0) {
    await db.update(workflowStepRuns).set({ iterationIndex }).where(and(
      eq(workflowStepRuns.workflowRunId, seed.runId),
      eq(workflowStepRuns.stepId, "produce"),
    ));
  }
  return { ...seed, producerAgent, validatorAgent };
}

async function runBackEdgePass(seed: Seed) {
  const stepRuns = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, seed.runId));
  return applyBackEdgeReworkPass({
    db,
    run: { id: seed.runId, companyId: seed.companyId, status: "running", missionId: seed.missionId },
    steps: seed.steps,
    stepRuns,
    predsByStepId: new Map([
      ["qa-validate", { status: "failed" as const, isQaGate: true, verdict: "request_changes" as const }],
    ]),
  });
}

async function cardsForCompany(companyId: string) {
  return db.select().from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, companyId),
    eq(operatorDecisions.sourceType, "workflow_qa_rejection"),
  ));
}

async function huddleRows(companyId: string) {
  const threads = await db.select().from(collabThreads).where(eq(collabThreads.companyId, companyId));
  const messages = await db.select().from(collabMessages).where(eq(collabMessages.companyId, companyId));
  return { threads, messages };
}

async function outcomeEvents(runId: string, eventType: string) {
  return db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.workflowRunId, runId),
    eq(workflowTransitionEvents.eventType, eventType),
  ));
}

function evidenceDbMock(): Db {
  return { insert: vi.fn(() => ({ values: vi.fn(() => ({ onConflictDoNothing: vi.fn(async () => undefined) })) })) } as unknown as Db;
}

function hookInput(overrides: Partial<QaFailureHuddleInput> = {}): QaFailureHuddleInput {
  return {
    companyId: randomUUID(),
    missionId: randomUUID(),
    workflowRunId: randomUUID(),
    sourceStepId: "produce",
    sourceIssueId: randomUUID(),
    ownerAgentId: randomUUID(),
    producerAgentId: randomUUID(),
    validatorAgentId: randomUUID(),
    verdict: "REQUEST_CHANGES",
    errorCode: null,
    errorSummary: null,
    failureKind: "qa_rejection",
    qaFailureCount: 1,
    workProductLinks: [],
    failureSummary: "structured QA rejection",
    ...overrides,
  };
}

describe("wire exception huddle into live QA rejection handling", () => {
  it("uses standard automatic QA rework by default when live handoff is unset", async () => {
    delete process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF;
    const seed = await seedLiveScenario(0, FINDINGS_ARTIFACT_ONLY);
    const result = await runBackEdgePass(seed);

    expect(result.reworkedCount).toBe(1);
    expect((await huddleRows(seed.companyId)).threads).toHaveLength(0);
    expect(await outcomeEvents(seed.runId, "exception_huddle_convened")).toHaveLength(0);
    const wakeRows = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, seed.companyId));
    expect(wakeRows.filter((wake) => wake.triggerDetail === "exception_huddle_convened")).toHaveLength(0);

    const [producer] = await db.select().from(workflowStepRuns).where(and(
      eq(workflowStepRuns.workflowRunId, seed.runId),
      eq(workflowStepRuns.stepId, "produce"),
    ));
    expect(producer.status).toBe("pending");
    expect(producer.iterationIndex).toBe(1);
  });

  it("convenes a huddle for an artifact-only structured QA rejection without a source-defect card", async () => {
    const seed = await seedLiveScenario(0, FINDINGS_ARTIFACT_ONLY);
    const result = await runBackEdgePass(seed);
    expect(result.reworkedCount).toBe(0);

    const { threads } = await huddleRows(seed.companyId);
    expect(threads).toHaveLength(1);
    expect(await cardsForCompany(seed.companyId)).toHaveLength(0);
    expect(await outcomeEvents(seed.runId, "qa_source_defect_routed")).toHaveLength(0);
    const convened = await outcomeEvents(seed.runId, "exception_huddle_convened");
    expect(convened).toHaveLength(1);
    expect(convened[0]!.payload).toMatchObject({ action: "huddle_convened", threadId: threads[0]!.id });

    const [producer] = await db.select().from(workflowStepRuns).where(and(
      eq(workflowStepRuns.workflowRunId, seed.runId),
      eq(workflowStepRuns.stepId, "produce"),
    ));
    expect(producer.status).toBe("completed");
    expect(producer.iterationIndex).toBe(0);
  });

  it("records missing-participant fallback evidence and continues standard artifact producer rework", async () => {
    const seed = await seedLiveScenario(0, FINDINGS_ARTIFACT_ONLY);
    await db.update(issues).set({ assigneeAgentId: seed.ownerId }).where(eq(issues.id, seed.producerIssueId));
    await db.update(issues).set({ assigneeAgentId: seed.ownerId }).where(eq(issues.id, seed.qaIssueId));

    const result = await runBackEdgePass(seed);
    expect(result.reworkedCount).toBe(1);
    expect((await huddleRows(seed.companyId)).threads).toHaveLength(0);
    expect(await cardsForCompany(seed.companyId)).toHaveLength(0);
    expect(await outcomeEvents(seed.runId, "qa_source_defect_routed")).toHaveLength(0);
    const fallback = await outcomeEvents(seed.runId, "exception_huddle_qa_fallback");
    expect(fallback).toHaveLength(1);
    expect(fallback[0]!.payload).toMatchObject({ action: "fallback_standard_flow", reason: "missing_huddle_participants" });

    const [producer] = await db.select().from(workflowStepRuns).where(and(
      eq(workflowStepRuns.workflowRunId, seed.runId),
      eq(workflowStepRuns.stepId, "produce"),
    ));
    expect(producer.status).toBe("pending");
    expect(producer.iterationIndex).toBe(1);
  });

  it("opens one huddle for the first structured QA rejection, suppresses the human card, and blocks duplicates", async () => {
    const seed = await seedLiveScenario();
    const result = await runBackEdgePass(seed);
    expect(result.reworkedCount).toBe(0);

    const { threads, messages } = await huddleRows(seed.companyId);
    expect(threads).toHaveLength(1);
    expect(messages).toHaveLength(1);
    expect(await cardsForCompany(seed.companyId)).toHaveLength(0);

    const wakeRows = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, seed.companyId));
    const huddleWakeups = wakeRows.filter((wake) => wake.triggerDetail === "exception_huddle_convened");
    expect(huddleWakeups).toHaveLength(3);
    expect(new Set(huddleWakeups.map((wake) => wake.agentId))).toEqual(new Set([
      seed.ownerId,
      seed.producerAgent.id,
      seed.validatorAgent.id,
    ]));

    const metadata = messages[0]!.metadata as Record<string, unknown>;
    const nested = metadata.exceptionHuddle as Record<string, unknown>;
    expect(nested).toMatchObject({
      schemaVersion: "workflow.exception-huddle.v1",
      missionId: seed.missionId,
      workflowRunId: seed.runId,
      sourceStepId: "produce",
      status: "open",
    });
    for (const [key, value] of Object.entries(nested)) expect(metadata[key]).toEqual(value);
    expect(metadata.roundTurns).toEqual({ "1": [], "2": [] });
    expect(typeof metadata.failureSummary).toBe("string");

    const [producer] = await db.select().from(workflowStepRuns).where(and(
      eq(workflowStepRuns.workflowRunId, seed.runId),
      eq(workflowStepRuns.stepId, "produce"),
    ));
    expect(producer.status).toBe("completed");
    expect(producer.iterationIndex).toBe(0);

    const duplicate = await runBackEdgePass(seed);
    expect(duplicate.reworkedCount).toBe(0);
    expect((await huddleRows(seed.companyId)).threads).toHaveLength(1);
    expect(await cardsForCompany(seed.companyId)).toHaveLength(0);
  });

  it("discovers the same huddle through nested and legacy-flat metadata readers", async () => {
    const seed = await seedLiveScenario();
    await runBackEdgePass(seed);
    const [message] = (await huddleRows(seed.companyId)).messages;
    const metadata = message!.metadata as Record<string, unknown>;

    const nestedListed = await listMissionExceptionHuddles(db, { companyId: seed.companyId, missionId: seed.missionId });
    expect(nestedListed.items.map((item) => item.threadId)).toEqual([message!.threadId]);

    const flatOnly = { ...metadata };
    delete flatOnly.exceptionHuddle;
    await db.update(collabMessages).set({ metadata: flatOnly }).where(eq(collabMessages.id, message!.id));
    const flatListed = await listMissionExceptionHuddles(db, { companyId: seed.companyId, missionId: seed.missionId });
    expect(flatListed.items.map((item) => item.threadId)).toEqual([message!.threadId]);
    expect(flatListed.items[0]!.huddle).toMatchObject({ missionId: seed.missionId, workflowRunId: seed.runId, status: "open" });

    const timeoutAt = Date.parse(flatListed.items[0]!.huddle.timeoutAt);
    const sweep = await runExceptionHuddleTimeoutSweep(db, { companyId: seed.companyId, now: new Date(timeoutAt + 1) });
    expect(sweep).toMatchObject({ scanned: 1, timedOut: 1, wakeupsEnqueued: 1 });
    const [updated] = await db.select().from(collabMessages).where(eq(collabMessages.id, message!.id));
    const updatedMetadata = updated!.metadata as Record<string, unknown>;
    expect(updatedMetadata.status).toBe("timed_out");
    expect((updatedMetadata.exceptionHuddle as Record<string, unknown>).status).toBe("timed_out");
  });

  it("keeps the second QA failure on the existing human-card escalation", async () => {
    const seed = await seedLiveScenario(1);
    const result = await runBackEdgePass(seed);
    expect(result.reworkedCount).toBe(0);
    expect((await huddleRows(seed.companyId)).threads).toHaveLength(0);
    const cards = await cardsForCompany(seed.companyId);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ sourceType: "workflow_qa_rejection", status: "pending" });
  });

  it.each([
    ["permission", { failureKind: "permission_denied" }, "auth_permission_error"],
    ["budget", { failureKind: "budget_exceeded" }, "unknown_non_collaborative"],
    ["approval", { failureKind: "approval_required" }, "unknown_non_collaborative"],
    ["infra", { errorCode: "429" }, "infra_quota_timeout"],
    ["runtime", { errorCode: "tool_execution_failed" }, "runtime_tool_error"],
  ] as const)("keeps %s failures on the standard non-huddle fallback", async (_name, override, category) => {
    const convene = vi.fn(async (_db: Db, _input: ConveneExceptionHuddleInput): Promise<never> => {
      throw new Error("convene must not be called");
    });
    const result = await maybeConveneQaFailureHuddle(hookInput(override), { db: evidenceDbMock(), convene });
    expect(convene).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      action: "fallback_standard_flow",
      skipUnblockIssue: false,
      eligibility: { eligible: false, category },
    });
  });
});
