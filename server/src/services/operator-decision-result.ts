import { createHash } from "node:crypto";
import { createOperatorDecisionSchema, deriveOperatorDecisionResult } from "@paperclipai/shared/validators/operator-decision";
import type {
  CreateOperatorDecisionInput,
  OperatorDecisionDefinition,
  OperatorDecisionResult,
} from "@paperclipai/shared/types/operator-decision";
import { unprocessable } from "../errors.js";
import { canonicalUuidText } from "./missions/mission-identity.js";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}


function canonicalLinkUuid(value: unknown, field: string): unknown {
  if (value == null) return value;
  const canonical = canonicalUuidText(value);
  if (!canonical) throw unprocessable(`${field} must be a UUID`, { code: "operator_decision_uuid_invalid", field });
  return canonical;
}

function canonicalizeCreateMissionLinks(input: CreateOperatorDecisionInput): CreateOperatorDecisionInput {
  const source = { ...input.sourceContext } as Record<string, unknown>;
  for (const field of ["missionId", "workflowRunId", "workflowStepRunId"]) {
    if (field in source) source[field] = canonicalLinkUuid(source[field], `sourceContext.${field}`);
  }
  const snapshot = source.targetSnapshot;
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const target = { ...(snapshot as Record<string, unknown>) };
    for (const field of ["issueId", "workflowRunId", "stepRunId"]) {
      if (field in target) target[field] = canonicalLinkUuid(target[field], `sourceContext.targetSnapshot.${field}`);
    }
    source.targetSnapshot = target;
  }
  return { ...input, issueId: canonicalLinkUuid(input.issueId, "issueId") as typeof input.issueId,
    sourceContext: source as unknown as CreateOperatorDecisionInput["sourceContext"] };
}

export function validateAndHashOperatorDecisionCreate(input: unknown): {
  input: CreateOperatorDecisionInput;
  requestHash: string;
} {
  const validated = canonicalizeCreateMissionLinks(createOperatorDecisionSchema.parse(input) as CreateOperatorDecisionInput);
  const canonicalJson = JSON.stringify(canonicalize(validated));
  return {
    input: validated,
    requestHash: createHash("sha256").update(canonicalJson, "utf8").digest("hex"),
  };
}

export function validateOperatorDecisionResult(
  definition: OperatorDecisionDefinition,
  input: unknown,
): OperatorDecisionResult {
  return deriveOperatorDecisionResult(definition, input);
}

export function sameOperatorDecisionResult(
  left: OperatorDecisionResult | null,
  right: OperatorDecisionResult,
): boolean {
  if (!left) return false;
  return left.actionId === right.actionId &&
    left.outcome === right.outcome &&
    left.comment === right.comment &&
    left.selectedOptionIds.length === right.selectedOptionIds.length &&
    left.selectedOptionIds.every((id, index) => id === right.selectedOptionIds[index]);
}
