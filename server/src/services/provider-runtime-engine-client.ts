// [파일 목적] Rust provider-runtime-core(paperclip-provider-runtime-core) `check-blocklist` advisory 평가 — 설치 승인이 아닌 dry-run 신호, Node/엔진 폴백 없음(fail-closed).
// [외부 연결] provider-runtime-core CLI, routes/instance-settings.ts.
import { spawnSync } from "node:child_process";
import type { PaperworkEngineClient } from "./paperwork-engine-client.js";
import { resolveRustBinary } from "./rust-binary-resolver.js";
import { PROVIDER_AUTH_IDS, type ProviderAuthId } from "./provider-auth-core-client.js";

export type ProviderRuntimeEngineErrorReason =
  "invalid_input" | "engine_unavailable" | "rpc_error" | "invalid_response";

export class ProviderRuntimeEngineError extends Error {
  readonly reason: ProviderRuntimeEngineErrorReason;
  constructor(reason: ProviderRuntimeEngineErrorReason) {
    super(`provider_runtime_${reason}`);
    this.name = "ProviderRuntimeEngineError";
    this.reason = reason;
  }
}

export interface ProviderBlocklistInput {
  provider: ProviderAuthId;
  version: string;
  sha256?: string;
  blocklist: { versions: string[]; sha256s: string[] };
}

export interface ProviderBlocklistResult {
  blocked: boolean;
  reason?: string;
}

const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const MAX_LEN = 128;
const MAX_LIST = 256;
const TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
// Mirrors Rust bad_name() in provider-runtime-core: bytes <0x20, 0x7f, '/', '\\'.
const BAD_NAME_RE = /[\x00-\x1f\x7f/\\]/;

const invalid = () => new ProviderRuntimeEngineError("invalid_input");
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isVersionEntry = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_LEN && !v.includes("\0");
const isSha256 = (v: unknown): v is string => typeof v === "string" && SHA256_RE.test(v);
const isBadName = (s: string): boolean =>
  s.length === 0 || s === "." || s === ".." || BAD_NAME_RE.test(s);
const isDense = (a: readonly unknown[]): boolean => {
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(a, i)) return false;
  }
  return true;
};

/** Fail-closed input validation. MUST run before any engine/daemon access. */
export function validateProviderBlocklistInput(raw: unknown): ProviderBlocklistInput {
  if (!isRecord(raw)) throw invalid();
  const { provider, version, sha256, blocklist } = raw;
  if (typeof provider !== "string" || !(PROVIDER_AUTH_IDS as readonly string[]).includes(provider)) {
    throw invalid();
  }
  if (
    typeof version !== "string" || version.length > MAX_LEN
    || version.trim() === "" || version.includes("..") || isBadName(version)
  ) {
    throw invalid();
  }
  if (sha256 !== undefined && !isSha256(sha256)) throw invalid();
  if (!isRecord(blocklist)) throw invalid();
  const { versions, sha256s } = blocklist;
  if (
    !Array.isArray(versions) || versions.length > MAX_LIST
    || !isDense(versions) || !versions.every(isVersionEntry)
  ) {
    throw invalid();
  }
  if (
    !Array.isArray(sha256s) || sha256s.length > MAX_LIST
    || !isDense(sha256s) || !sha256s.every(isSha256)
  ) {
    throw invalid();
  }
  return {
    provider: provider as ProviderAuthId,
    version,
    ...(sha256 !== undefined ? { sha256 } : {}),
    blocklist: { versions: [...versions], sha256s: [...sha256s] },
  };
}

function spawnErrorCode(error: Error): string | undefined {
  return (error as Error & { code?: unknown }).code as string | undefined;
}

function runProviderRuntimeCore(
  subcommand: "check-blocklist",
  payload: unknown,
  timeoutMs?: number,
): unknown {
  let bin: string;
  try {
    bin = resolveRustBinary(
      "PAPERCLIP_PROVIDER_RUNTIME_CORE_BIN",
      "provider-runtime-core",
      "paperclip-provider-runtime-core",
    );
  } catch {
    throw new ProviderRuntimeEngineError("engine_unavailable");
  }
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(bin, [subcommand, JSON.stringify(payload)], {
      shell: false,
      encoding: "utf8",
      maxBuffer: MAX_BUFFER_BYTES,
      timeout: timeoutMs ?? TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch {
    throw new ProviderRuntimeEngineError("rpc_error");
  }
  if (result.error) {
    throw new ProviderRuntimeEngineError(
      spawnErrorCode(result.error) === "ENOENT" ? "engine_unavailable" : "rpc_error",
    );
  }
  if (result.status !== 0) throw new ProviderRuntimeEngineError("rpc_error");
  try {
    return JSON.parse(String(result.stdout));
  } catch {
    throw new ProviderRuntimeEngineError("invalid_response");
  }
}

/**
 * Advisory dry-run evaluator for the Rust provider-runtime-core `check-blocklist`
 * subcommand. The result is ONLY an advisory signal: a caller-supplied blocklist —
 * including an empty one — NEVER constitutes runtime installation approval. There is no
 * Node-side or resident-engine fallback: binary unavailability, spawn/exit failure, and
 * malformed replies all throw (fail-closed); this function never fabricates `blocked: false`.
 */
export async function checkProviderRuntimeBlocklist(
  rawInput: unknown,
  opts?: { engineClient?: PaperworkEngineClient | null; timeoutMs?: number },
): Promise<ProviderBlocklistResult> {
  const input = validateProviderBlocklistInput(rawInput);
  const raw = runProviderRuntimeCore(
    "check-blocklist",
    { ...input, sha256: input.sha256 ?? "" },
    opts?.timeoutMs,
  );
  if (
    !isRecord(raw) || typeof raw.blocked !== "boolean"
    || (raw.reason !== undefined && raw.reason !== null && typeof raw.reason !== "string")
  ) {
    throw new ProviderRuntimeEngineError("invalid_response");
  }
  return raw.reason === undefined || raw.reason === null
    ? { blocked: raw.blocked }
    : { blocked: raw.blocked, reason: raw.reason };
}
