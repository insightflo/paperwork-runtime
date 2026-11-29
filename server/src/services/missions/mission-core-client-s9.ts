// server/src/services/missions/mission-core-client-s9.ts
//
// [목적] crates/mission-core Stage 9A/9C/9D 서브커맨드의 동기(sync) Node 브리지.
//   - 9A read-step-declared-dependency-unit-ids / 9C format-operator-decision-summary 는
//     Rust SSOT strict 실행이다. 스폰 오류, non-zero 종료, 비JSON, shape 불량이면 TS 폴백 없이
//     명시적 Error 로 실패한다.
//   - 9D review-plan-against-intent 는 mission-plan-qa.ts 가 아직 TS 본문을 소유하므로
//     기존처럼 PlanQaDiagnostic[] | null 을 돌려준다.
// [수정시 영향] shape 검증을 느슨히 하면 parity 를 깨뜨린 채 Rust 결과가 흐른다. strict 시임의
//   오류 계약이나 서브커맨드 이름을 바꾸면 Rust SSOT 호출부와 wiring 테스트가 깨진다.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { resolveRustBinary } from "../rust-binary-resolver.js";
import type { OperatorCardSummaryInput } from "./operator-card-summary.js";
import type { MissionIntent } from "./mission-intent.js";
import type { PlanningArtifactTool } from "./mission-plan-publication-contract.js";
import type { PlanQaDiagnostic } from "./mission-plan-qa.js";

const S9_TIMEOUT_MS = 10_000;
const S9_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** 9D 전용 레거시 게이트 — mission-plan-qa 의 TS 폴백이 남아 있는 동안 env 절대경로만 허용한다. */
function resolveS9BinForPlanQa(): string | null {
  const configured = process.env.PAPERCLIP_MISSION_CORE_BIN ?? "";
  if (configured === "" || configured.includes("\0") || !path.isAbsolute(configured)) return null;
  return configured;
}

/** No-op kept only for backwards test-import compatibility. */
export function resetMissionCoreS9FallbackWarningsForTests(): void {}

/**
 * 9A/9C strict Rust 실행. 성공 종료 + JSON 파싱 + shape 통과만 정상 결과로 인정하고,
 * 그 외 모든 전송/계약 실패는 TS 폴백 없이 명시적 Error 로 드러낸다.
 */
function runRustStrict<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => T | null,
): T {
  const bin = resolveRustBinary("PAPERCLIP_MISSION_CORE_BIN", "mission-core", "paperclip-mission-core");
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(bin, [subcommand], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      maxBuffer: S9_MAX_BUFFER_BYTES,
      timeout: S9_TIMEOUT_MS,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`[mission-core-s9] spawn_error (${subcommand}): ${message}`);
  }
  if (result.error) {
    throw new Error(`[mission-core-s9] spawn_error (${subcommand}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim();
    const detail = stderr !== "" ? `: ${stderr}` : "";
    throw new Error(`[mission-core-s9] exit_${result.status ?? "signal"} (${subcommand})${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout));
  } catch {
    throw new Error(`[mission-core-s9] bad_json (${subcommand})`);
  }
  const shaped = validateShape(parsed);
  if (shaped === null) {
    throw new Error(`[mission-core-s9] bad_shape (${subcommand})`);
  }
  return shaped;
}

/**
 * 9D 전용 레거시 실행. 게이트 폐쇄/스폰 오류/non-zero 종료/비JSON/shape 불량은 null 을
 * 돌려주며, TS 본문 실행 여부는 호출자(mission-plan-qa.ts)가 결정한다.
 */
function runRustOrNull<T>(
  subcommand: string,
  payload: unknown,
  validateShape: (response: unknown) => T | null,
): T | null {
  const bin = resolveS9BinForPlanQa();
  if (bin === null) return null;
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(bin, [subcommand], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      maxBuffer: S9_MAX_BUFFER_BYTES,
      timeout: S9_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
  if (result.error || result.status !== 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout));
  } catch {
    return null;
  }
  return validateShape(parsed);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

// mission-plan-qa.ts PlanQaDiagnosticCode 집합과 같은 목록 — Rust 포트도 같은 집합만 낸다.
const PLAN_QA_CODES: ReadonlySet<string> = new Set([
  "missing_publish_unit",
  "missing_publish_readback_qa",
  "missing_publication_verify_tool",
  "missing_publication_qa_receipt_tool",
  "invalid_qa_tool_input_contract",
  "missing_artifact_qa_before_delivery",
  "invalid_artifact_qa_delivery_order",
  "invalid_artifact_workproduct_marker",
  "invalid_delivery_tool_preflight_unit",
  "missing_audience_split",
  "missing_scenario_taxonomy",
]);
const PLAN_QA_SEVERITIES: ReadonlySet<string> = new Set(["invalid", "needs_clarification"]);

function isPlanQaDiagnostics(value: unknown): value is PlanQaDiagnostic[] {
  return Array.isArray(value) && value.every((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
    const d = item as Partial<PlanQaDiagnostic>;
    return typeof d.code === "string" && PLAN_QA_CODES.has(d.code)
      && typeof d.severity === "string" && PLAN_QA_SEVERITIES.has(d.severity)
      && typeof d.message === "string";
  });
}

/** 9C — format-operator-decision-summary. payload 는 카드 입력 객체 그 자체다. */
export function formatOperatorDecisionSummaryViaRust(input: OperatorCardSummaryInput): string {
  return runRustStrict("format-operator-decision-summary", input, (r) =>
    typeof r === "string" ? r : null);
}

/** 9A — read-step-declared-dependency-unit-ids. TS 는 Set<string>, Rust 는 string[]. */
export function readStepDeclaredDependencyUnitIdsViaRust(
  decision: Record<string, unknown>,
  declaredUnits: readonly Record<string, unknown>[],
): Set<string> {
  return runRustStrict("read-step-declared-dependency-unit-ids", { decision, declaredUnits }, (r) =>
    isStringArray(r) ? new Set(r) : null);
}

/** 9D — review-plan-against-intent. critiqueHook 활성 시 우회 판단은 호출자(mission-plan-qa)가 한다. */
export function reviewPlanAgainstIntentViaRust(input: {
  intent: MissionIntent;
  selectedExecutionUnits: ReadonlyArray<Record<string, unknown>>;
  successCriteria?: unknown[];
  tools?: readonly PlanningArtifactTool[];
}): PlanQaDiagnostic[] | null {
  return runRustOrNull("review-plan-against-intent", input, (r) =>
    isPlanQaDiagnostics(r) ? r : null);
}
