// server/src/services/workflow/workflow-core-client-s8a.ts
//
// [목적] crates/workflow-core Stage 8A Rust SSOT 동기(sync) Node 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/종료/JSON/shape 오류 시
//   폴백 없이 즉시 실패한다.
import { spawnSync } from "node:child_process";
import { resolveRustBinary } from "../rust-binary-resolver.js";
import type { ResumeNode } from "./resume/types.js";
import type { WorkflowStepContract, WorkflowStepMachineCheck } from "@paperclipai/shared";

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

/** `{key: [...]}` 봉투에서 문자열 배열 필드를 꺼낸다 — 빈 배열도 계약 밖이다. */
function stringArrayField(response: unknown, key: string): Shape<string[]> | null {
  const value = isRecord(response) ? response[key] : undefined;
  if (!isStringArray(value) || value.length === 0) return null;
  return { value };
}

/** machineStepCheckSchema 분기별 필드 — "int" 는 Number.isInteger + 최솟값. */
const MACHINE_CHECK_FIELDS = {
  file_exists: { path: "string" },
  file_glob: { dir: "string", glob: "string", minCount: "int:1" },
  min_size_bytes: { path: "string", minBytes: "int:0" },
  content_sha256: { path: "string", sha256: "string" },
} as const;

/** WorkflowStepMachineCheck 판정 — kind·필드 집합·타입·정수 하한이 선언 계약과 다르면 false. */
function isMachineCheck(value: unknown): value is WorkflowStepMachineCheck {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  const fields = MACHINE_CHECK_FIELDS[value.kind as keyof typeof MACHINE_CHECK_FIELDS];
  if (!fields) return false;
  const keys = Object.keys(value);
  const spec = Object.entries(fields);
  if (keys.length !== spec.length + 1) return false;
  return spec.every(([key, rule]) => {
    const field = value[key];
    if (rule === "string") return typeof field === "string";
    const min = rule === "int:1" ? 1 : 0;
    return typeof field === "number" && Number.isInteger(field) && field >= min;
  });
}

/** `{machineChecks: [...]|null}` — TS 계약상 전부 drop 시 undefined 다. */
function machineChecksField(response: unknown, key: string): Shape<WorkflowStepMachineCheck[] | undefined> | null {
  if (!isRecord(response) || !(key in response)) return null;
  const value = response[key];
  if (value === null) return { value: undefined };
  if (!Array.isArray(value) || value.length === 0 || !value.every(isMachineCheck)) return null;
  return { value };
}

const CONTRACT_SECTION_KEYS = new Set([
  "preconditions",
  "postconditions",
  "undefinedBehaviors",
]);

/** `{contract: <obj|null>}` — 섹션은 비어 있지 않은 문자열 배열만 허용한다. */
function contractField(response: unknown): Shape<WorkflowStepContract | null> | null {
  if (!isRecord(response) || !("contract" in response)) return null;
  const contract = response.contract;
  if (contract === null) return { value: null };
  if (!isRecord(contract)) return null;
  const keys = Object.keys(contract);
  if (keys.length === 0) return null;
  for (const key of keys) {
    const value = contract[key];
    if (CONTRACT_SECTION_KEYS.has(key)) {
      if (!isStringArray(value) || value.length === 0) return null;
    } else if (key === "machineChecks") {
      if (!Array.isArray(value) || value.length === 0 || !value.every(isMachineCheck)) return null;
    } else {
      return null;
    }
  }
  return { value: contract as unknown as WorkflowStepContract };
}

export function forwardReachableViaRust(
  nodes: ResumeNode[],
  startId: string,
): string[] {
  return runRustStrict("forward-reachable", { nodes, startId }, (response) =>
    stringArrayField(response, "reachable"));
}

export function normalizeWorkflowStepContractViaRust(
  value: unknown,
): WorkflowStepContract | null {
  return runRustStrict("normalize-step-contract", { value }, contractField);
}

export function normalizeWorkflowStepMachineChecksViaRust(
  value: unknown,
): WorkflowStepMachineCheck[] | undefined {
  return runRustStrict("normalize-step-machine-checks", { value }, (response) =>
    machineChecksField(response, "machineChecks"));
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function forwardReachableWithNodeFallback(
  nodes: ResumeNode[],
  startId: string,
): Promise<string[]> {
  return forwardReachableViaRust(nodes, startId);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function normalizeWorkflowStepContractWithNodeFallback(
  value: unknown,
): Promise<WorkflowStepContract | null> {
  return normalizeWorkflowStepContractViaRust(value);
}

/** 기존 비동기 브리지 이름의 strict 호환 래퍼 — TS 폴백은 없다. */
export async function normalizeWorkflowStepMachineChecksWithNodeFallback(
  value: unknown,
): Promise<WorkflowStepMachineCheck[] | undefined> {
  return normalizeWorkflowStepMachineChecksViaRust(value);
}
