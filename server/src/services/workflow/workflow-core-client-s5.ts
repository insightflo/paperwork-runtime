import { spawnSync } from "node:child_process";
import type {
  EdgeBearingStep,
  PredFacts,
  StepActivation,
} from "./control-flow/edge-condition.js";
import { resolveRustBinary } from "../rust-binary-resolver.js";

/**
 * [목적] crates/workflow-core Stage 5 activate 서브커맨드의 동기(sync) Rust SSOT Node 브리지.
 *   step 배치를 1 spawn 으로 판정해 stepId → StepActivation 맵을 반환한다.
 *   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
 *   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
 * [주의] Rust 응답은 {activations:[…]} 봉투뿐이다. shape 불일치·개수 불일치·stepId echo
 *   어긋남은 전부 계약 위반으로 명시적 Error 가 된다. 응답 항목은 입력 순서 유지 계약이므로
 *   index 로 매칭한 뒤 stepId echo 를 교차 검증한다.
 * [수정시 영향] 호출처: deadlock-reconciler.ts, runnable-step-wakeups-reconciler.ts,
 *   dag-engine.ts, control-flow 러너들. shape 검증을 느슨히 하면 Rust SSOT 계약이 깨진 채
 *   결과가 흐른다.
 */

const TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => T | null,
): T {
  const bin = resolveRustBinary("PAPERWORK_WORKFLOW_CORE_BIN", "workflow-core", "paperwork-workflow-core");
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
  return shaped;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 계약: {steps:[EdgeBearingStep…], preds:{stepId:PredFacts}} →
//   {activations:[{stepId,runnable,skippable,waiting}]} — 입력 순서 그대로.
// 반환 Map 은 stepId 기준 — 호출자는 임의 step 의 판정을 O(1) 조회한다.
function activationsFromResponse(
  response: unknown,
  steps: ReadonlyArray<EdgeBearingStep>,
): Map<string, StepActivation> | null {
  if (!isPlainObject(response) || !Array.isArray(response.activations)
    || response.activations.length !== steps.length) {
    return null;
  }
  const out = new Map<string, StepActivation>();
  for (const [index, raw] of response.activations.entries()) {
    const step = steps[index]!;
    if (!isPlainObject(raw) || raw.stepId !== step.id
      || typeof raw.runnable !== "boolean"
      || typeof raw.skippable !== "boolean"
      || typeof raw.waiting !== "boolean") {
      return null;
    }
    out.set(step.id, { runnable: raw.runnable, skippable: raw.skippable, waiting: raw.waiting });
  }
  return out;
}

export async function activateStepsWithNodeFallback(
  steps: ReadonlyArray<EdgeBearingStep>,
  predsByStepId: ReadonlyMap<string, PredFacts>,
): Promise<Map<string, StepActivation>> {
  if (steps.length === 0) return new Map();
  return runRustStrict("activate", { steps, preds: Object.fromEntries(predsByStepId) }, (response) =>
    activationsFromResponse(response, steps));
}
