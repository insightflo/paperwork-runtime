// Thin Rust SSOT adapter — implementation lives exclusively in crates/workflow-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import {
  applyRunInputDerivationsViaRust,
  extractYoutubeVideoIdViaRust,
  validateRunInputDeclarationsViaRust,
} from "./workflow-core-client-s8c.js";
import type { WorkflowRunInput } from "./types.js";

/** Task 1 공유 선언 계약의 별칭 — 중복 선언 대신 동일 타입을 재사용한다. */
export type WorkflowRunInputDeclaration = WorkflowRunInput;
export type WorkflowRunInputDeriveFrom = NonNullable<WorkflowRunInput["deriveFrom"]>;

/** 11자 YouTube 영상 ID 추출. youtu.be/ID, watch?v=ID, shorts/ID (+ &si= 등 파라미터 동반) 지원. */
export function extractYoutubeVideoId(value: string): string | null {
  return extractYoutubeVideoIdViaRust(value);
}

/**
 * 정의 저장 시점 검증: deriveFrom.input은 같은 runInputs 선언 안의 형제 키를 참조해야 한다.
 * 실패 메시지는 "Invalid workflow runInputs:" 프리픽스를 가지며 라우트가 422로 번역한다.
 */
export function validateRunInputDeclarations(runInputs: readonly WorkflowRunInputDeclaration[] | undefined): void {
  validateRunInputDeclarationsViaRust(runInputs);
}

export type RunInputDerivationResult =
  | { status: "ok"; metadata: Record<string, unknown> }
  // [care] 규칙 9 — key/code 필드가 흐름 제어·식별의 근거다. message는 표시용이며 파싱 대상이 아니다.
  | { status: "error"; key?: string; message: string };

/**
 * 실행 입력 파생 적용:
 * - 사용자가 값을 직접 줬으면 추출로 덮어쓰지 않는다.
 * - 값 누락/공란이면 소스 입력 값에서 추출해 채운다.
 * - 추출 실패 + required(기본 true) → 구조화 에러. required 아님 → 생략(기존 동작).
 */
export function applyRunInputDerivations(
  runInputs: readonly WorkflowRunInputDeclaration[] | undefined,
  metadata: Record<string, unknown> | undefined,
): RunInputDerivationResult {
  return applyRunInputDerivationsViaRust(runInputs, metadata);
}
