// Portions adapted from get-bb/bb (plugins/workflows/src/cache.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { createHash } from "node:crypto";

export const WORKFLOW_CALL_CACHE_VERSION: "workflow-call-cache-v1" = "workflow-call-cache-v1";

export type WorkflowStepSideEffectClass = "none" | "idempotent" | "external-write";

/** 캐시 옵트인 판정에 필요한 step spec의 최소 형태. 누락/알 수 없는 값은 모두 비적격이다. */
export interface WorkflowStepCacheSpec {
  cacheable?: unknown;
  sideEffectClass?: unknown;
}

export interface WorkflowCallCacheSelection {
  providerId: string;
  model: string;
  reasoningLevel: string;
  permissionMode: string;
}

export interface WorkflowCallExecutionSemantics {
  workerPromptVersion: string;
  resultProtocolVersion: string;
  maxRepairAttempts: number;
}

export interface WorkflowCallCacheInput {
  version: typeof WORKFLOW_CALL_CACHE_VERSION;
  previousCacheKey: string | null;
  prompt: string;
  selection: WorkflowCallCacheSelection;
  outputSchema: unknown;
  executionSemantics: WorkflowCallExecutionSemantics;
  adapterType: string;
  modelId: string;
  toolSurfaceHash: string;
  sideEffectClass: WorkflowStepSideEffectClass;
}

/** P1-5: 명시적 opt-in(cacheable === true)이고 부작용이 none/idempotent일 때만 적격. */
export function isStepCacheEligible(spec: WorkflowStepCacheSpec | null | undefined): boolean {
  if (spec === null || spec === undefined || spec.cacheable !== true) return false;
  return spec.sideEffectClass === "none" || spec.sideEffectClass === "idempotent";
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function quoted(value: string): string {
  return JSON.stringify(value) as string;
}

function pathForKey(path: string, key: string): string {
  return `${path}[${quoted(key)}]`;
}

function canonicalizeArray(value: unknown[], path: string, ancestors: WeakSet<object>): string {
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(`${path} must use the standard Array prototype`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") throw new Error(`${path} contains a symbol property`);
    if (key === "length") continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || String(index) !== key || index >= value.length) {
      throw new Error(`${path} contains non-index array property ${quoted(key)}`);
    }
  }
  const entries: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined) throw new Error(`${path} contains a sparse array`);
    if (!("value" in descriptor)) throw new Error(`${path}[${index}] must be a data property`);
    if (!descriptor.enumerable) throw new Error(`${path}[${index}] must be enumerable`);
    entries.push(canonicalizeValue(descriptor.value, `${path}[${index}]`, ancestors));
  }
  return `[${entries.join(",")}]`;
}

