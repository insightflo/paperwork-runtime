import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { issues, operatorDecisions, type Db } from "@paperclipai/db";
import { lockMissionTerminalFence } from "./terminal-cleanup-fence.js";
import { assertOperatorDecisionMissionsOpen } from "./operator-decision-mission-scope.js";

/** Display text budget; must match the redispatch budget in heartbeat.ts. */
const MISSING_EVIDENCE_CARD_BUDGET = 2;

export interface MissingEvidenceCardEntry {
  companyId: string;
  issueId: string;
  agentId: string;
  missionId: string | null;
  attempt: number;
  requiredAction: string;
}

export type MissingEvidenceCardOutcome = "inserted" | "replayed";

export function missingEvidenceRequestKey(issueId: string) {
  return `missing-evidence:${issueId}`;
}

export function missingEvidenceCardRequestHash(issueId: string, requiredAction: string) {
  const requestKey = missingEvidenceRequestKey(issueId);
  return createHash("sha256")
    .update(JSON.stringify({ requestKey, issueId, requiredAction }), "utf8")
    .digest("hex");
}

function missingEvidenceCardValues(entry: MissingEvidenceCardEntry, requestKey: string, requestHash: string) {
  return {
    companyId: entry.companyId,
    requestKey,
    requestHash,
    schemaVersion: 1 as const,
    status: "pending" as const,
    priority: "high" as const,
    interactionType: "single_select" as const,
    title: "Completion evidence missing after successful runs",
    description: entry.requiredAction,
    sourceType: "issue",
    sourceId: entry.issueId,
    sourceContext: { missionId: null, workflowId: null, workflowRunId: null, artifactRefs: [] as never[] },
    issueId: entry.issueId,
    requestedByAgentId: entry.agentId,
    definition: {
      options: [
        {
          id: "redispatch-once",
          label: "Re-dispatch once more",
          description: "Queue one more execution attempt for the assignee.",
          facts: [
            { label: "Required action", value: entry.requiredAction, status: "known" as const },
            { label: "Attempts already made", value: String(entry.attempt), status: "known" as const },
          ],
          evidenceRefs: [],
        },
        {
          id: "block-issue",
          label: "Block the issue",
          description: "Keep the issue blocked until a human unblocks it.",
          facts: [
            { label: "Required action", value: entry.requiredAction, status: "known" as const },
          ],
          evidenceRefs: [],
        },
        {
          id: "cancel-issue",
          label: "Cancel the issue",
          description: "Cancel the issue as unfinishable.",
          facts: [
            { label: "Required action", value: entry.requiredAction, status: "known" as const },
          ],
          evidenceRefs: [],
        },
      ],
      actions: [
        { id: "apply", label: "Apply selected option", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true },
      ],
      selection: { min: 1, max: 1 },
      comment: { mode: "optional" as const, label: null, placeholder: null, maxLength: 2000 },
      approvedScope: [],
      forbiddenScope: [],
      humanReview: {
        schemaVersion: "human-review-v1" as const,
        decisionSubject: `Issue ${entry.issueId} repeatedly finished runs without registering the required completion evidence`,
        evidence: [],
        interpretation: `The assignee succeeded ${entry.attempt} runs but registered none of the required work products. Auto re-dispatch stopped after the budget (${MISSING_EVIDENCE_CARD_BUDGET}).`,
        impact: {
          ifApproved: "The selected option is applied by an operator-driven flow.",
          ifRejected: "The issue stays as-is (not auto-completed) until a human acts.",
          ifWrong: "A wrong option could cancel or block work that only needed a different evidence format.",
        },
        unresolvedFacts: ["Why the assignee does not register the required work product"],
        questions: ["Is the required evidence list still accurate for this issue?"],
        recommendedNextStep: entry.requiredAction,
        requiredReviewer: "operator",
      },
    },
  };
}

/**
 * Insert the missing-evidence exception card under the shared per-mission terminal fence.
 * Replay of an already-applied request key returns "replayed" even on terminal missions;
 * a genuinely new write on a terminal mission throws the shared terminal rejection.
 */
export async function insertMissingEvidenceOperatorCard(
  db: Db,
  entry: MissingEvidenceCardEntry,
): Promise<MissingEvidenceCardOutcome> {
  return db.transaction(async (tx) => {
    const [issue] = await tx.select({ missionId: issues.missionId }).from(issues).where(and(
      eq(issues.companyId, entry.companyId), eq(issues.id, entry.issueId)));
    const missionIds = [...new Set([entry.missionId, issue?.missionId ?? null]
      .filter((value): value is string => Boolean(value)))].sort();
    for (const missionId of missionIds) await lockMissionTerminalFence(tx, entry.companyId, missionId);
    const requestKey = missingEvidenceRequestKey(entry.issueId);
    const requestHash = missingEvidenceCardRequestHash(entry.issueId, entry.requiredAction);
    const existing = await tx.select({ id: operatorDecisions.id }).from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, entry.companyId), eq(operatorDecisions.requestKey, requestKey)));
    if (existing.length > 0) return "replayed";
    if (missionIds.length > 0) await assertOperatorDecisionMissionsOpen(tx, entry.companyId, missionIds);
    const inserted = await tx.insert(operatorDecisions)
      .values(missingEvidenceCardValues(entry, requestKey, requestHash))
      .onConflictDoNothing({ target: [operatorDecisions.companyId, operatorDecisions.requestKey] })
      .returning({ id: operatorDecisions.id });
    return inserted.length > 0 ? "inserted" : "replayed";
  });
}
