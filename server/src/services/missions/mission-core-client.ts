// server/src/services/missions/mission-core-client.ts
//
// [목적] crates/mission-core Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/종료/JSON/shape 오류 시
//   폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { resolveRustBinary } from "../rust-binary-resolver.js";
import type { NormalizeMissionPlanDependencyGraphResult } from "./mission-plan-dependency-graph.js";
import type { MissionQualityContract, MissionQualitySignals } from "./mission-quality-contract.js";
import type { RevisionReuseDiagnostic, RevisionReusePlanRecord } from "./revision-reuse-plan.js";
import type { WorkflowStep } from "../workflow/dag-engine.js";

const TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

type Shape<T> = { value: T };
type PlanUnit = Record<string, unknown>;
type DraftStep = string | Record<string, unknown>;
type RevisionReuseClosureResult =
  | { ok: true; closure: string[] }
  | { ok: false; diagnostics: RevisionReuseDiagnostic[] };

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => Shape<T> | null,
): T {
  const bin = resolveRustBinary("PAPERWORK_MISSION_CORE_BIN", "mission-core", "paperwork-mission-core");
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

function envelopeShape<T>(
  response: unknown,
  okCheck: (value: Record<string, unknown>) => boolean,
  readValue: (value: Record<string, unknown>) => T,
): Shape<T> | null {
  if (!isObjectRecord(response) || typeof response.ok !== "boolean") return null;
  if (response.ok) {
    return okCheck(response) ? { value: readValue(response) } : null;
  }
  return Array.isArray(response.diagnostics) ? { value: readValue(response) } : null;
}

function normalizeGraphShape(response: unknown): Shape<NormalizeMissionPlanDependencyGraphResult> | null {
  return envelopeShape(
    response,
    (value) => isObjectRecord(value.graph)
      && ["units", "draftSteps", "dependencyIndex", "materializedUnits", "materializedDependencyIndex"]
        .every((key) => Array.isArray((value.graph as Record<string, unknown>)[key])),
    (value) => value as unknown as NormalizeMissionPlanDependencyGraphResult,
  );
}

function qualityContractShape(response: unknown): Shape<MissionQualityContract> | null {
  const signals = isObjectRecord(response) ? response.signals : null;
  const valid = isObjectRecord(response)
    && typeof response.purpose === "string"
    && typeof response.targetUser === "string"
    && typeof response.useCase === "string"
    && isStringArray(response.mustDeliver)
    && isStringArray(response.failureCriteria)
    && isStringArray(response.evaluationAxes)
    && isStringArray(response.hardStopRules)
    && typeof response.underspecified === "boolean"
    && (response.clarifyNote === null || typeof response.clarifyNote === "string")
    && isObjectRecord(signals)
    && typeof signals.beginnerFacing === "boolean"
    && typeof signals.actionableReport === "boolean"
    && typeof signals.deepResearch === "boolean"
    && typeof signals.publishHtml === "boolean";
  return valid ? { value: response as unknown as MissionQualityContract } : null;
}

function reusePlanRecordShape(response: unknown): Shape<RevisionReusePlanRecord | null> | null {
  if (response === null) return { value: null };
  const valid = isObjectRecord(response)
    && typeof response.schemaVersion === "string"
    && typeof response.sourceWorkflowRunId === "string"
    && isStringArray(response.roots)
    && isStringArray(response.closureUnitIds);
  return valid ? { value: response as unknown as RevisionReusePlanRecord } : null;
}

function reuseClosureShape(response: unknown): Shape<RevisionReuseClosureResult> | null {
  return envelopeShape(
    response,
    (value) => isStringArray(value.closure),
    (value) => value as unknown as RevisionReuseClosureResult,
  );
}

export function normalizeMissionPlanDependencyGraphViaRust(
  selectedExecutionUnits: readonly PlanUnit[],
  draftSteps: readonly DraftStep[] = [],
): NormalizeMissionPlanDependencyGraphResult {
  return runRustStrict("normalize-dependency-graph", { units: selectedExecutionUnits, draftSteps }, normalizeGraphShape);
}

export function isMissionPlanUnitMaterializedViaRust(unit: PlanUnit): boolean {
  return runRustStrict("is-unit-materialized", { unit }, (response) =>
    typeof response === "boolean" ? { value: response } : null);
}

export function remapCanonicalDependenciesToStepIdsViaRust(
  units: readonly PlanUnit[],
  stepIds: readonly string[],
): string[][] {
  return runRustStrict("remap-to-step-ids", { units, stepIds }, (response) =>
    Array.isArray(response) && response.every(isStringArray) ? { value: response } : null);
}

export function extractMissionQualityContractViaRust(input: {
  missionGoal: string;
  missionTitle?: string | null;
  missionDescription?: string | null;
  qualitySignals?: Partial<MissionQualitySignals>;
}): MissionQualityContract {
  return runRustStrict("extract-quality-contract", input, qualityContractShape);
}

export function renderMissionQualityContractSectionViaRust(contract: MissionQualityContract): string[] {
  return runRustStrict("render-quality-contract-section", { contract }, (response) =>
    isStringArray(response) ? { value: response } : null);
}

export function parseMissionRevisionReusePlanRecordViaRust(refs: unknown): RevisionReusePlanRecord | null {
  return runRustStrict("parse-reuse-plan-record", { refs }, reusePlanRecordShape);
}

export function resolveMissionRevisionReuseClosureViaRust(
  sourceSteps: readonly WorkflowStep[],
  roots: readonly string[],
): RevisionReuseClosureResult {
  return runRustStrict("resolve-reuse-closure", { sourceSteps, roots }, reuseClosureShape);
}

export function buildCanonicalMissionRevisionDeltaViaRust(
  rawDelta: Record<string, unknown>,
  closureUnitIds: readonly string[],
): Record<string, unknown> {
  return runRustStrict("build-canonical-revision-delta", { rawDelta, closureUnitIds }, (response) =>
    isObjectRecord(response) ? { value: response } : null);
}

/** No-op kept only for backwards test-import compatibility. */
export function resetMissionCoreFallbackWarningsForTests(): void {}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function normalizeMissionPlanDependencyGraphWithNodeFallback(
  selectedExecutionUnits: readonly PlanUnit[],
  draftSteps: readonly DraftStep[] = [],
): Promise<NormalizeMissionPlanDependencyGraphResult> {
  return normalizeMissionPlanDependencyGraphViaRust(selectedExecutionUnits, draftSteps);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function isMissionPlanUnitMaterializedWithNodeFallback(unit: PlanUnit): Promise<boolean> {
  return isMissionPlanUnitMaterializedViaRust(unit);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function remapCanonicalDependenciesToStepIdsWithNodeFallback(
  units: readonly PlanUnit[],
  stepIds: readonly string[],
): Promise<string[][]> {
  return remapCanonicalDependenciesToStepIdsViaRust(units, stepIds);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function extractMissionQualityContractWithNodeFallback(
  input: Parameters<typeof extractMissionQualityContractViaRust>[0],
): Promise<MissionQualityContract> {
  return extractMissionQualityContractViaRust(input);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function renderMissionQualityContractSectionWithNodeFallback(
  contract: MissionQualityContract,
): Promise<string[]> {
  return renderMissionQualityContractSectionViaRust(contract);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function parseMissionRevisionReusePlanRecordWithNodeFallback(
  refs: unknown,
): Promise<RevisionReusePlanRecord | null> {
  return parseMissionRevisionReusePlanRecordViaRust(refs);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function resolveMissionRevisionReuseClosureWithNodeFallback(
  sourceSteps: readonly WorkflowStep[],
  roots: readonly string[],
): Promise<RevisionReuseClosureResult> {
  return resolveMissionRevisionReuseClosureViaRust(sourceSteps, roots);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function buildCanonicalMissionRevisionDeltaWithNodeFallback(
  rawDelta: Record<string, unknown>,
  closureUnitIds: readonly string[],
): Promise<Record<string, unknown>> {
  return buildCanonicalMissionRevisionDeltaViaRust(rawDelta, closureUnitIds);
}
