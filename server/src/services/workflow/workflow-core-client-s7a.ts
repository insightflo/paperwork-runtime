// server/src/services/workflow/workflow-core-client-s7a.ts
//
// [목적] crates/workflow-core Stage 7A/7C Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/종료/JSON/shape 오류 시
//   폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { resolveRustBinary } from "../rust-binary-resolver.js";
import type {
  WorkflowArtifactReferenceStep,
  WorkflowToolReferenceError,
} from "./step-artifact-references.js";
import type {
  StructuralGateProducerToken,
  StructuralGateStep,
} from "./control-flow/structural-gate.js";
import type { StructuralTopologyStep } from "./control-flow/structural-topology.js";
import type { StepEligibilityBlocker, StepHistory } from "./resume/types.js";
import type { WorkflowStep } from "./dag-engine.js";

const TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

type Shape<T> = { value: T };

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => Shape<T> | null,
): T {
  const bin = resolveRustBinary("PAPERCLIP_WORKFLOW_CORE_BIN", "workflow-core", "paperclip-workflow-core");
  const result = spawnSync(bin, [subcommand], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    maxBuffer: MAX_BUFFER_BYTES,
    timeout: TIMEOUT_MS,
  });
  if (result.error) {
    throw new Error(`[workflow-core] spawn_error (${subcommand}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim();
    throw new Error(stderr || `[workflow-core] exit_${result.status ?? "signal"} (${subcommand})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout));
  } catch {
    throw new Error(`[workflow-core] bad_json (${subcommand})`);
  }
  const shaped = validateShape(parsed);
  if (shaped === null) {
    throw new Error(`[workflow-core] bad_shape (${subcommand})`);
  }
  return shaped.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function stringArrayField(response: unknown, key: string): Shape<string[]> | null {
  const value = isRecord(response) ? response[key] : undefined;
  return isStringArray(value) ? { value } : null;
}

function booleanField(response: unknown, key: string): Shape<boolean> | null {
  const value = isRecord(response) ? response[key] : undefined;
  return typeof value === "boolean" ? { value } : null;
}

function toolReferenceErrorsShape(response: unknown): Shape<WorkflowToolReferenceError[]> | null {
  const errors = isRecord(response) ? response.errors : undefined;
  if (!Array.isArray(errors)) return null;
  const out: WorkflowToolReferenceError[] = [];
  for (const raw of errors) {
    if (!isRecord(raw)
      || (raw.stepId !== undefined && typeof raw.stepId !== "string")
      || typeof raw.referencedStepId !== "string"
      || (raw.reason !== "unknown_step" && raw.reason !== "not_ancestor")) {
      return null;
    }
    out.push({ stepId: undefined, ...raw } as unknown as WorkflowToolReferenceError);
  }
  return { value: out };
}

function producerTokenShape(response: unknown): Shape<StructuralGateProducerToken | null> | null {
  if (!isRecord(response) || !("token" in response)) return null;
  if (response.token === null) return { value: null };
  const token = response.token;
  if (!isRecord(token)
    || typeof token.producerStepId !== "string"
    || typeof token.iterationIndex !== "number"
    || !Number.isInteger(token.iterationIndex)
    || typeof token.completedAt !== "string") {
    return null;
  }
  return { value: {
    producerStepId: token.producerStepId,
    iterationIndex: token.iterationIndex,
    completedAt: token.completedAt,
  } };
}

const STEP_ELIGIBILITY_BLOCKERS: ReadonlySet<string> = new Set<StepEligibilityBlocker>([
  "unsupported_status",
  "active_work",
  "executed_step",
  "external_effect_unknown",
  "control_tool_effects_unverified",
]);

function eligibilityShape(response: unknown): Shape<StepEligibilityBlocker | null> | null {
  if (!isRecord(response) || !("blocker" in response)) return null;
  const blocker = response.blocker;
  if (blocker === null) return { value: null };
  return typeof blocker === "string" && STEP_ELIGIBILITY_BLOCKERS.has(blocker)
    ? { value: blocker as StepEligibilityBlocker }
    : null;
}

function permutedStepsShape<T extends { id: string }>(
  steps: readonly T[],
  response: unknown,
): Shape<T[]> | null {
  const raw = isRecord(response) ? response.steps : undefined;
  if (!Array.isArray(raw) || raw.length !== steps.length) return null;
  const pool = new Map<string, T[]>();
  for (const step of steps) {
    const bucket = pool.get(step.id);
    if (bucket) bucket.push(step);
    else pool.set(step.id, [step]);
  }
  const out: T[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string") return null;
    const step = pool.get(item.id)?.shift();
    if (!step) return null;
    out.push(step);
  }
  return { value: out };
}

