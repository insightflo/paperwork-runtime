import { realpath, lstat } from "node:fs/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { createHash } from "node:crypto";
import { resolveRustBinary } from "../rust-binary-resolver.js";

export const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export type ArtifactRoot = { path: string; dev: number; ino: number };

const ARTIFACT_IO_TIMEOUT_MS = 10_000;
const MAX_STDERR_BYTES = 64 * 1024;

export function resolveArtifactIoBin(): string | null {
  return resolveRustBinary("PAPERWORK_ARTIFACT_IO_BIN", "artifact-io", "paperwork-artifact-io");
}

export async function captureArtifactRoot(root: string): Promise<ArtifactRoot> {
  const canonical = await realpath(root);
  const s = await lstat(root);
  if (!s.isDirectory() || s.isSymbolicLink() || canonical !== path.resolve(root)) throw new Error("artifact_root_not_canonical");
  return { path: canonical, dev: s.dev, ino: s.ino };
}

function artifactIoError(kind: string, detail?: string): Error {
  return new Error(`[artifact-io] ${kind} (read)${detail ? `: ${detail}` : ""}`);
}

function runArtifactIoRead(root: ArtifactRoot, relative: string, maxBytes: number): Promise<Buffer> {
  const rustBin = resolveArtifactIoBin();
  if (rustBin === null) throw artifactIoError("missing_binary");
  return new Promise<Buffer>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(rustBin, ["read", relative, String(root.dev), String(root.ino), String(maxBytes)], {
        cwd: root.path,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(artifactIoError("spawn_error", err instanceof Error ? err.message : String(err)));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const maxStdoutBytes = maxBytes + 16_384;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.kill("SIGKILL");
      reject(error);
    };

    timer = setTimeout(() => fail(artifactIoError("timeout")), ARTIFACT_IO_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        fail(artifactIoError("stdout_overflow"));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR_BYTES);
    });
    child.on("error", (err) => fail(artifactIoError("spawn_error", err.message)));
    child.stdin.on("error", (err) => fail(artifactIoError("stdin_error", err.message)));
    child.stdout.on("error", (err) => fail(artifactIoError("stdout_error", err.message)));
    child.stderr.on("error", (err) => fail(artifactIoError("stderr_error", err.message)));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code !== 0) {
        const detail = stderr.trim();
        reject(artifactIoError(`exit_${code ?? "signal"}`, detail || undefined));
        return;
      }
      resolve(Buffer.concat(stdoutChunks, stdoutBytes));
    });

    try {
      child.stdin.end();
    } catch (err) {
      fail(artifactIoError("stdin_error", err instanceof Error ? err.message : String(err)));
    }
  });
}

export async function readArtifactBytes(root: ArtifactRoot, relative: string, maxBytes: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 32 * 1024 * 1024
    || path.isAbsolute(relative) || relative.split(/[\\\\/]/).some(p => !p || p === '.' || p === '..')) {
    throw new Error("artifact_path_invalid");
  }
  return runArtifactIoRead(root, relative, maxBytes);
}

/**
 * [Q3 생산 시점 다이제스트] 완료 경로(completeWorkflowToolStepFromResult)가 영수증 없는 내구
 * toolResult 에 artifactSha256 를 찍을 때 쓰는 안전 읽기. 읽을 수 없는 산출물(유실·초과·비정규
 * 루트)은 null — 완료 자체를 실패시키지 않는 additive 기록이고, 이후 seed 검증은 다이제스트
 * 부재 기록에 대해 여전히 fail-closed 로 재사용을 거절한다(현 bytes 재기준화 없음).
 */
export async function readArtifactDigest(file: string): Promise<string | null> {
  try {
    const root = await captureArtifactRoot(path.dirname(file));
    return digest(await readArtifactBytes(root, path.basename(file), 32 * 1024 * 1024));
  } catch {
    return null;
  }
}
