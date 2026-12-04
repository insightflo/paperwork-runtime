import { spawnSync } from "node:child_process";
import { readRestrictedJsonPath } from "./control-flow/condition-evaluator.js";
import { WorkProductConditionWaitableError } from "./control-flow/waitable-condition-error.js";
import type {
  WorkflowRetryMetadata,
  WorkflowRetryPolicy,
  WorkflowRetryPolicySource,
  WorkflowStepRetryDecision,
} from "./retry-policy.js";
import { resolveRustBinary } from "../rust-binary-resolver.js";
import type { WorkflowConditionGroup, WorkflowConditionSource } from "@paperclipai/shared";

/**
 * [목적] crates/workflow-core Stage 4A 서브커맨드(evaluate-conditions ·
 *   classify-retry-batch)의 동기(sync) Rust SSOT Node 브리지.
 *   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
 *   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
 * [주의] 시맨틱 에러는 계약 오류가 아니다 — Rust 의 {error:{code,message,…}} 봉투는
 *   waitable_type_mismatch 는 WorkProductConditionWaitableError 로, evaluation_failed 는
 *   동일 메시지의 일반 Error 로 재구성해 그대로 전파한다. 소스 해소·readRestrictedJsonPath·
 *   grace-wait·CAS/이벤트/run-reopen 같은 DB 부수효과는 전부 TS 책임으로 남는다.
 * [수정시 영향] 호출처: control-node-executor.ts(IF 평가), workflow-step-retry-pass.ts(재시도
 *   분류). shape 검증을 느슨히 하면 Rust SSOT 계약이 깨진 채 결과가 흐른다.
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

// ── evaluate-conditions ──────────────────────────────────────────────
// 계약: {combinator, conditions:[{source,dataType,operator,rightValue,left}]} →
//   {outcome,results} | {error:{code,message,sourceStepId?,sourceTitle?}}.
// `left` 는 TS 가 resolveSource + readRestrictedJsonPath 로 미리 해소해 넘긴다 —
//   경로 문법/prototype 검사는 TS 에만 존재하므로 payload 조립 중 throw 는 그대로 전파된다.

function evaluationFromResponse(
  response: unknown,
  conditionCount: number,
): { outcome: boolean; results: boolean[] } | null {
  if (!isPlainObject(response)) return null;
  if (isPlainObject(response.error)) {
    const error = response.error;
    if (error.code === "waitable_type_mismatch" && typeof error.message === "string"
      && typeof error.sourceStepId === "string" && typeof error.sourceTitle === "string") {
      throw new WorkProductConditionWaitableError(error.message, {
        stepId: error.sourceStepId,
        title: error.sourceTitle,
      });
    }
    if (error.code === "evaluation_failed" && typeof error.message === "string") {
      throw new Error(error.message);
    }
    return null;
  }
  if (typeof response.outcome !== "boolean"
    || !Array.isArray(response.results)
    || response.results.length !== conditionCount
    || !response.results.every((value) => typeof value === "boolean")) {
    return null;
  }
  return { outcome: response.outcome, results: response.results as boolean[] };
}

export async function evaluateConditionsWithNodeFallback(input: {
  group: WorkflowConditionGroup;
  resolveSource: (source: WorkflowConditionSource) => unknown;
}): Promise<{ outcome: boolean; results: boolean[] }> {
  const payload = {
    combinator: input.group.combinator,
    conditions: input.group.conditions.map((condition) => ({
      source: condition.source,
      dataType: condition.dataType,
      operator: condition.operator,
      rightValue: condition.rightValue,
      left: readRestrictedJsonPath(input.resolveSource(condition.source), condition.source.path),
    })),
  };
  return runRustStrict("evaluate-conditions", payload, (response) =>
    evaluationFromResponse(response, input.group.conditions.length));
}

// ── classify-retry-batch ─────────────────────────────────────────────
// 계약: {nowIso, items:[…]} → {items:[{id,eligible,reason?} | {id,eligible,retryNumber,
//   maxRetries,delaySeconds,retryMetadata,metadata}]}. 반환 순서·id 는 입력과 1:1 대응이다.

export interface WorkflowRetryBatchClassifyItem {
  id: string;
  /** 이미 정규화된 policy — 있으면 그대로, 없으면 policySource 를 normalize 한다. */
  policy?: WorkflowRetryPolicy;
  policySource?: WorkflowRetryPolicySource;
  stepRunStatus: unknown;
  retryCount: number;
  isControlNode: boolean;
  stepTypeSupported: boolean;
  isQaStep: boolean;
  qaRequestChanges: boolean;
  recoveryActive: boolean;
  /** Rust 는 RNG 를 소유하지 않는다 — 생산자(TS Math.random())가 item 마다 주입한다. */
  jitterRandom?: number;
  /** metadata patch 재료 — 없으면 빈 스프레드로 근사(scheduler 와 동일). */
  metadata?: unknown;
  sourceRequestId?: string | null;
  sourceCompletedAt?: string | null;
  errorSummary?: unknown;
}

export type WorkflowRetryBatchClassifyResult =
  | {
      id: string;
      eligible: true;
      retryNumber: number;
      maxRetries: number;
      delaySeconds: number;
      retryMetadata: WorkflowRetryMetadata;
      metadata: Record<string, unknown>;
    }
  | {
      id: string;
      eligible: false;
      reason: Extract<WorkflowStepRetryDecision, { eligible: false }>["reason"];
    };

function retryItemFromResponse(raw: unknown, expectedId: string): WorkflowRetryBatchClassifyResult | null {
  if (!isPlainObject(raw) || raw.id !== expectedId || typeof raw.eligible !== "boolean") {
    return null;
  }
  if (!raw.eligible) {
    if (typeof raw.reason !== "string") return null;
    return {
      id: expectedId,
      eligible: false,
      reason: raw.reason as Extract<WorkflowStepRetryDecision, { eligible: false }>["reason"],
    };
  }
  if (typeof raw.retryNumber !== "number" || !Number.isFinite(raw.retryNumber)
    || typeof raw.maxRetries !== "number" || !Number.isFinite(raw.maxRetries)
    || typeof raw.delaySeconds !== "number" || !Number.isFinite(raw.delaySeconds)
    || !isPlainObject(raw.retryMetadata) || !isPlainObject(raw.metadata)) {
    return null;
  }
  return {
    id: expectedId,
    eligible: true,
    retryNumber: raw.retryNumber,
    maxRetries: raw.maxRetries,
    delaySeconds: raw.delaySeconds,
    retryMetadata: raw.retryMetadata as unknown as WorkflowRetryMetadata,
    metadata: raw.metadata,
  };
}

function retryBatchFromResponse(
  response: unknown,
  items: readonly WorkflowRetryBatchClassifyItem[],
): WorkflowRetryBatchClassifyResult[] | null {
  if (!isPlainObject(response) || !Array.isArray(response.items)
    || response.items.length !== items.length) {
    return null;
  }
  const out: WorkflowRetryBatchClassifyResult[] = [];
  for (const [index, raw] of response.items.entries()) {
    const item = retryItemFromResponse(raw, items[index]!.id);
    if (item === null) return null;
    out.push(item);
  }
  return out;
}

export async function classifyRetryBatchWithNodeFallback(input: {
  items: WorkflowRetryBatchClassifyItem[];
  nowIso?: string;
}): Promise<WorkflowRetryBatchClassifyResult[]> {
  if (input.items.length === 0) return [];
  const nowIso = input.nowIso ?? new Date().toISOString();
  return runRustStrict("classify-retry-batch", { nowIso, items: input.items }, (response) =>
    retryBatchFromResponse(response, input.items));
}