export function collectArtifactReferencesViaRust(value: unknown, result?: Set<string>): Set<string> {
  const references = runRustStrict("artifact-references", { value }, (response) =>
    stringArrayField(response, "references"));
  const out = result ?? new Set<string>();
  for (const id of references) out.add(id);
  return out;
}

export function collectAncestorStepIdsViaRust(
  currentStepId: string,
  steps: readonly WorkflowArtifactReferenceStep[],
): Set<string> {
  return new Set(runRustStrict("ancestor-step-ids", { currentStepId, steps }, (response) =>
    stringArrayField(response, "ancestors")));
}

export function findWorkflowToolReferenceErrorsViaRust(
  steps: readonly WorkflowArtifactReferenceStep[],
): WorkflowToolReferenceError[] {
  return runRustStrict("tool-reference-errors", { steps }, toolReferenceErrorsShape);
}

export function readStructuralGateProducerTokenViaRust(
  value: unknown,
): StructuralGateProducerToken | null {
  return runRustStrict("gate-producer-token", { value }, producerTokenShape);
}

export function sameStructuralGateProducerTokenViaRust(
  left: StructuralGateProducerToken | null,
  right: StructuralGateProducerToken | null,
): boolean {
  return runRustStrict("same-producer-token", { left, right }, (response) =>
    booleanField(response, "same"));
}

export function isStructuralGateStepViaRust(
  step: StructuralGateStep | null | undefined,
): boolean {
  return runRustStrict("is-structural-gate", { step }, (response) =>
    booleanField(response, "isGate"));
}

export function getStructuralTopologyErrorsViaRust(steps: StructuralTopologyStep[]): string[] {
  return runRustStrict("structural-topology-errors", { steps }, (response) =>
    stringArrayField(response, "errors"));
}

export function checkStepEligibilityViaRust(history: StepHistory): StepEligibilityBlocker | null {
  return runRustStrict("check-step-eligibility", { history }, eligibilityShape);
}

export function sortWorkflowStepsByPriorityViaRust(steps: WorkflowStep[]): WorkflowStep[] {
  return runRustStrict("sort-steps-by-priority", { steps }, (response) =>
    permutedStepsShape(steps, response));
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function collectArtifactReferencesWithNodeFallback(
  value: unknown,
  result?: Set<string>,
): Promise<Set<string>> {
  return collectArtifactReferencesViaRust(value, result);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function collectAncestorStepIdsWithNodeFallback(
  currentStepId: string,
  steps: readonly WorkflowArtifactReferenceStep[],
): Promise<Set<string>> {
  return collectAncestorStepIdsViaRust(currentStepId, steps);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function findWorkflowToolReferenceErrorsWithNodeFallback(
  steps: readonly WorkflowArtifactReferenceStep[],
): Promise<WorkflowToolReferenceError[]> {
  return findWorkflowToolReferenceErrorsViaRust(steps);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function readStructuralGateProducerTokenWithNodeFallback(
  value: unknown,
): Promise<StructuralGateProducerToken | null> {
  return readStructuralGateProducerTokenViaRust(value);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function sameStructuralGateProducerTokenWithNodeFallback(
  left: StructuralGateProducerToken | null,
  right: StructuralGateProducerToken | null,
): Promise<boolean> {
  return sameStructuralGateProducerTokenViaRust(left, right);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function isStructuralGateStepWithNodeFallback(
  step: StructuralGateStep | null | undefined,
): Promise<boolean> {
  return isStructuralGateStepViaRust(step);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function getStructuralTopologyErrorsWithNodeFallback(
  steps: StructuralTopologyStep[],
): Promise<string[]> {
  return getStructuralTopologyErrorsViaRust(steps);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function checkStepEligibilityWithNodeFallback(
  history: StepHistory,
): Promise<StepEligibilityBlocker | null> {
  return checkStepEligibilityViaRust(history);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function sortWorkflowStepsByPriorityWithNodeFallback(
  steps: WorkflowStep[],
): Promise<WorkflowStep[]> {
  return sortWorkflowStepsByPriorityViaRust(steps);
}
