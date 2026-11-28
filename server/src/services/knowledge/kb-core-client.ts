// [파일 목적] Rust kb-core(paperclip-kb-core) stdin-JSON Rust SSOT 브리지.
//   TS 이중 구현은 제거됨(archive/ts-engines-pre-rust-removal-20261129 백업 참조).
//   Rust 바이너리가 단일 진실 공급원(SSOT)이며, 스폰/계약 오류 시 폴백 없이 즉시 실패한다.
// [외부 연결] crates/kb-core, server/src/services/knowledge/kb-auto-compile.ts.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { resolveRustBinary } from "../rust-binary-resolver.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export interface RustScoreNodeInput {
  id: string; slug: string; title: string; summary?: string; content?: string;
  tags?: string[]; nodeType?: string; certified?: boolean;
}
export interface RustScoreNodesRequest {
  schemaVersion: 1; query: string; limit?: number; nodes: RustScoreNodeInput[];
}
export interface RustScoreNodeHit { id: string; score: number; snippet: string; }
export interface RustScoreNodesResponse { schemaVersion: number; hits: RustScoreNodeHit[]; }

export interface RustLintNodeInput {
  id: string; kbId: string; parentId: string | null; title: string; status: string;
  certified?: boolean; linkedNodeIds?: string[]; updatedAtEpochMs: number;
}
export interface RustLintNodesRequest {
  schemaVersion: 1; nowEpochMs: number; staleDays?: number; nodes: RustLintNodeInput[];
}
export interface RustLintFinding { nodeId: string; kbId: string; code: string; detail: string; }
export interface RustLintNodesResponse {
  schemaVersion: number; findings: RustLintFinding[]; staleRetireCandidateIds: string[];
}

export interface RustCompileMissionRequest {
  schemaVersion: 1; missionId: string; missionTitle: string; completedAt: string;
  url?: string | null; slugHint?: string | null; section?: string | null;
  highlights?: string[];
  existingNodes?: Array<{ id: string; title: string; tags?: string[] }>;
}
export interface RustCompiledSourceRef {
  type: "url" | "manual" | "issue" | "file" | "mission" | "pr";
  id: string; label: string; url?: string; updatedAt: string;
}
export interface RustCompileMissionResponse {
  schemaVersion: number; slug: string; title: string; summary: string; content: string;
  nodeType: string; tags: string[]; linkedNodeIds: string[]; sourceRefs: RustCompiledSourceRef[];
}

type KbCoreSubcommand = "score-nodes" | "lint-nodes" | "compile-mission";

function assertAbsoluteBinaryPath(configured: string): string {
  if (configured.includes("\0") || !path.isAbsolute(configured)) {
    throw new Error(`[rust-ssot] Invalid PAPERCLIP_KB_CORE_BIN: expected absolute path, got "${configured}"`);
  }
  return configured;
}

export function resolveKbCoreBin(configured = process.env.PAPERCLIP_KB_CORE_BIN): string {
  if (configured !== undefined && configured !== "") return assertAbsoluteBinaryPath(configured);
  return resolveRustBinary("PAPERCLIP_KB_CORE_BIN", "kb-core", "paperclip-kb-core");
}

function resolveStrictBinary(subcommand: KbCoreSubcommand, binPath?: string | null): string {
  if (binPath === undefined) return resolveKbCoreBin();
  if (binPath === null) throw new Error(`[kb-core] missing_binary (${subcommand})`);
  return assertAbsoluteBinaryPath(binPath);
}

