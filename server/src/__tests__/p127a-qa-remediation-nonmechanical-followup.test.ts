// server/src/__tests__/p127a-qa-remediation-nonmechanical-followup.test.ts
// P1-27a embedded-PG regression: completed mechanical remediation followed by a
// non-mechanical request_changes verdict must fall through to producer rework.

import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentWakeupRequests, heartbeatRuns, issues, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { syncWorkflowRunStateWithOutcome } from "../services/workflow/dag-engine.js";
import { recordWorkflowValidationVerdict } from "../services/workflow/validation-verdict-ledger.js";
import { prepareQaRemediationReservation } from "../services/workflow/control-flow/qa-remediation-prepare.js";
import { reconcileQaRemediationReservation } from "../services/workflow/control-flow/qa-remediation-reconcile.js";
import { QA_REMEDIATION_COMPLETION_EVENT_TYPE } from "../services/workflow/control-flow/qa-remediation-completion.js";
import { QA_REMEDIATION_PREPARATION_EVENT_TYPE } from "../services/workflow/control-flow/qa-remediation-preparation-contract.js";
import { QA_REMEDIATION_EVENT_TYPE } from "../services/workflow/control-flow/qa-remediation-contract.js";
import { createQaFileOwnerRuntime } from "../services/workflow/control-flow/qa-remediation-runtime.js";
import { createReplacementRootNotifications, withReplacementRootNotificationDb } from "../services/issue-assignment-wakeup.js";
import { createQaCorrectionTestDb } from "./helpers/qa-correction-fixture.js";
import { PYTHON } from "./helpers/qa-remediation-parent-death-harness.js";
import { executeAdmissionFixtureAdapter, seedInternalAdmissionWorld, type AdmissionUnit } from "./helpers/qa-remediation-admission-public-fixture.js";

vi.mock("../adapters/index.js", async original => ({
  ...await original<typeof import("../adapters/index.js")>(),
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: executeAdmissionFixtureAdapter }),
}));

let owned: Awaited<ReturnType<typeof createQaCorrectionTestDb>>;
let db: Db;
let root: string;
let lockRoot: string;
let previousLockRoot: string | undefined;
let previousPython: string | undefined;
const closers = new Set<() => Promise<void>>();

const request = (u: AdmissionUnit) => ({ companyId: u.companyId, missionId: u.missionId,
  workflowRunId: u.runId, producerStepRunId: u.producer.id, qaStepRunIds: [u.qa.id] });
const rows = async (u: AdmissionUnit, eventType: string) => (await db.select().from(workflowTransitionEvents)
  .where(and(eq(workflowTransitionEvents.workflowRunId, u.runId), eq(workflowTransitionEvents.eventType, eventType))));

async function seedCase(name: string): Promise<AdmissionUnit> {
  const file = path.join(root, `${name}.md`);
  const seeded = await seedInternalAdmissionWorld(db, root, lockRoot, {
    file, bytes: Buffer.from("old flawed draft\n"), find: "flawed", replace: "polished" });
  closers.add(seeded.close);
  return seeded.unit;
}

async function completeMechanicalRound(u: AdmissionUnit) {
  await syncWorkflowRunStateWithOutcome(db, u.runId);
  const completions = await rows(u, QA_REMEDIATION_COMPLETION_EVENT_TYPE);
  expect(completions).toHaveLength(1);
  return completions[0]!;
}

async function addVerdict(u: AdmissionUnit, verdict: "pass" | "request_changes", createdAt = new Date()) {
  const wakeId = randomUUID(), heartbeatId = randomUUID();
  await db.insert(agentWakeupRequests).values({ id: wakeId, companyId: u.companyId, agentId: u.verifierId,
    source: "workflow.dispatch", workflowStepRunId: u.qa.id });
  await db.insert(heartbeatRuns).values({ id: heartbeatId, companyId: u.companyId, agentId: u.verifierId,
    issueId: u.qaIssue.id, wakeupRequestId: wakeId, status: "succeeded", executionEpoch: 1,
    workflowStepRunId: u.qa.id, workflowExecutionGeneration: u.qa.executionGeneration, createdAt });
  await recordWorkflowValidationVerdict({ db, issue: u.qaIssue, source: "workflow_api", verdict, heartbeatRunId: heartbeatId });
  const [event] = await db.update(workflowTransitionEvents).set({ createdAt })
    .where(eq(workflowTransitionEvents.heartbeatRunId, heartbeatId)).returning();
  if (!event) throw new Error("round-two verdict was not recorded");
  return event;
}

async function prepare(u: AdmissionUnit) {
  return prepareQaRemediationReservation(db, request(u));
}

