import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolveRustBinary } from "./rust-binary-resolver.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

type FsScanSubcommand = "file-hashes" | "machine-checks";

export function resolveFsScanBin(): string | null {
  return resolveRustBinary("PAPERWORK_FS_SCAN_BIN", "fs-scan", "paperwork-fs-scan");
}

function fsScanError(kind: string, subcommand: FsScanSubcommand, detail?: string): Error {
  return new Error(`[fs-scan] ${kind} (${subcommand})${detail ? `: ${detail}` : ""}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExpectedResponseShape(subcommand: FsScanSubcommand, response: unknown): boolean {
  if (!isRecord(response)) return false;
  const rows = subcommand === "file-hashes" ? response.files : response.results;
  return Array.isArray(rows);
}

/**
 * Invoke `paperwork-fs-scan <subcommand>` with JSON stdin and parse JSON stdout.
 * The Rust binary is the strict SSOT: spawn, exit, JSON, and shape failures throw.
 */
export function runFsScanJson<TResponse>(
  bin: string,
  subcommand: "file-hashes" | "machine-checks",
  payload: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<TResponse> {
  return new Promise<TResponse>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(bin, [subcommand], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      reject(fsScanError("spawn_error", subcommand, err instanceof Error ? err.message : String(err)));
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

    timer = setTimeout(() => fail(fsScanError("timeout", subcommand)), timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        fail(fsScanError("stdout_overflow", subcommand));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR_BYTES);
    });
    child.on("error", (err) => fail(fsScanError("spawn_error", subcommand, err.message)));
    child.stdin.on("error", (err) => fail(fsScanError("stdin_error", subcommand, err.message)));
    child.stdout.on("error", (err) => fail(fsScanError("stdout_error", subcommand, err.message)));
    child.stderr.on("error", (err) => fail(fsScanError("stderr_error", subcommand, err.message)));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code !== 0) {
        const detail = stderr.trim();
        reject(fsScanError(`exit_${code ?? "signal"}`, subcommand, detail || undefined));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"));
      } catch {
        reject(fsScanError("bad_json", subcommand));
        return;
      }
      if (!hasExpectedResponseShape(subcommand, parsed)) {
        reject(fsScanError("bad_shape", subcommand));
        return;
      }
      resolve(parsed as TResponse);
    });

    try {
      child.stdin.end(JSON.stringify(payload));
    } catch (err) {
      fail(fsScanError("payload_encode_error", subcommand, err instanceof Error ? err.message : String(err)));
    }
  });
}
