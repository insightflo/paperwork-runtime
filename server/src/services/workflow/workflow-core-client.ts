import { spawn } from "node:child_process";
import path from "node:path";
import type { EdgeBearingStep, PredFacts } from "./control-flow/edge-condition.js";
import { buildPredFactsMap, type ValidationVerdictObservation } from "./dag-readiness-facts.js";
import type { WorkflowStep } from "./dag-engine.js";
import type { DagValidationResult } from "./types.js";
import { resolveRustBinary } from "../rust-binary-resolver.js";

/**
 * [목적] Rust workflow-core bin(paperwork-workflow-core) stdin-JSON SSOT 브리지.
 *   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
 *   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/종료/JSON/shape 오류 시 폴백 없이 즉시 실패한다.
 * [주의] 이 파일은 순수 서브프로세스 브리지다 — zod/drizzle import 금지(계획 §4).
 *   시맨틱 에러(예: unresolved childInputs)는 Rust 의 구조화 응답을 그대로 Error 로 전파한다.
 * [수정시 영향] W1~W3 호출처(engine/create-definition, run-sync/conditional-skip, tool dispatch)와
 *   s4/s5/s6b/s7a/s8a/s8c 브리지가 이 실행기를 소비한다. shape 검증을 느슨히 하면 fail-closed 가 깨진다.
 */

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

/**
 * PAPERCLIP_WORKFLOW_CORE_BIN 해석 — strict SSOT 운영에서는 공유 resolver 가 기본 release/debug
 *   후보를 찾고, 절대경로 env override 를 그대로 사용한다. 명시 인자는 테스트/격리 호출용 override 다.
 *   잘못된 override 는 null fallback 없이 즉시 실패한다.
 */
export function resolveWorkflowCoreBin(configured?: string): string {
  if (configured !== undefined) {
    const trimmed = configured.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || trimmed.includes("\0")) {
      throw new Error("[workflow-core] invalid PAPERWORK_WORKFLOW_CORE_BIN override");
    }
    return trimmed;
  }
  return resolveRustBinary("PAPERWORK_WORKFLOW_CORE_BIN", "workflow-core", "paperwork-workflow-core");
}

/** helper 를 신뢰할 수 없다(부재/스폰 실패/비정상 종료/타임아웃) — 폴백 없이 즉시 실패한다. */
export class WorkflowCoreUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WorkflowCoreUnavailableError";
  }
}

/** helper 가 계약을 어겼다(비JSON 출력·shape 불일치) — 폴백 없이 즉시 실패한다. */
export class WorkflowCoreContractError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WorkflowCoreContractError";
  }
}

function spawnErrorCode(error: Error): string {
  return String((error as NodeJS.ErrnoException).code ?? "error");
}

type WorkflowCoreProcessResult = { status: number | null; stdout: string; stderr: string; error?: Error };

function asError(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }

function killWorkflowCoreProcess(child: ReturnType<typeof spawn>): void {
  if (process.platform !== "win32" && child.pid) {
    try { process.kill(-child.pid, "SIGKILL"); return; } catch {}
  }
  child.kill("SIGKILL");
}

/** Rust helper 를 비동기 spawn으로 실행해 이벤트 루프 점유 없이 strict SSOT 계약을 유지한다. */
function spawnWorkflowCoreProcess(
  bin: string,
  subcommand: string,
  payload: unknown,
  timeoutMs: number,
): Promise<WorkflowCoreProcessResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, [subcommand], { stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: "", error: asError(error) });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0, stderrText = "", settled = false;
    const finish = (status: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(stdoutChunks).toString("utf8"), stderr: stderrText, error });
    };
    const timer = setTimeout(() => {
      killWorkflowCoreProcess(child);
      finish(null, Object.assign(new Error("workflow core process timed out"), { code: "ETIMEDOUT" }));
    }, timeoutMs);

    child.stdout!.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        killWorkflowCoreProcess(child);
        finish(null, Object.assign(new Error("workflow core stdout exceeded maxBuffer"), { code: "ENOBUFS" }));
      } else stdoutChunks.push(chunk);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
      if (stderrText.length > MAX_STDERR_BYTES * 2) stderrText = stderrText.slice(-MAX_STDERR_BYTES);
    });
    child.stdin!.on("error", () => {}); // 자식 선종료 EPIPE 는 close/error 결과가 더 정확하게 분류한다.
    child.on("error", (error) => finish(null, error));
    child.on("close", (status) => finish(status));
    try {
      child.stdin!.end(JSON.stringify(payload));
    } catch {
      // close/error 핸들러가 spawn 실패를 수집한다.
    }
  });
}