function runKbCoreStrict<T>(
  subcommand: KbCoreSubcommand,
  payload: unknown,
  validateShape: (response: unknown) => T | null,
  opts?: { binPath?: string | null; timeoutMs?: number },
): T {
  const bin = resolveStrictBinary(subcommand, opts?.binPath);
  const result = spawnSync(bin, [subcommand], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    maxBuffer: MAX_BUFFER_BYTES,
    timeout: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  if (result.error) {
    throw new Error(`[kb-core] spawn_error (${subcommand}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim();
    throw new Error(stderr || `[kb-core] exit_${result.status ?? "signal"} (${subcommand})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout));
  } catch {
    throw new Error(`[kb-core] bad_json (${subcommand})`);
  }
  const shaped = validateShape(parsed);
  if (shaped === null) {
    throw new Error(`[kb-core] bad_shape (${subcommand})`);
  }
  return shaped;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

type KbCoreResponse = RustScoreNodesResponse | RustLintNodesResponse | RustCompileMissionResponse;

function validateSubcommandShape(subcommand: KbCoreSubcommand, response: unknown): KbCoreResponse | null {
  switch (subcommand) {
    case "score-nodes": return scoreNodesResponseShape(response);
    case "lint-nodes": return lintNodesResponseShape(response);
    case "compile-mission": return compileMissionResponseShape(response);
  }
}

function scoreNodesResponseShape(response: unknown): RustScoreNodesResponse | null {
  if (!isRecord(response) || response.schemaVersion !== 1 || !Array.isArray(response.hits)) return null;
  const hits: RustScoreNodeHit[] = [];
  for (const hit of response.hits) {
    if (!isRecord(hit) || typeof hit.id !== "string" || typeof hit.snippet !== "string") return null;
    if (typeof hit.score !== "number" || !Number.isFinite(hit.score)) return null;
    hits.push({ id: hit.id, score: hit.score, snippet: hit.snippet });
  }
  return { schemaVersion: 1, hits };
}

function lintNodesResponseShape(response: unknown): RustLintNodesResponse | null {
  if (!isRecord(response) || response.schemaVersion !== 1) return null;
  if (!Array.isArray(response.findings) || !isStringArray(response.staleRetireCandidateIds)) return null;
  const findings: RustLintFinding[] = [];
  for (const finding of response.findings) {
    if (!isRecord(finding)) return null;
    if (typeof finding.nodeId !== "string" || typeof finding.kbId !== "string") return null;
    if (typeof finding.code !== "string" || typeof finding.detail !== "string") return null;
    findings.push({ nodeId: finding.nodeId, kbId: finding.kbId, code: finding.code, detail: finding.detail });
  }
  return { schemaVersion: 1, findings, staleRetireCandidateIds: response.staleRetireCandidateIds as string[] };
}

function compiledSourceRefShape(value: unknown): RustCompiledSourceRef | null {
  if (!isRecord(value)) return null;
  if (value.type !== "url" && value.type !== "manual" && value.type !== "issue"
    && value.type !== "file" && value.type !== "mission" && value.type !== "pr") return null;
  if (typeof value.id !== "string" || typeof value.label !== "string" || typeof value.updatedAt !== "string") return null;
  if (value.url !== undefined && typeof value.url !== "string") return null;
  return {
    type: value.type as RustCompiledSourceRef["type"],
    id: value.id as string,
    label: value.label as string,
    ...(typeof value.url === "string" ? { url: value.url } : {}),
    updatedAt: value.updatedAt as string,
  };
}

function compileMissionResponseShape(response: unknown): RustCompileMissionResponse | null {
  if (!isRecord(response) || response.schemaVersion !== 1) return null;
  if (typeof response.slug !== "string" || typeof response.title !== "string") return null;
  if (typeof response.summary !== "string" || typeof response.content !== "string") return null;
  if (typeof response.nodeType !== "string") return null;
  if (!isStringArray(response.tags) || !isStringArray(response.linkedNodeIds)) return null;
  if (!Array.isArray(response.sourceRefs)) return null;
  const sourceRefs: RustCompiledSourceRef[] = [];
  for (const sourceRef of response.sourceRefs) {
    const shaped = compiledSourceRefShape(sourceRef);
    if (shaped === null) return null;
    sourceRefs.push(shaped);
  }
  return {
    schemaVersion: 1,
    slug: response.slug as string,
    title: response.title as string,
    summary: response.summary as string,
    content: response.content as string,
    nodeType: response.nodeType as string,
    tags: response.tags as string[],
    linkedNodeIds: response.linkedNodeIds as string[],
    sourceRefs,
  };
}

/** No-op kept only for backwards test-import compatibility. */
export function resetKbCoreFallbackWarningsForTests(): void {}

export async function runKbCoreSubcommand<T>(
  subcommand: KbCoreSubcommand,
  payload: unknown,
  opts?: { binPath?: string | null; timeoutMs?: number },
): Promise<T> {
  return runKbCoreStrict(
    subcommand,
    payload,
    (response) => validateSubcommandShape(subcommand, response),
    opts,
  ) as T;
}

export async function scoreNodesViaRust(req: RustScoreNodesRequest): Promise<RustScoreNodesResponse> {
  return runKbCoreStrict("score-nodes", req, scoreNodesResponseShape);
}

export async function lintNodesViaRust(req: RustLintNodesRequest): Promise<RustLintNodesResponse> {
  return runKbCoreStrict("lint-nodes", req, lintNodesResponseShape);
}

export async function compileMissionViaRust(req: RustCompileMissionRequest): Promise<RustCompileMissionResponse> {
  return runKbCoreStrict("compile-mission", req, compileMissionResponseShape);
}
