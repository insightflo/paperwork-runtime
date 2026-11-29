// server/src/services/workflow/workflow-core-client-s8c.ts
//
// [목적] crates/workflow-core Stage 8C Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/종료/JSON/shape 오류 시
//   폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { resolveRustBinary } from "../rust-binary-resolver.js";
import type {
  RunInputDerivationResult,
  WorkflowRunInputDeclaration,
} from "./run-input-derivations.js";
import type {
  WorkflowDefinitionStepWarning,
  WorkflowSelectorAwareStep,
} from "./definition-step-validation.js";
import type { WorkflowArtifactReferenceStep } from "./step-artifact-references.js";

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

/** `{ok:true}` 봉투 — validator 서브커맨드의 유일한 성공 shape. */
function okEnvelope(response: unknown): Shape<void> | null {
  return isRecord(response) && response.ok === true ? { value: undefined } : null;
}

/** `{videoId:string|null}` — videoId 키 자체가 없으면 계약 밖이다. */
function videoIdField(response: unknown): Shape<string | null> | null {
  if (!isRecord(response) || !("videoId" in response)) return null;
  const videoId = response.videoId;
  if (videoId !== null && typeof videoId !== "string") return null;
  return { value: videoId };
}

/** apply-run-input-derivations 의 status 분기를 선언 타입 그대로만 수용한다. */
function derivationResult(response: unknown): Shape<RunInputDerivationResult> | null {
  if (!isRecord(response)) return null;
  if (response.status === "ok") {
    if (!isRecord(response.metadata)) return null;
    return { value: { status: "ok", metadata: response.metadata } };
  }
  if (response.status === "error") {
    // Rust 는 선언에 key 가 없으면 error arm 의 key 를 생략한다(구 derivationError 계약).
    if (typeof response.message !== "string"
      || (response.key !== undefined && typeof response.key !== "string")) return null;
    return { value: { status: "error", key: response.key, message: response.message } };
  }
  return null;
}

function isDefinitionStepWarning(raw: unknown): raw is WorkflowDefinitionStepWarning {
  return isRecord(raw)
    && raw.kind === "workproduct_selector_missing"
    && (raw.stepId === undefined || typeof raw.stepId === "string")
    && typeof raw.referencedStepId === "string"
    && typeof raw.message === "string";
}

function warningsField(response: unknown): Shape<WorkflowDefinitionStepWarning[]> | null {
  const warnings = isRecord(response) ? response.warnings : undefined;
  if (!Array.isArray(warnings) || !warnings.every(isDefinitionStepWarning)) return null;
  // Rust 는 id 없는 step 의 stepId 키를 생략한다 — TS 소비자가 키 존재 여부를 일관되게 보게 보정한다.
  return { value: warnings.map((raw) => ({ stepId: undefined, ...(raw as Record<string, unknown>) })) as WorkflowDefinitionStepWarning[] };
}

export type DefinitionStepWarningSummaryItem = Pick<
  WorkflowDefinitionStepWarning,
  "kind" | "stepId" | "referencedStepId"
>;

const SUMMARY_KEYS = new Set(["kind", "stepId", "referencedStepId"]);

/** summary 요소 — TS 반환 계약의 세 필드를 모두 갖추고 추가 키가 없어야 한다. */
function summaryItem(raw: unknown): DefinitionStepWarningSummaryItem | null {
  if (!isRecord(raw) || !Object.keys(raw).every((key) => SUMMARY_KEYS.has(key))) return null;
  // Rust 는 id 없는 step 의 stepId 키를 생략해 직렬화한다 — 부재/undefined 를 허용한다.
  if (raw.kind !== "workproduct_selector_missing"
    || (raw.stepId !== undefined && typeof raw.stepId !== "string")
    || typeof raw.referencedStepId !== "string") {
    return null;
  }
  return {
    kind: raw.kind,
    stepId: raw.stepId,
    referencedStepId: raw.referencedStepId,
  };
}

function summaryField(response: unknown): Shape<DefinitionStepWarningSummaryItem[]> | null {
  const summary = isRecord(response) ? response.summary : undefined;
  if (!Array.isArray(summary)) return null;
  const items: DefinitionStepWarningSummaryItem[] = [];
  for (const raw of summary) {
    const item = summaryItem(raw);
    if (item === null) return null;
    items.push(item);
  }
  return { value: items };
}

export function extractYoutubeVideoIdViaRust(value: string): string | null {
  return runRustStrict("extract-youtube-video-id", { value }, videoIdField);
}

export function validateRunInputDeclarationsViaRust(
  runInputs: readonly WorkflowRunInputDeclaration[] | undefined,
): void {
  runRustStrict("validate-run-input-declarations", { runInputs }, okEnvelope);
}

export function applyRunInputDerivationsViaRust(
  runInputs: readonly WorkflowRunInputDeclaration[] | undefined,
  metadata: Record<string, unknown> | undefined,
): RunInputDerivationResult {
  return runRustStrict("apply-run-input-derivations", { runInputs, metadata }, derivationResult);
}

export function validateWorkflowDefinitionStepsViaRust(
  steps: readonly WorkflowArtifactReferenceStep[] | undefined,
): void {
  runRustStrict("validate-definition-steps", { steps }, okEnvelope);
}

export function findWorkflowDefinitionStepWarningsViaRust(
  steps: readonly WorkflowSelectorAwareStep[],
): WorkflowDefinitionStepWarning[] {
  return runRustStrict("definition-step-warnings", { steps }, warningsField);
}

export function summarizeDefinitionStepWarningsViaRust(
  warnings: readonly WorkflowDefinitionStepWarning[],
): DefinitionStepWarningSummaryItem[] {
  return runRustStrict("summarize-step-warnings", { warnings }, summaryField);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function extractYoutubeVideoIdWithNodeFallback(
  value: string,
): Promise<string | null> {
  return extractYoutubeVideoIdViaRust(value);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function validateRunInputDeclarationsWithNodeFallback(
  runInputs: readonly WorkflowRunInputDeclaration[] | undefined,
): Promise<void> {
  validateRunInputDeclarationsViaRust(runInputs);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function applyRunInputDerivationsWithNodeFallback(
  runInputs: readonly WorkflowRunInputDeclaration[] | undefined,
  metadata: Record<string, unknown> | undefined,
): Promise<RunInputDerivationResult> {
  return applyRunInputDerivationsViaRust(runInputs, metadata);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function validateWorkflowDefinitionStepsWithNodeFallback(
  steps: readonly WorkflowArtifactReferenceStep[] | undefined,
): Promise<void> {
  validateWorkflowDefinitionStepsViaRust(steps);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function findWorkflowDefinitionStepWarningsWithNodeFallback(
  steps: readonly WorkflowSelectorAwareStep[],
): Promise<WorkflowDefinitionStepWarning[]> {
  return findWorkflowDefinitionStepWarningsViaRust(steps);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function summarizeDefinitionStepWarningsWithNodeFallback(
  warnings: readonly WorkflowDefinitionStepWarning[],
): Promise<DefinitionStepWarningSummaryItem[]> {
  return summarizeDefinitionStepWarningsViaRust(warnings);
}