function canonicalizeObject(value: object, path: string, ancestors: WeakSet<object>): string {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path} must contain only plain objects and arrays`);
  }
  const keys: string[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") throw new Error(`${path} contains a symbol property`);
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`${path} contains forbidden key ${quoted(key)}`);
    keys.push(key);
  }
  keys.sort();
  const entries: string[] = [];
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new Error(`${pathForKey(path, key)} must be a data property`);
    }
    if (!descriptor.enumerable) throw new Error(`${pathForKey(path, key)} must be enumerable`);
    entries.push(
      `${quoted(key)}:${canonicalizeValue(descriptor.value, pathForKey(path, key), ancestors)}`,
    );
  }
  return `{${entries.join(",")}}`;
}

function canonicalizeValue(value: unknown, path: string, ancestors: WeakSet<object>): string {
  if (value === null) return "null";
  if (typeof value === "string") return quoted(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} contains a non-finite number`);
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (typeof value !== "object") throw new Error(`${path} is not JSON-compatible (${typeof value})`);
  if (ancestors.has(value)) throw new Error(`${path} contains a cycle`);
  ancestors.add(value);
  try {
    return Array.isArray(value)
      ? canonicalizeArray(value, path, ancestors)
      : canonicalizeObject(value, path, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

/** 키 정렬된 결정적 JSON 직렬화. 비결정적/위험한 입력은 모두 throw로 거부한다. */
export function canonicalizeJson(value: unknown): string {
  return canonicalizeValue(value, "$", new WeakSet<object>());
}

export function computeWorkflowCallCacheKey(input: WorkflowCallCacheInput): string {
  if (input.version !== WORKFLOW_CALL_CACHE_VERSION) {
    throw new Error(`Unsupported workflow call cache version: ${String(input.version)}`);
  }
  const semanticInput: WorkflowCallCacheInput = {
    version: input.version,
    previousCacheKey: input.previousCacheKey,
    prompt: input.prompt,
    selection: {
      providerId: input.selection.providerId,
      model: input.selection.model,
      reasoningLevel: input.selection.reasoningLevel,
      permissionMode: input.selection.permissionMode,
    },
    outputSchema: input.outputSchema,
    executionSemantics: {
      workerPromptVersion: input.executionSemantics.workerPromptVersion,
      resultProtocolVersion: input.executionSemantics.resultProtocolVersion,
      maxRepairAttempts: input.executionSemantics.maxRepairAttempts,
    },
    adapterType: input.adapterType,
    modelId: input.modelId,
    toolSurfaceHash: input.toolSurfaceHash,
    sideEffectClass: input.sideEffectClass,
  };
  return createHash("sha256").update(canonicalizeJson(semanticInput), "utf8").digest("hex");
}

export interface WorkflowCallResultCandidate {
  status: string;
  callCacheKey: string | null;
  eligible: boolean;
  output: unknown;
}

export type WorkflowCallReuseDecision =
  | { reusable: false }
  | { reusable: true; result: unknown };

function isIntactOutput(output: unknown): boolean {
  if (output === null || output === undefined || typeof output !== "object") return false;
  try {
    canonicalizeJson(output);
    return true;
  } catch {
    return false;
  }
}

export function reusableSuccessfulResult(
  candidate: WorkflowCallResultCandidate | null | undefined,
  cacheKey: string,
): WorkflowCallReuseDecision {
  if (candidate === null || candidate === undefined || candidate.status !== "completed") {
    return { reusable: false };
  }
  if (candidate.eligible !== true) return { reusable: false };
  if (candidate.callCacheKey !== cacheKey) return { reusable: false };
  if (!isIntactOutput(candidate.output)) return { reusable: false };
  return { reusable: true, result: candidate.output };
}

export interface WorkflowStepCacheMetadataEntry {
  version: typeof WORKFLOW_CALL_CACHE_VERSION;
  cacheKey: string;
  eligible: true;
  sideEffectClass: WorkflowStepSideEffectClass;
  output: unknown;
}

/** workflow_step_runs.metadata에 병합할 패치. 비적격 spec이거나 output이 비결정적이면 null. */
export function buildStepCacheMetadataPatch(
  cacheKey: string,
  spec: WorkflowStepCacheSpec | null | undefined,
  output: unknown,
): { callCache: WorkflowStepCacheMetadataEntry } | null {
  if (!isStepCacheEligible(spec) || !isIntactOutput(output)) return null;
  return {
    callCache: {
      version: WORKFLOW_CALL_CACHE_VERSION,
      cacheKey,
      eligible: true,
      sideEffectClass: spec!.sideEffectClass as WorkflowStepSideEffectClass,
      output,
    },
  };
}

export interface WorkflowStepCacheRunCandidate {
  status: string;
  metadata: Record<string, unknown> | null | undefined;
}

function readCallCache(metadata: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  const raw = metadata?.callCache;
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

/** 비적격 spec은 캐시를 절대 읽지 않는다(항상 null). 적격일 때만 일치하는 완료 항목을 찾는다. */
export function findReusableStepCacheEntry(
  candidates: readonly WorkflowStepCacheRunCandidate[],
  cacheKey: string,
  spec: WorkflowStepCacheSpec | null | undefined,
): { output: unknown } | null {
  if (!isStepCacheEligible(spec)) return null;
  for (const candidate of candidates) {
    const entry = readCallCache(candidate.metadata);
    if (entry === null || entry.version !== WORKFLOW_CALL_CACHE_VERSION) continue;
    if (entry.sideEffectClass !== spec!.sideEffectClass) continue;
    const decision = reusableSuccessfulResult(
      {
        status: candidate.status,
        callCacheKey: typeof entry.cacheKey === "string" ? entry.cacheKey : null,
        eligible: entry.eligible === true,
        output: entry.output,
      },
      cacheKey,
    );
    if (decision.reusable) return { output: decision.result };
  }
  return null;
}