async function reconcile(u: AdmissionUnit) {
  const notifications = createReplacementRootNotifications();
  return withReplacementRootNotificationDb(db, notifications, () => reconcileQaRemediationReservation(db, request(u),
    createQaFileOwnerRuntime({ qaFileOwnerLockRoot: lockRoot, qaFileOwnerPython: PYTHON! })));
}

async function expectHold(u: AdmissionUnit) {
  const result = await prepare(u);
  expect(result).toMatchObject({ outcome: "held", reason: "unresolved_pending" });
}

describe("P1-27a non-mechanical follow-up after settled mechanical remediation", () => {
  beforeAll(async () => {
    owned = await createQaCorrectionTestDb(); db = owned.db;
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "p127a-qa-remediation-")));
    lockRoot = path.join(root, "locks");
    await mkdir(lockRoot, { mode: 0o700 }); await chmod(lockRoot, 0o700);
    previousLockRoot = process.env.PAPERCLIP_QA_FILE_OWNER_LOCK_ROOT;
    previousPython = process.env.PAPERCLIP_QA_FILE_OWNER_PYTHON;
    process.env.PAPERCLIP_QA_FILE_OWNER_LOCK_ROOT = lockRoot;
    process.env.PAPERCLIP_QA_FILE_OWNER_PYTHON = PYTHON;
  }, 120000);
  afterAll(async () => {
    await Promise.all([...closers].map(close => close()));
    if (previousLockRoot === undefined) delete process.env.PAPERCLIP_QA_FILE_OWNER_LOCK_ROOT;
    else process.env.PAPERCLIP_QA_FILE_OWNER_LOCK_ROOT = previousLockRoot;
    if (previousPython === undefined) delete process.env.PAPERCLIP_QA_FILE_OWNER_PYTHON;
    else process.env.PAPERCLIP_QA_FILE_OWNER_PYTHON = previousPython;
    await rm(root, { recursive: true, force: true });
    await owned?.close();
  }, 120000);

  it("hands a settled mechanical round plus non-mechanical rejection to producer rework", async () => {
    const u = await seedCase("positive");
    await completeMechanicalRound(u);
    const producerIteration = u.producer.iterationIndex ?? 0;
    await addVerdict(u, "request_changes");

    expect(await prepare(u)).toMatchObject({ outcome: "not_applicable" });
    expect(await reconcile(u)).toMatchObject({ outcome: "not_applicable" });
    await expect(syncWorkflowRunStateWithOutcome(db, u.runId)).resolves.toBeDefined();

    const [producer] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, u.producer.id));
    expect(producer.iterationIndex).toBe(producerIteration + 1);
    expect(await rows(u, QA_REMEDIATION_PREPARATION_EVENT_TYPE)).toHaveLength(1);
    expect(await rows(u, QA_REMEDIATION_COMPLETION_EVENT_TYPE)).toHaveLength(1);
  }, 120000);

  it("preserves unresolved_pending for unfinished, pass-replay, cancelled, legacy, and tied history", async () => {
    const unfinished = await seedCase("unfinished");
    expect((await prepare(unfinished)).outcome).toBe("prepared");
    await addVerdict(unfinished, "request_changes");
    await expectHold(unfinished);

    const passReplay = await seedCase("pass-replay");
    await completeMechanicalRound(passReplay);
    await addVerdict(passReplay, "pass");
    await expectHold(passReplay);

    const cancelled = await seedCase("cancelled");
    await completeMechanicalRound(cancelled);
    await addVerdict(cancelled, "request_changes");
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, cancelled.qaIssue.id));
    await expectHold(cancelled);

    const legacy = await seedCase("legacy");
    await completeMechanicalRound(legacy);
    await db.insert(workflowTransitionEvents).values({ companyId: legacy.companyId, missionId: legacy.missionId,
      workflowRunId: legacy.runId, workflowStepRunId: legacy.qa.id, issueId: legacy.qaIssue.id,
      eventType: QA_REMEDIATION_EVENT_TYPE, layer: "workflow_validation", verdict: "request_changes",
      decision: "mechanical_remediation_applied", reason: "workflow_api", reasonCode: "qa_remediation",
      payload: { kind: QA_REMEDIATION_EVENT_TYPE, outcome: "applied" } });
    await addVerdict(legacy, "request_changes");
    await expectHold(legacy);

    const tied = await seedCase("tied");
    const completion = await completeMechanicalRound(tied);
    await addVerdict(tied, "request_changes", completion.createdAt);
    await expectHold(tied);

    const malformed = await seedCase("malformed-empty-items");
    await completeMechanicalRound(malformed);
    const malformedVerdict = await addVerdict(malformed, "request_changes");
    await db.update(workflowTransitionEvents).set({
      payload: { ...(malformedVerdict.payload as Record<string, unknown>), remediations: { items: [] } },
    }).where(eq(workflowTransitionEvents.id, malformedVerdict.id));
    await expectHold(malformed);
  }, 240000);
});
