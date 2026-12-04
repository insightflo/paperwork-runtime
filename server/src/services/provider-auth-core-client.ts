// [파일 목적] Rust provider-auth-core(paperwork-provider-auth-core) JSON 브리지 — 인증 증거 메타데이터 전용, Node/엔진 폴백 없음(fail-closed).
// [외부 연결] provider-auth-core CLI, server/src/routes/instance-settings.ts.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PaperworkEngineError, type PaperworkEngineClient, type PaperworkEngineErrorCode } from "./paperwork-engine-client.js";
import { getSharedPaperworkEngineClient } from "./paperwork-engine-runtime.js";
import { resolveRustBinary } from "./rust-binary-resolver.js";

const TIMEOUT_MS = 5_000;
const MAX_STDOUT_BYTES = 512 * 1024;
const MAX_STDERR_BYTES = 32 * 1024;
const DEFAULT_PROVIDER_AUTH_BIN = path.join(
  fileURLToPath(new URL("../../..", import.meta.url)),
  "crates/provider-auth-core/target/release/paperwork-provider-auth-core",
);

export const PROVIDER_AUTH_IDS = ["claude", "codex", "pi", "commandcode", "devin"] as const;
export type ProviderAuthId = (typeof PROVIDER_AUTH_IDS)[number];
export function isValidProviderAuthId(v: unknown): v is ProviderAuthId {
  return typeof v === "string" && (PROVIDER_AUTH_IDS as readonly string[]).includes(v);
}

const EVIDENCE_KINDS = ["api_key_env_present", "credential_file_present", "managed_env_present", "missing", "probe_error"] as const;
export type ProviderAuthEvidence = (typeof EVIDENCE_KINDS)[number];

export interface ProviderAuthCredentialMeta {
  exists: boolean; isSymlink: boolean; sizeBytes: number; mtimeEpochMs: number; inode: number;
}
export interface ProviderAuthStatus {
  provider: ProviderAuthId; evidence: ProviderAuthEvidence;
  envVar?: string; credentialPath?: string; credentialMeta?: ProviderAuthCredentialMeta;
  errorPath?: string; auxiliaryPresent: string[];
}
export interface ProviderAuthLoginPlan {
  provider: ProviderAuthId; command: string; args: string[]; interactive: boolean; notes: string[];
}

export const PROVIDER_AUTH_CLIENT_REASONS = [
  "binary_missing", "spawn_error", "timeout", "stdout_overflow", "stderr_overflow", "non_zero_exit", "invalid_json",
  "invalid_provider",
] as const;
export type ProviderAuthClientReason = (typeof PROVIDER_AUTH_CLIENT_REASONS)[number];
export class ProviderAuthClientError extends Error {
  readonly reason: ProviderAuthClientReason;
  constructor(reason: ProviderAuthClientReason) {
    super(`provider_auth_${reason}`);
    this.name = "ProviderAuthClientError";
    this.reason = reason;
  }
}
const invalid = () => new ProviderAuthClientError("invalid_json");

function providerAuthBinEnvOverride(): string | undefined {
  return (
    process.env.PAPERWORK_PROVIDER_AUTH_CORE_BIN
    ?? process.env.PAPERWORK_PROVIDER_AUTH_BIN
    ?? process.env.PAPERCLIP_PROVIDER_AUTH_CORE_BIN
    ?? process.env.PAPERCLIP_PROVIDER_AUTH_BIN
  );
}

export function resolveProviderAuthBin(
  configured?: string,
  defaultBin = DEFAULT_PROVIDER_AUTH_BIN,
): string | null {
  const effectiveConfigured = configured === undefined && defaultBin === DEFAULT_PROVIDER_AUTH_BIN
    ? providerAuthBinEnvOverride()
    : configured;
  if (effectiveConfigured !== undefined) {
    // configured 가 설정되면(blank 포함) 그 값만 신뢰 — defaultBin 폴백은 절대 참조하지 않는다(fail-closed).
    const trimmed = effectiveConfigured.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || trimmed.includes("\0")) return null;
    return existsSync(trimmed) ? trimmed : null;
  }
  if (defaultBin !== DEFAULT_PROVIDER_AUTH_BIN) {
    return existsSync(defaultBin) ? defaultBin : null;
  }
  try {
    return resolveRustBinary("PAPERWORK_PROVIDER_AUTH_CORE_BIN", "provider-auth-core", "paperwork-provider-auth-core");
  } catch {
    return null;
  }
}

interface RunOpts {
  binPath?: string | null;
  timeoutMs?: number;
  engineClient?: PaperworkEngineClient | null;
}

function selectEngine(opts?: RunOpts): PaperworkEngineClient | null {
  if (opts?.engineClient != null) return opts.engineClient;
  if (
    opts?.engineClient === null
    || opts?.binPath !== undefined
    || providerAuthBinEnvOverride() !== undefined
  ) {
    return null;
  }
  return getSharedPaperworkEngineClient();
}

const ENGINE_ERROR_REASONS: Record<PaperworkEngineErrorCode, ProviderAuthClientReason> = {
  timeout: "timeout",
  response_too_large: "stdout_overflow",
  process_exited: "non_zero_exit",
  closed: "non_zero_exit",
  bin_not_configured: "binary_missing",
  rpc_error: "invalid_json",
  protocol_error: "invalid_json",
  request_too_large: "invalid_json",
  queue_full: "invalid_json",
};

