import { describe, expect, it } from "vitest";
import type { QaCorrectionDb } from "../services/workflow/control-flow/qa-correction-authority.js";
import { readQaCorrectionCommitBindings } from "../services/workflow/control-flow/qa-correction-binding.js";
import { readIssuedQaCorrectionFollowup } from "../services/workflow/control-flow/qa-correction-followup.js";
import type {
  QaCorrectionApplied, QaCorrectionAttempt, QaCorrectionFollowup, QaCorrectionPreparation,
} from "../services/workflow/control-flow/qa-correction-contract.js";
import type { IssuedQaCorrection } from "../services/workflow/control-flow/qa-correction-reader.js";

const id = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;
const hash = "a".repeat(64);
const timestamp = "2026-10-19T00:00:00.000Z";
const attempt = (stepRunId: string, issueId: string, stepId: string): QaCorrectionAttempt => ({
  stepRunId, stepId, issueId, executionGeneration: 1, retryCount: 0, iterationIndex: 0,
});
const producer = attempt(id(11), id(12), "produce");

function preparation(overrides: Partial<QaCorrectionPreparation> = {}): QaCorrectionPreparation {
  return {
    schemaVersion: "workflow.qa-correction.prepare.v1",
    correctionId: id(1), companyId: id(2), missionId: id(3), workflowRunId: id(4), dispatchAuthorityVersion: 1,
    producer,
    authority: {
      kind: "workflow_qa", toolEvidence: null,
      verdicts: [{ eventId: id(21), heartbeatRunId: id(22), qa: attempt(id(23), id(24), "qa"), remediationsHash: hash }],
    },
    sources: [{ productId: id(31), provenance: { kind: "registered_legacy" } }],
    bindings: [],
    preparedAt: timestamp,
    ...overrides,
  };
}

function dbReturning(rows: unknown[]) {
  const counter = { selectCalls: 0 };
  const db = {
    select: () => {
      counter.selectCalls += 1;
      return { from: () => ({ where: async () => rows }) };
    },
  } as unknown as QaCorrectionDb;
  return { db, counter };
}

function bindingRow(p: QaCorrectionPreparation, bindingId: string, consumer: QaCorrectionAttempt, generation: number | null) {
  return {
    row: {
      id: bindingId, companyId: p.companyId, workflowRunId: p.workflowRunId,
      consumerStepRunId: consumer.stepRunId, referencedStepId: p.producer.stepId,
      workProductId: id(31), sourceExecutionGeneration: generation,
    },
    resolvedAt: `resolved-${bindingId}`,
  };
}

