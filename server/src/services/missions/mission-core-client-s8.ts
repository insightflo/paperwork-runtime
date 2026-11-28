// server/src/services/missions/mission-core-client-s8.ts
//
// [목적] crates/mission-core Stage 7B/8B Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/종료/JSON/shape 오류 시
//   폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { resolveRustBinary } from "../rust-binary-resolver.js";
import type { HermesOpsMode, MissionExecutionAssigneeAgent } from "./agent-role-boundaries.js";
import type { WorkflowStep } from "../workflow/dag-engine.js";

const TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

type Shape<T> = { value: T };
type PlanUnit = Record<string, unknown>;
type DeliveryGateInput = {
  dependencyStepIds: string[];
  agentId: string;
  definitionName?: string;
};
type DeliveryGateStep = WorkflowStep & { readonly qaType: "delivery" };

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => Shape<T> | null,
): T {
  const bin = resolveRustBinary("PAPERCLIP_MISSION_CORE_BIN", "mission-core", "paperclip-mission-core");
  const result = spawnSync(bin, [subcommand], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    maxBuffer: MAX_BUFFER_BYTES,
    timeout: TIMEOUT_MS,
  });
  if (result.error) {
    throw new Error(`[mission-core] spawn_error (${subcommand}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim();
    throw new Error(stderr || `[mission-core] exit_${result.status ?? "signal"} (${subcommand})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout));
  } catch {
    throw new Error(`[mission-core] bad_json (${subcommand})`);
  }
  const shaped = validateShape(parsed);
  if (shaped === null) {
    throw new Error(`[mission-core] bad_shape (${subcommand})`);
  }
  return shaped.value;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function booleanShape(response: unknown): Shape<boolean> | null {
  return typeof response === "boolean" ? { value: response } : null;
}

function stringArrayShape(response: unknown): Shape<string[]> | null {
  return isStringArray(response) ? { value: response } : null;
}

const HERMES_OPS_MODES: ReadonlySet<string> = new Set(["advisor", "supervision", "relay", "admin"]);

function hermesOpsModeShape(response: unknown): Shape<HermesOpsMode> | null {
  return typeof response === "string" && HERMES_OPS_MODES.has(response)
    ? { value: response as HermesOpsMode }
    : null;
}

function deliveryGateStepShape(response: unknown): Shape<DeliveryGateStep> | null {
  const valid = isObjectRecord(response)
    && response.id === "delivery-verification-gate"
    && typeof response.name === "string"
    && response.qaType === "delivery"
    && (response.agentId === undefined || typeof response.agentId === "string")
    && (response.dependencies === undefined || isStringArray(response.dependencies))
    && response.graphWorkProductRequired === false
    && typeof response.description === "string";
  return valid ? { value: response as unknown as DeliveryGateStep } : null;
}

export function isMissionExecutionLiaisonAgentViaRust(agent: MissionExecutionAssigneeAgent): boolean {
  return runRustStrict("is-liaison-agent", { agent }, booleanShape);
}

export function resolveHermesOpsModeViaRust(agent: MissionExecutionAssigneeAgent): HermesOpsMode {
  return runRustStrict("resolve-hermes-ops-mode", { agent }, hermesOpsModeShape);
}

export function validateDeclaredStructuralPlanViaRust(
  units: PlanUnit[],
  draftSteps: PlanUnit[] = [],
): string[] {
  return runRustStrict("validate-declared-structural-plan", { units, draftSteps }, stringArrayShape);
}

export function buildDeliveryVerificationCriteriaViaRust(): string {
  return runRustStrict("delivery-build-criteria", {}, (response) =>
    typeof response === "string" && response.startsWith("Delivery Verification:")
      ? { value: response }
      : null);
}

export function synthesizeDeliveryVerificationGateStepViaRust(input: DeliveryGateInput): DeliveryGateStep {
  return runRustStrict("delivery-synthesize-gate-step", { input }, deliveryGateStepShape);
}

export function renderMissionPlanUnitContractLinesViaRust(unit: PlanUnit): string[] {
  return runRustStrict("plan-unit-contract-lines", { unit }, stringArrayShape);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function isMissionExecutionLiaisonAgentWithNodeFallback(
  agent: MissionExecutionAssigneeAgent,
): Promise<boolean> {
  return isMissionExecutionLiaisonAgentViaRust(agent);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function resolveHermesOpsModeWithNodeFallback(
  agent: MissionExecutionAssigneeAgent,
): Promise<HermesOpsMode> {
  return resolveHermesOpsModeViaRust(agent);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function validateDeclaredStructuralPlanWithNodeFallback(
  units: PlanUnit[],
  draftSteps: PlanUnit[] = [],
): Promise<string[]> {
  return validateDeclaredStructuralPlanViaRust(units, draftSteps);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function buildDeliveryVerificationCriteriaWithNodeFallback(): Promise<string> {
  return buildDeliveryVerificationCriteriaViaRust();
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function synthesizeDeliveryVerificationGateStepWithNodeFallback(
  input: DeliveryGateInput,
): Promise<DeliveryGateStep> {
  return synthesizeDeliveryVerificationGateStepViaRust(input);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function formatMissionPlanUnitContractLinesWithNodeFallback(unit: PlanUnit): Promise<string[]> {
  return renderMissionPlanUnitContractLinesViaRust(unit);
}