async function callEngine(
  engine: PaperworkEngineClient,
  method: "provider.auth_probe_all" | "provider.auth_plan_login",
  params: Record<string, string>,
  timeoutMs?: number,
): Promise<unknown> {
  try {
    return await engine.call(method, params, { timeoutMs });
  } catch (error) {
    // Once selected, an engine failure is terminal for this request.
    throw new ProviderAuthClientError(
      error instanceof PaperworkEngineError
        ? ENGINE_ERROR_REASONS[error.code] ?? "spawn_error"
        : "spawn_error",
    );
  }
}

function spawnErrorCode(error: Error): string | undefined {
  return (error as Error & { code?: unknown }).code as string | undefined;
}

function stderrBytes(result: { stderr?: unknown }): number {
  return Buffer.byteLength(String(result.stderr ?? ""), "utf8");
}

function runProviderAuthBin(argv: readonly string[], opts?: RunOpts): unknown {
  const bin = opts?.binPath !== undefined ? opts.binPath : resolveProviderAuthBin();
  if (!bin) throw new ProviderAuthClientError("binary_missing");
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(bin, [...argv], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: MAX_STDOUT_BYTES,
      timeout: opts?.timeoutMs ?? TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch {
    throw new ProviderAuthClientError("spawn_error");
  }
  if (result.error) {
    const code = spawnErrorCode(result.error);
    if (code === "ETIMEDOUT") throw new ProviderAuthClientError("timeout");
    if (code === "ENOBUFS") {
      throw new ProviderAuthClientError(
        stderrBytes(result) > MAX_STDERR_BYTES ? "stderr_overflow" : "stdout_overflow",
      );
    }
    throw new ProviderAuthClientError("spawn_error");
  }
  if (stderrBytes(result) > MAX_STDERR_BYTES) throw new ProviderAuthClientError("stderr_overflow");
  if (result.status !== 0) throw new ProviderAuthClientError("non_zero_exit");
  try {
    return JSON.parse(String(result.stdout));
  } catch {
    throw invalid();
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function reqStr(v: unknown): string { if (typeof v !== "string") throw invalid(); return v; }
function optStr(v: unknown): string | undefined { return v === undefined ? undefined : reqStr(v); }
function reqBool(v: unknown): boolean { if (typeof v !== "boolean") throw invalid(); return v; }
function reqNum(v: unknown): number { if (typeof v !== "number" || !Number.isFinite(v)) throw invalid(); return v; }
function strArr(v: unknown): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw invalid();
  return [...v];
}

function projectMeta(v: unknown): ProviderAuthCredentialMeta | undefined {
  if (v === undefined) return undefined;
  if (!isRecord(v)) throw invalid();
  return {
    exists: reqBool(v.exists), isSymlink: reqBool(v.isSymlink),
    sizeBytes: reqNum(v.sizeBytes), mtimeEpochMs: reqNum(v.mtimeEpochMs), inode: reqNum(v.inode),
  };
}

function projectStatus(v: unknown): ProviderAuthStatus {
  if (!isRecord(v) || !isValidProviderAuthId(v.provider)) throw invalid();
  if (typeof v.evidence !== "string" || !(EVIDENCE_KINDS as readonly string[]).includes(v.evidence)) {
    throw invalid();
  }
  return {
    provider: v.provider,
    evidence: v.evidence as ProviderAuthEvidence,
    envVar: optStr(v.envVar),
    credentialPath: optStr(v.credentialPath),
    credentialMeta: projectMeta(v.credentialMeta),
    errorPath: optStr(v.errorPath),
    auxiliaryPresent: v.auxiliaryPresent === undefined ? [] : strArr(v.auxiliaryPresent),
  };
}

export async function probeAllProviders(opts?: RunOpts): Promise<ProviderAuthStatus[]> {
  const engine = selectEngine(opts);
  if (engine) {
    const raw = await callEngine(engine, "provider.auth_probe_all", {}, opts?.timeoutMs);
    if (!isRecord(raw) || !Array.isArray(raw.providers)) throw invalid();
    return raw.providers.map(projectStatus);
  }
  const raw = runProviderAuthBin(["probe-all"], opts);
  if (!Array.isArray(raw)) throw invalid();
  return raw.map(projectStatus);
}

export async function planProviderLogin(
  provider: ProviderAuthId,
  opts?: RunOpts,
): Promise<ProviderAuthLoginPlan> {
  // 런타임 방어: allowlist 밖 provider 는 spawn 이전에 fail-closed(타입 우회 호출자 차단).
  if (!isValidProviderAuthId(provider)) throw new ProviderAuthClientError("invalid_provider");
  const engine = selectEngine(opts);
  const raw = engine
    ? await callEngine(engine, "provider.auth_plan_login", { provider }, opts?.timeoutMs)
    : runProviderAuthBin(["plan-login", provider], opts);
  if (!isRecord(raw) || !isValidProviderAuthId(raw.provider) || (engine && Object.keys(raw).length !== 5)) {
    throw invalid();
  }
  const plan: ProviderAuthLoginPlan = {
    provider: raw.provider,
    command: reqStr(raw.command),
    args: strArr(raw.args),
    interactive: reqBool(raw.interactive),
    notes: strArr(raw.notes),
  };
  if (plan.provider !== provider) throw invalid(); // echo-bind: 요청 provider 와 정확히 일치해야 한다
  return plan;
}