describe("workflow engine read-only query batching", () => {
  it("reads QA correction commit bindings in one query while preserving preparation order", async () => {
    const firstConsumer = attempt(id(41), id(42), "consume");
    const secondConsumer = attempt(id(43), id(44), "consume");
    const first = id(51), second = id(52);
    const p = preparation({ bindings: [
      { bindingId: first, consumer: firstConsumer, referencedStepId: "produce", expectedProductId: id(31) },
      { bindingId: second, consumer: secondConsumer, referencedStepId: "produce", expectedProductId: id(31) },
    ] });
    const { db, counter } = dbReturning([
      bindingRow(p, second, secondConsumer, 1),
      bindingRow(p, first, firstConsumer, null),
    ]);

    const snapshots = await readQaCorrectionCommitBindings(db, p);

    expect(counter.selectCalls).toBe(1);
    expect(snapshots).toEqual([
      { bindingId: first, sourceExecutionGeneration: null, resolvedAt: `resolved-${first}` },
      { bindingId: second, sourceExecutionGeneration: 1, resolvedAt: `resolved-${second}` },
    ]);
  });

  it("does not query commit bindings when the preparation has none", async () => {
    const { db, counter } = dbReturning([]);
    await expect(readQaCorrectionCommitBindings(db, preparation())).resolves.toEqual([]);
    expect(counter.selectCalls).toBe(0);
  });

  it("reads QA correction followup events in one query and selects the exact matching request", async () => {
    const p = preparation();
    const target = attempt(id(41), id(42), "consume");
    const revisionId = id(61), appliedEventId = id(81), requestId = id(71);
    const matchingEventId = id(91), otherEventId = id(92), otherRequestId = id(72);
    const followup: QaCorrectionFollowup = {
      schemaVersion: "workflow.qa-correction.followup.v1", requestId, correctionId: p.correctionId,
      appliedEventId, operation: "recheck", target, dispatchAuthorityVersion: 1, revisionIds: [revisionId],
    };
    const otherFollowup: QaCorrectionFollowup = { ...followup, requestId: otherRequestId };
    const applied: QaCorrectionApplied = {
      schemaVersion: "workflow.qa-correction.applied.v1", correctionId: p.correctionId,
      preparationEventId: id(82), preparationHash: hash, sourceMeasuredEventId: id(83), sourceMeasuredHash: hash,
      revisions: [{
        revisionId, sourceProductId: id(31), workProductId: id(32), root: "/tmp/qa-correction",
        mainRelativePath: "index.html",
        files: [{ role: "main", relativePath: "index.html", sha256: hash, beforeSha256: hash, byteSize: 1 }],
      }],
      bindingChanges: [], qualityUseEvidenceRefId: null,
      followupEventIds: [matchingEventId, otherEventId], appliedAt: timestamp,
    };
    const issued: IssuedQaCorrection = {
      preparation: p,
      sourceMeasured: {
        schemaVersion: "workflow.qa-correction.source-measured.v1",
        preparationEventId: id(82), preparationHash: hash,
        sources: [{ productId: id(31), files: [{ role: "main", relativePath: "index.html", sha256: hash, byteSize: 1 }] }],
        measuredAt: timestamp,
      },
      applied,
      followups: [followup, otherFollowup],
      sources: [],
      currentConsumption: "requires_current_authority_cancellation_and_byte_checks",
    };
    const eventRow = (eventId: string, payload: QaCorrectionFollowup) => ({
      id: eventId, companyId: p.companyId, workflowRunId: p.workflowRunId,
      workflowStepRunId: payload.target.stepRunId, eventType: "qa_correction_followup_requested", payload,
    });
    const { db, counter } = dbReturning([
      eventRow(otherEventId, otherFollowup),
      eventRow(matchingEventId, followup),
    ]);

    const selected = await readIssuedQaCorrectionFollowup(db, {
      companyId: p.companyId, workflowRunId: p.workflowRunId, appliedEventId, requestId,
    }, async () => issued);

    expect(counter.selectCalls).toBe(1);
    expect(selected.followupEventId).toBe(matchingEventId);
    expect(selected.revisions).toHaveLength(1);
    expect(selected.revisions[0]!.workflowProducer).toBeNull();
  });

  it("keeps the missing followup event failure closed after batching", async () => {
    const p = preparation();
    const target = attempt(id(41), id(42), "consume");
    const revisionId = id(61), appliedEventId = id(81), requestId = id(71), missingEventId = id(91);
    const followup: QaCorrectionFollowup = {
      schemaVersion: "workflow.qa-correction.followup.v1", requestId, correctionId: p.correctionId,
      appliedEventId, operation: "recheck", target, dispatchAuthorityVersion: 1, revisionIds: [revisionId],
    };
    const issued = {
      preparation: p,
      applied: { followupEventIds: [missingEventId] },
      followups: [followup],
    } as IssuedQaCorrection;
    const { db, counter } = dbReturning([]);

    await expect(readIssuedQaCorrectionFollowup(db, {
      companyId: p.companyId, workflowRunId: p.workflowRunId, appliedEventId, requestId,
    }, async () => issued)).rejects.toThrow("qa_correction_followup_record");
    expect(counter.selectCalls).toBe(1);
  });
});
