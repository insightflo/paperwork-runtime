import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants as fsConstants, promises as fs } from "node:fs";
import { notFound } from "../errors.js";
import { resolveRustBinary } from "./rust-binary-resolver.js";

const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_READ_LIMIT_BYTES = 16 * 1024 * 1024;
// 16 MiB of raw control characters escapes to ~96 MiB inside a JSON string.
const MAX_STDOUT_BYTES = 7 * MAX_READ_LIMIT_BYTES;
const MAX_STDERR_BYTES = 64 * 1024;

type RunLogSubcommand = "finalize" | "read-range";

export function resolveRunLogBin(): string | null {
  return resolveRustBinary("PAPERCLIP_RUN_LOG_BIN", "run-log", "paperclip-run-log");
}

function requireRunLogBin(): string {
  const bin = resolveRunLogBin();
  if (!bin) throw new Error("[run-log] missing_binary");
  return bin;
}

/** Shared (offset, limitBytes) clamp so callers and the Rust read path stay byte-identical. */
export function normalizeRunLogReadRange(opts?: { offset?: number; limitBytes?: number }) {
  const offset = Number.isFinite(opts?.offset) ? Math.max(0, Math.trunc(opts!.offset!)) : 0;
  const limitBytes = Number.isFinite(opts?.limitBytes)
    ? Math.max(1, Math.min(MAX_READ_LIMIT_BYTES, Math.trunc(opts!.limitBytes!))) : 256_000;
  return { offset, limitBytes };
}

/** Helper reported the log path missing (exit 2 / {"error":"not_found"}) — never fall back. */
export class RunLogHelperNotFoundError extends Error {
  constructor() {
    super("run log not found");
    this.name = "RunLogHelperNotFoundError";
  }
}

function runLogError(kind: string, subcommand: RunLogSubcommand, detail?: string): Error {
  return new Error(`[run-log] ${kind} (${subcommand})${detail ? `: ${detail}` : ""}`);
}

function runHelper<TResponse>(
  bin: string,
  subcommand: "finalize" | "read-range",
  payload: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<TResponse> {
  return new Promise<TResponse>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(bin, [subcommand], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      reject(runLogError("spawn_error", subcommand, err instanceof Error ? err.message : String(err)));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.kill("SIGKILL");
      reject(error);
    };

    timer = setTimeout(() => fail(runLogError("timeout", subcommand)), timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        fail(runLogError("stdout_overflow", subcommand));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR_BYTES);
    });
    child.on("error", (err) => fail(runLogError("spawn_error", subcommand, err.message)));
    child.stdin.on("error", (err) => fail(runLogError("stdin_error", subcommand, err.message)));
    child.stdout.on("error", (err) => fail(runLogError("stdout_error", subcommand, err.message)));
    child.stderr.on("error", (err) => fail(runLogError("stderr_error", subcommand, err.message)));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code !== 0) {
        let helperReportedNotFound = false;
        try {
          helperReportedNotFound = (JSON.parse(stderr) as { error?: string }).error === "not_found";
        } catch { /* non-JSON stderr */ }
        if (code === 2 || helperReportedNotFound) {
          reject(new RunLogHelperNotFoundError());
          return;
        }
        const detail = stderr.trim();
        reject(runLogError(`exit_${code ?? "signal"}`, subcommand, detail || undefined));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8")) as TResponse);
      } catch {
        reject(runLogError("bad_json", subcommand));
      }
    });

    try {
      child.stdin.end(JSON.stringify(payload));
    } catch (err) {
      fail(runLogError("payload_encode_error", subcommand, err instanceof Error ? err.message : String(err)));
    }
  });
}

export async function runRustLogFinalize(bin: string, absPath: string) {
  const resp = await runHelper<{ bytes?: number; sha256?: string; compressed?: boolean }>(
    bin,
    "finalize",
    { path: absPath },
  );
  const bad = !resp || typeof resp.bytes !== "number" || typeof resp.compressed !== "boolean"
    || typeof resp.sha256 !== "string";
  if (bad) throw new Error("[run-log] bad_shape (finalize)");
  return resp as { bytes: number; sha256: string; compressed: boolean };
}

export async function runRustLogReadRange(bin: string, absPath: string, offset: number, limitBytes: number) {
  const resp = await runHelper<{ content?: string; nextOffset?: number }>(
    bin,
    "read-range",
    { path: absPath, offset, limitBytes },
  );
  if (!resp || typeof resp.content !== "string" || (resp.nextOffset !== undefined && typeof resp.nextOffset !== "number")) {
    throw new Error("[run-log] bad_shape (read-range)");
  }
  return resp as { content: string; nextOffset?: number };
}

async function mapHelperNotFound<T>(operation: Promise<T>, notFoundMessage: string): Promise<T> {
  try {
    return await operation;
  } catch (err) {
    if (err instanceof RunLogHelperNotFoundError) throw notFound(notFoundMessage);
    throw err;
  }
}

/** Strict Rust `.gz` range reader retained under the legacy export name for signature compatibility. */
export async function readGzipFileRangeNodeFallback(
  gzPath: string,
  offset: number,
  limitBytes: number,
  notFoundMessage: string,
): Promise<{ content: string; nextOffset?: number }> {
  return mapHelperNotFound(
    runRustLogReadRange(requireRunLogBin(), gzPath, offset, limitBytes),
    notFoundMessage,
  );
}

/** Strict Rust `<path>.gz` sha256 reader retained under the legacy export name. */
export function sha256GzipFileNodeFallback(
  gzPath: string,
  notFoundMessage: string,
): Promise<{ bytes: number; sha256: string }> {
  return mapHelperNotFound(
    runRustLogFinalize(requireRunLogBin(), gzPath).then(({ bytes, sha256 }) => ({ bytes, sha256 })),
    notFoundMessage,
  );
}

export function isRunLogEnoent(err: unknown): boolean {
  return (err as { code?: string })?.code === "ENOENT";
}

export function warnRunLogFallback(storeLabel: string, scope: string, err: unknown): void {
  console.warn(`[${storeLabel}] ${scope}: ${err instanceof Error ? err.message : String(err)}`);
}

/**
 * The non-mutating plain-file TypeScript hash fallback is retired. Rust finalize is the
 * only hash authority, and callers must not emulate it in TypeScript.
 */
export function sha256RunLogFileNodeFallback(filePath: string, notFoundMessage: string): Promise<string> {
  void filePath;
  void notFoundMessage;
  return Promise.reject(new Error("[run-log] ts_plain_file_hash_fallback_removed"));
}

/** Strict Rust finalize retained under the legacy export name for signature compatibility. */
export async function finalizeRunLogNodeFallback(absPath: string, notFoundMessage: string) {
  return mapHelperNotFound(
    runRustLogFinalize(requireRunLogBin(), absPath),
    notFoundMessage,
  );
}

/** Strict Rust read-range retained under the legacy export name for signature compatibility. */
export async function readRunLogNodeFallback(absPath: string, offset: number, limitBytes: number, notFoundMessage: string) {
  return mapHelperNotFound(
    runRustLogReadRange(requireRunLogBin(), absPath, offset, limitBytes),
    notFoundMessage,
  );
}

/** O_WRONLY|O_APPEND without O_CREAT — a vanished log must never resurrect. */
export function openAppendNoCreate(absPath: string): Promise<fs.FileHandle> {
  return fs.open(absPath, fsConstants.O_WRONLY | fsConstants.O_APPEND);
}
