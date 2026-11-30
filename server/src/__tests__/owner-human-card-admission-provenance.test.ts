import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workflowStepRuns } from "@paperclipai/db";
import {
  seedCompanyWithMission,
  seedWorkflowDefinition,
  seedWorkflowRun,
  startExecutionDefinitionFixture,
  type ExecutionDefinitionFixtureDb,
} from "./helpers/workflow-execution-definition-fixture.js";
import { createWorkflowRunWithDefinition } from "../services/workflow/workflow-run-create.js";
import { evaluateOwnerHumanCardAdmission } from "../services/missions/owner-human-card-admission-guards.js";

const typedTransientFailure = { schemaVersion: 1, code: "timeout", retryability: "transient" } as const;
function retryEvidence(target: { workflowRunId: string; stepRunId: string; executionGeneration: number }) {
  return JSON.stringify({
    schemaVersion: 1, exhausted: true, cause: "retry_exhausted", attemptCount: 2,
    lastFailureCause: "typed timeout remained after bounded retries",
    attempts: [
      { action: "retry", outcome: "failed", cause: "typed timeout" },
      { action: "retry", outcome: "failed", cause: "typed timeout" },
    ],
    target,
  });
}

describe("owner human-card admission evidence provenance", () => {
  let fixture: ExecutionDefinitionFixtureDb;
  beforeAll(async () => {
    const started = await startExecutionDefinitionFixture("admission-provenance-");
    if (!started.supported) throw new Error(started.reason);
    fixture = started;
  }, 60_000);
  afterAll(async () => { await fixture.cleanup(); });

  async function seedLegacyRun() {
    const scope = await seedCompanyWithMission(fixture.sql, `AP${randomUUID().slice(0, 6)}`);
    const workflowId = await seedWorkflowDefinition(fixture.sql, {
      companyId: scope.companyId,
      stepsJson: [{ id: "collect", type: "tool", toolNames: ["collect"], onFailure: "retry", maxRetries: 2 }],
    });
    const workflowRunId = await seedWorkflowRun(fixture.sql, {
      workflowId, companyId: scope.companyId, missionId: scope.missionId, status: "failed", metadata: {},
    });
    const [stepRun] = await fixture.db.insert(workflowStepRuns).values({
      workflowRunId, stepId: "collect", status: "failed", retryCount: 2, executionGeneration: 0,
      metadata: { toolResult: { success: false, failure: typedTransientFailure } },
    }).returning({ id: workflowStepRuns.id });
    return { ...scope, workflowId, workflowRunId, stepRunId: stepRun!.id };
  }

  it("does not certify retry exhaustion from a mutable legacy current definition", async () => {
    const s = await seedLegacyRun();
    const result = await evaluateOwnerHumanCardAdmission(fixture.db, {
      companyId: s.companyId, missionId: s.missionId, decision: "request_input",
      evidence: retryEvidence({ workflowRunId: s.workflowRunId, stepRunId: s.stepRunId, executionGeneration: 0 }),
      authority: { targetKind: "oversight", agentId: s.agentId },
    });
    expect(result.accepted).toBe(false);
    if (!result.accepted) expect(result.guidance).toContain("frozen workflow definition cannot be verified");
  });

  it("rejects a failed_run input reference when the referenced current run did not fail", async () => {
    const scope = await seedCompanyWithMission(fixture.sql, `AX${randomUUID().slice(0, 6)}`);
    const workflowId = await seedWorkflowDefinition(fixture.sql, {
      companyId: scope.companyId, stepsJson: [],
      executionMode: null,
    });
    await fixture.sql`update workflow_definitions set run_inputs = ${JSON.stringify([{ key: "customer_csv", required: true }])}::jsonb where id = ${workflowId}`;
    const run = await createWorkflowRunWithDefinition(fixture.db, {
      workflowId, companyId: scope.companyId, missionId: scope.missionId, triggeredBy: "test", metadata: {},
    });
    await fixture.sql`update workflow_runs set status = 'completed' where id = ${run.id}`;
    const result = await evaluateOwnerHumanCardAdmission(fixture.db, {
      companyId: scope.companyId, missionId: scope.missionId, decision: "request_input",
      evidence: JSON.stringify({
        schemaVersion: 1, exhausted: true, cause: "missing_external_input", attemptCount: 0,
        lastFailureCause: "customer CSV is unavailable",
        humanRequiredCause: { kind: "missing_external_input", inputName: "customer_csv" },
        evidenceRef: { kind: "failed_run", id: run.id },
      }),
      authority: { targetKind: "oversight", agentId: scope.agentId },
    });
    expect(result.accepted).toBe(false);
    if (!result.accepted) expect(result.guidance).toContain("did not fail");
  });

  it("never converts missing or invalid evidence into an O admission for a no-run source issue", async () => {
    const scope = await seedCompanyWithMission(fixture.sql, `AO${randomUUID().slice(0, 6)}`);
    const result = await evaluateOwnerHumanCardAdmission(fixture.db, {
      companyId: scope.companyId, missionId: scope.missionId, decision: "request_input",
      evidence: "not-json",
      authority: { targetKind: "source_issue", sourceIssueId: randomUUID(), agentId: scope.agentId },
    });
    expect(result.accepted).toBe(false);
    if (!result.accepted) expect(result.causeCode).toBe("EVIDENCE_REQUIRED");
  });
});
