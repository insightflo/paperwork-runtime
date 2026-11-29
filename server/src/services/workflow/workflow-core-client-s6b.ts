// server/src/services/workflow/workflow-core-client-s6b.ts
//
// [목적] crates/workflow-core Stage 6B Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/종료/JSON/shape 오류 시
//   폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import type { CreateOperatorDecisionInput } from "@paperclipai/shared/types/operator-decision";
import type { WorkflowVerdictFinding } from "@paperclipai/shared";
import { resolveRustBinary } from "../rust-binary-resolver.js";
import type { QaSourceDefectCardQaRef } from "./qa-source-defect-owner-card.js";

const TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

export type HistoricalQaSourceDefectCardInput = {
  readonly workflowRunId: string;
  readonly producerStepId: string;
  readonly iteration: number;
  readonly maxIterations: number;
  readonly findings: readonly WorkflowVerdictFinding[];
  readonly qaRefs: readonly QaSourceDefectCardQaRef[];
  readonly missionId: string | null;
  readonly linkIssueId: string | null;
  readonly promotedFindingIds?: readonly string[];
};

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

function historicalCardShape(response: unknown): Shape<CreateOperatorDecisionInput> | null {
  if (!isRecord(response)) return null;
  const definition = response.definition;
  const sourceContext = response.sourceContext;
  if (response.schemaVersion !== 1
    || typeof response.requestKey !== "string"
    || response.priority !== "high"
    || response.interactionType !== "single_select"
    || typeof response.title !== "string"
    || typeof response.description !== "string"
    || response.sourceType !== "workflow_qa_rejection"
    || typeof response.sourceId !== "string"
    || !isRecord(sourceContext)
    || !isRecord(definition)
    || !Array.isArray(definition.options)
    || !isRecord(definition.humanReview)
    || (response.continuationMode !== "issue_current_assignee" && response.continuationMode !== "none")) {
    return null;
  }
  return { value: response as unknown as CreateOperatorDecisionInput };
}

/** qa-defect-card-historical — 카드 전체를 JSON 으로 반환한다. */
export function buildHistoricalQaSourceDefectCardViaRust(
  input: HistoricalQaSourceDefectCardInput,
): CreateOperatorDecisionInput {
  return runRustStrict("qa-defect-card-historical", input, historicalCardShape);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function buildHistoricalQaSourceDefectCardWithNodeFallback(
  input: HistoricalQaSourceDefectCardInput,
): Promise<CreateOperatorDecisionInput> {
  return buildHistoricalQaSourceDefectCardViaRust(input);
}
