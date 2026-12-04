import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRustReleaseBinary } from "./ensure-rust-bin.js";

/**
 * [목적] workflow-harness-rust-client 테스트의 공용 fixture — paperwork-workflow-core release bin
 *   탐색·빌드(env override → ensureRustReleaseBinary)
 *   와 canned bin 스크립트(스폰 카운터 파일 + WF_HARNESS_CANNED 으로 응답 선택).
 * [주의] bin·cargo 부재는 호출자가 skip 판정한다. 빌드는 --locked — Cargo.lock 을 절대 갱신하지 않는다.
 */

export const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));

export const workflowCoreBinCandidates = [
  process.env.PAPERWORK_WORKFLOW_CORE_BIN,
  process.env.PAPERCLIP_WORKFLOW_CORE_BIN,
  path.join(repoRoot, "crates/workflow-core/target/release/paperwork-workflow-core"),
  path.join(repoRoot, "target/release/paperwork-workflow-core"),
].filter((candidate): candidate is string => Boolean(candidate));

export function findWorkflowCoreBinary(): string | null {
  return workflowCoreBinCandidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function canResolveOrBuildWorkflowCore(): boolean {
  if (findWorkflowCoreBinary() !== null) return true;
  if (process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true") return false;
  const cargoCandidate = process.env.CARGO?.trim() || path.join(homedir(), ".cargo/bin/cargo");
  return existsSync(cargoCandidate);
}

/** 기존 env override 가 있으면 그것, 없으면 ensureRustReleaseBinary 로 비동기 빌드·스테이징한다. */
export async function resolveOrBuildWorkflowCoreBinary(): Promise<string> {
  const envBin = [process.env.PAPERWORK_WORKFLOW_CORE_BIN, process.env.PAPERCLIP_WORKFLOW_CORE_BIN]
    .find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
  if (envBin) return envBin;
  return ensureRustReleaseBinary({
    repoRoot,
    crateDir: "workflow-core",
    binaryName: "paperwork-workflow-core",
    locked: true,
  });
}

export interface CannedBinDir {
  dir: string;
  countFile: string;
  /** stdin 을 버리고 $WF_HARNESS_CANNED 를 그대로 출력 — 스폰마다 $WF_HARNESS_SPAWN_COUNT 파일에 한 줄을 남긴다. */
  cannedBin: string;
  garbageBin: string;
  exitBin: string;
  spawnCount(): Promise<number>;
  cleanup(): Promise<void>;
}

async function writeBin(dir: string, name: string, body: string[]): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, ["#!/bin/bash", ...body, ""].join("\n"), "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

export async function createCannedBinDir(prefix: string): Promise<CannedBinDir> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const countFile = path.join(dir, "count");
  const cannedBin = await writeBin(dir, "canned", [
    "cat >/dev/null",
    '[ -n "$WF_HARNESS_SPAWN_COUNT" ] && echo spawn >> "$WF_HARNESS_SPAWN_COUNT"',
    `printf '%s' "$WF_HARNESS_CANNED"`,
  ]);
  const garbageBin = await writeBin(dir, "garbage", ['cat >/dev/null', 'echo "not-json"']);
  const exitBin = await writeBin(dir, "exit", ['cat >/dev/null', 'echo "boom" >&2', "exit 1"]);
  return {
    dir,
    countFile,
    cannedBin,
    garbageBin,
    exitBin,
    async spawnCount() {
      try {
        return (await readFile(countFile, "utf8")).split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
