import { createHash } from "node:crypto";
import { z } from "zod";
import type { CheckpointEvidenceEnvelope } from "./checkpoint-evidence.js";

export const DECISION_GATE_SIGNATURE_VERSION = "dg.sig.v1" as const;
export const MAX_FAILING_CHECK_IDS = 8;
export const MAX_MACHINE_STRING_BYTES = 128;

export type DecisionGate = "A" | "C";
export type DecisionGateStepKind = "agent" | "tool" | "control";
export type DecisionGateWorkflowMode = "static_dag" | "dynamic_owner_plan";

export interface DecisionGateSignatureInput {
  gate: DecisionGate;
  runStatus: string;
  stepStatus: string;
  errorCode: string | null;
  errorCategory: string | null;
  failingCheckIds: readonly string[];
  hasArtifacts: boolean;
  livenessAlive: boolean;
  stepKind: DecisionGateStepKind;
  workflowMode: DecisionGateWorkflowMode;
}

export interface CanonicalSignature {
  errorCategory: string;
  errorCode: string;
  failingCheckIds: readonly string[];
  gate: DecisionGate;
  hasArtifacts: boolean;
  livenessAlive: boolean;
  runStatus: string;
  stepKind: DecisionGateStepKind;
  stepStatus: string;
  workflowMode: DecisionGateWorkflowMode;
}

export type DecisionGateSignatureResult =
  | { promotable: true; signatureKey: string; canonical: CanonicalSignature }
  | { promotable: false; reasonCode: string };

function isSafeMachineString(value: string): boolean {
  return value.length > 0
    && Buffer.byteLength(value, "utf8") <= MAX_MACHINE_STRING_BYTES
    && !/[\s\x00-\x1f\x7f]/.test(value)
    && !value.includes("://");
}

const machineStringSchema = z.string().refine(isSafeMachineString, { message: "invalid_machine_string" });

export const decisionGateSignatureInputSchema = z.object({
  gate: z.enum(["A", "C"]),
  runStatus: machineStringSchema,
  stepStatus: machineStringSchema,
  errorCode: machineStringSchema.nullable(),
  errorCategory: machineStringSchema.nullable(),
  failingCheckIds: z.array(machineStringSchema),
  hasArtifacts: z.boolean(),
  livenessAlive: z.boolean(),
  stepKind: z.enum(["agent", "tool", "control"]),
  workflowMode: z.enum(["static_dag", "dynamic_owner_plan"]),
}).strict();

const compareCodeUnits = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => compareCodeUnits(a, b))
        .map(([k, v]) => [k, canonicalizeValue(v)]),
    );
  }
  return value;
}

export function canonicalSignatureJson(canonical: CanonicalSignature): string {
  return JSON.stringify(canonicalizeValue(canonical));
}

function mapZodFailureReason(issues: readonly z.ZodIssue[]): string {
  for (const issue of issues) {
    if (issue.path[0] === "stepKind") return "invalid_step_kind";
    if (issue.path[0] === "workflowMode") return "invalid_workflow_mode";
    if (issue.message === "invalid_machine_string") return "invalid_machine_string";
  }
  return "invalid_signature_input";
}

export function buildDecisionGateSignature(
  input: DecisionGateSignatureInput | unknown,
): DecisionGateSignatureResult {
  const parsed = decisionGateSignatureInputSchema.safeParse(input);
  if (!parsed.success) {
    return { promotable: false, reasonCode: mapZodFailureReason(parsed.error.issues) };
  }
  const data = parsed.data;
  const uniqueChecks = [...new Set(data.failingCheckIds)].sort(compareCodeUnits);
  if (uniqueChecks.length > MAX_FAILING_CHECK_IDS) {
    return { promotable: false, reasonCode: "too_many_failing_checks" };
  }
  if ((data.errorCode === null || data.errorCode === "none") && uniqueChecks.length === 0) {
    return { promotable: false, reasonCode: "unclassified_failure" };
  }
  const canonical: CanonicalSignature = {
    errorCategory: data.errorCategory ?? "none",
    errorCode: data.errorCode ?? "none",
    failingCheckIds: uniqueChecks,
    gate: data.gate,
    hasArtifacts: data.hasArtifacts,
    livenessAlive: data.livenessAlive,
    runStatus: data.runStatus,
    stepKind: data.stepKind,
    stepStatus: data.stepStatus,
    workflowMode: data.workflowMode,
  };
  const digest = createHash("sha256").update(canonicalSignatureJson(canonical), "utf8").digest("hex").slice(0, 24);
  return { promotable: true, signatureKey: `${DECISION_GATE_SIGNATURE_VERSION}:${data.gate}:${digest}`, canonical };
}

export function extractDecisionGateSignatureFromEnvelope(input: {
  gate: DecisionGate;
  evidence: CheckpointEvidenceEnvelope;
  stepKind: DecisionGateStepKind | null | undefined;
  workflowMode: DecisionGateWorkflowMode | null | undefined;
}): DecisionGateSignatureResult {
  return buildDecisionGateSignature({
    gate: input.gate,
    runStatus: input.evidence.state.runStatus,
    stepStatus: input.evidence.state.stepStatus,
    errorCode: input.evidence.error.code,
    errorCategory: input.evidence.error.category ?? null,
    failingCheckIds: input.evidence.qaChecks.filter((check) => !check.ok).map((check) => check.id),
    hasArtifacts: input.evidence.artifacts.length > 0,
    livenessAlive: input.evidence.liveness.isAlive,
    stepKind: input.stepKind,
    workflowMode: input.workflowMode,
  });
}