/** Rust helper 1회 strict 실행 — 모든 전송/계약 실패를 명시적 Error 로 거절한다. */
export async function runWorkflowCoreSubcommand<T = unknown>(
  subcommand: string,
  payload: unknown,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  let bin: string;
  try {
    bin = resolveWorkflowCoreBin();
  } catch (error) {
    throw new WorkflowCoreUnavailableError(
      `workflow_core_spawn_error: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
  const result = await spawnWorkflowCoreProcess(bin, subcommand, payload, timeoutMs);
  if (result.error) {
    const code = spawnErrorCode(result.error);
    if (code === "ETIMEDOUT") throw new WorkflowCoreUnavailableError("workflow_core_timeout");
    if (code === "ENOBUFS") throw new WorkflowCoreContractError("workflow_core_stdout_overflow");
    throw new WorkflowCoreUnavailableError(`workflow_core_spawn_${code}`);
  }
  if (result.status !== 0) {
    const stderrTail = String(result.stderr ?? "").slice(-MAX_STDERR_BYTES).trim();
    throw new WorkflowCoreUnavailableError(
      `workflow_core_exit_${result.status ?? "signal"}${stderrTail ? `: ${stderrTail}` : ""}`,
    );
  }
  try {
    return JSON.parse(String(result.stdout)) as T;
  } catch {
    throw new WorkflowCoreContractError("workflow_core_bad_json");
  }
}

async function runWorkflowCoreStrict<T>(input: {
  subcommand: string;
  payload: () => unknown;
  interpret: (response: unknown) => T;
  timeoutMs?: number;
}): Promise<T> {
  const response = await runWorkflowCoreSubcommand(input.subcommand, input.payload(), input.timeoutMs);
  return input.interpret(response);
}

/**
 * [목적] 기존 호출부 호환용 strict 실행기. 이름은 남지만 Node fallback 은 더 이상 존재하지 않는다.
 *   payload 를 lazy 로 받는 계약만 유지하고, 전송/해석 실패는 재발사나 TS 실행 없이 그대로 전파한다.
 */
export async function runWithNodeFallback<T>(input: {
  subcommand: string;
  payload: () => unknown;
  fallback: () => T | Promise<T>;
  interpret: (response: unknown) => T;
  timeoutMs?: number;
}): Promise<T> {
  return runWorkflowCoreStrict(input);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** `{stepIds:[…]}` 응답을 입력 순서 그대로 step 객체로 되돌린다 — 모르는 id 는 계약 위반. */
function stepsByIdResponse<T extends { id: string }>(steps: ReadonlyArray<T>, raw: unknown, reason: string): T[] {
  if (!isStringArray(raw)) throw new WorkflowCoreContractError(`${reason}_bad_shape`);
  const byId = new Map(steps.map((step) => [step.id, step]));
  return raw.map((id) => {
    const step = byId.get(id);
    if (!step) throw new WorkflowCoreContractError(`${reason}_unknown_step`);
    return step;
  });
}

/** db 타입 직접 import 없이(design 계약) buildPredFactsMap 의 stepRunMap 타입을 그대로 재사용한다. */
export type WorkflowStepRunMap = Parameters<typeof buildPredFactsMap>[1];
export type FindRunnableWorkflowStepsOptions = {
  launchedStepIds?: Set<string>;
  validationVerdictsByIssueId?: Map<string, ValidationVerdictObservation>;
  v1EnforcementEnabled?: boolean;
  issueStatusByIssueId?: Map<string, string>;
};
export type RenderWorkflowToolArgsInput = {
  args: unknown;
  runDate: string;
  runId: string;
  pathsByStepId: Map<string, string>;
  runMetadata: Record<string, unknown>;
};

export function validateDagWithNodeFallback(steps: WorkflowStep[]): Promise<DagValidationResult> {
  return runWorkflowCoreStrict({
    subcommand: "validate-dag",
    payload: () => ({ steps }),
    interpret: (response) => {
      const r = response as { valid?: unknown; errors?: unknown; warnings?: unknown };
      if (!r || typeof r !== "object" || typeof r.valid !== "boolean"
        || !isStringArray(r.errors) || !isStringArray(r.warnings)) {
        throw new WorkflowCoreContractError("workflow_core_validate_dag_bad_shape");
      }
      return { valid: r.valid, errors: r.errors, warnings: r.warnings };
    },
  });
}

export async function findRunnableStepsWithNodeFallback(
  steps: WorkflowStep[],
  stepRunMap: WorkflowStepRunMap,
  options: FindRunnableWorkflowStepsOptions = {},
): Promise<WorkflowStep[]> {
  return runWorkflowCoreStrict({
    subcommand: "runnable-steps",
    payload: () => ({
      steps,
      preds: Object.fromEntries(
        buildPredFactsMap(steps, stepRunMap, options.validationVerdictsByIssueId, options.v1EnforcementEnabled, options.issueStatusByIssueId),
      ),
      stepRuns: Object.fromEntries(stepRunMap),
      options: {
        launchedStepIds: options.launchedStepIds ? [...options.launchedStepIds] : undefined,
        nowIso: new Date().toISOString(),
      },
    }),
    interpret: (response) =>
      stepsByIdResponse(steps, (response as { stepIds?: unknown }).stepIds, "workflow_core_runnable_steps"),
  });
}

export async function findSkippableStepsWithNodeFallback<T extends EdgeBearingStep>(
  steps: ReadonlyArray<T>,
  predsByStepId: ReadonlyMap<string, PredFacts>,
  options: { launchedStepIds?: Set<string>; eligibleStepIds?: Set<string> } = {},
): Promise<T[]> {
  const eligible = options.eligibleStepIds;
  return runWorkflowCoreStrict({
    subcommand: "skippable-steps",
    payload: () => ({
      steps,
      preds: Object.fromEntries(predsByStepId),
      options: {
        launchedStepIds: options.launchedStepIds ? [...options.launchedStepIds] : undefined,
        eligibleStepIds: eligible ? [...eligible] : undefined,
      },
    }),
    interpret: (response) =>
      stepsByIdResponse(steps, (response as { stepIds?: unknown }).stepIds, "workflow_core_skippable_steps"),
  });
}

export function renderToolArgsWithNodeFallback(input: RenderWorkflowToolArgsInput): Promise<unknown> {
  return runWorkflowCoreStrict({
    subcommand: "render-tool-args",
    payload: () => ({
      args: input.args,
      runDate: input.runDate,
      runId: input.runId,
      pathsByStepId: Object.fromEntries(input.pathsByStepId),
      runMetadata: input.runMetadata,
      separator: path.sep, // Rust 가 path.join/dirname 을 Node 와 같게 계산하도록 플랫폼 구분자 전달
    }),
    interpret: (response) => {
      const r = response as { args?: unknown; error?: { code?: unknown; token?: unknown; message?: unknown } };
      if (r && typeof r === "object" && r.error && typeof r.error === "object" && typeof r.error.code === "string") {
        if (r.error.code === "unresolved_child_inputs" && typeof r.error.token === "string") {
          throw new Error(
            `Unresolved {$childInputs} token in tool args: ${r.error.token}`
            + " (child input keys must be declared on the parent workflow step inputs)",
          );
        }
        throw new Error(typeof r.error.message === "string" ? r.error.message : `workflow_core_error_${r.error.code}`);
      }
      if (!r || typeof r !== "object" || !("args" in r)) {
        throw new WorkflowCoreContractError("workflow_core_render_tool_args_bad_shape");
      }
      return r.args;
    },
  });
}
