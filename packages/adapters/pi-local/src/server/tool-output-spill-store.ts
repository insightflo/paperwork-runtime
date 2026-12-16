import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sliceUtf8Head, utf8Bytes } from "./tool-output-budget-cap.js";

export const SPILL_ID_RE = /^[a-zA-Z0-9_-]{4,48}$/;

const SPILL_DIR_PREFIX = "paperwork-spill-";
const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RUN_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_FILES = 64;
const DEFAULT_READ_BYTES = 6_000;
const MAX_READ_BYTES = 16_384;
const MIN_READ_BYTES = 256;
const DEFAULT_READ_LINES = 200;

export function createSpillDirectory(baseTmpDir?: string): string {
  const dir = mkdtempSync(path.join(baseTmpDir ?? os.tmpdir(), SPILL_DIR_PREFIX));
  try {
    chmodSync(dir, 0o700);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

export function validateSpillDirectory(dir: string): boolean {
  if (!dir || !path.isAbsolute(dir)) return false;
  const target = path.resolve(dir);
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return false;
    if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) return false;
    return true;
  } catch {
    return false;
  }
}

export function cleanupSpillDirectory(dir: string | undefined | null): void {
  if (!dir || !path.isAbsolute(dir)) return;
  const target = path.resolve(dir);
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    if (!path.basename(target).startsWith(SPILL_DIR_PREFIX)) return;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return;
    rmSync(target, { recursive: true, force: true });
  } catch {
    return;
  }
}

type SpillWriteInfo = { bytes: number; lines: number; truncated: boolean };
export type SpillWriteResult = SpillWriteInfo & { id: string };
export type SpillReadResult =
  | { ok: true; id: string; totalLines: number; totalBytes: number; startLine: number; endLine: number; hasMore: boolean; text: string }
  | { ok: false; error: string; expired?: boolean };

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

function countLines(text: string): number {
  return splitLines(text).length;
}

function spillPath(spillDir: string, id: string): string {
  return path.join(spillDir, `${id}.txt`);
}

function expiredError(id: string): SpillReadResult {
  return { ok: false, expired: true, error: `Spill '${id}' is no longer available (expired or from a previous run). Re-run the tool if needed.` };
}

function clampReadBytes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_READ_BYTES;
  return Math.min(MAX_READ_BYTES, Math.max(MIN_READ_BYTES, Math.floor(value)));
}

function positiveReadLine(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(1, Math.floor(value)));
}

function writeAtomic(filePath: string, text: string): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

export function createToolOutputSpillStore(opts: {
  spillDir: string;
  maxFileBytes?: number;
  maxRunBytes?: number;
  maxFiles?: number;
}) {
  const maxFileBytes = positiveInt(opts.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
  const maxRunBytes = positiveInt(opts.maxRunBytes, DEFAULT_MAX_RUN_BYTES);
  const maxFiles = positiveInt(opts.maxFiles, DEFAULT_MAX_FILES);
  const files = new Map<string, SpillWriteInfo>();
  let runBytes = 0;

  function writeSpill(rawText: string, _meta?: { toolName?: string }): SpillWriteResult | null {
    if (!validateSpillDirectory(opts.spillDir)) return null;
    const id = `sp_${createHash("sha256").update(rawText, "utf8").digest("hex").slice(0, 16)}`;
    const filePath = spillPath(opts.spillDir, id);
    const storedText = sliceUtf8Head(rawText, maxFileBytes);
    const info: SpillWriteInfo = {
      bytes: utf8Bytes(storedText),
      lines: countLines(storedText),
      truncated: storedText !== rawText,
    };

    const existing = files.get(id);
    if (existing) {
      if (existsSync(filePath)) return { id, ...existing };
      files.delete(id);
      runBytes = Math.max(0, runBytes - existing.bytes);
    }
    if (existsSync(filePath)) {
      files.set(id, info);
      runBytes += info.bytes;
      return { id, ...info };
    }
    if (files.size >= maxFiles) return null;
    if (runBytes + info.bytes > maxRunBytes) return null;

    try {
      writeAtomic(filePath, storedText);
    } catch {
      return null;
    }
    files.set(id, info);
    runBytes += info.bytes;
    return { id, ...info };
  }

  function readSpill(params: {
    id: string;
    offsetLine?: number;
    limitLines?: number;
    query?: string;
    maxBytes?: number;
  }): SpillReadResult {
    if (typeof params.id !== "string" || !SPILL_ID_RE.test(params.id)) {
      return { ok: false, error: `Invalid spill id '${params.id}'.` };
    }
    if (!validateSpillDirectory(opts.spillDir)) return expiredError(params.id);
    const filePath = spillPath(opts.spillDir, params.id);
    let text: string;
    try {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) return expiredError(params.id);
      text = readFileSync(filePath, "utf8");
    } catch {
      return expiredError(params.id);
    }

    const lines = splitLines(text);
    const totalLines = lines.length;
    const totalBytes = utf8Bytes(text);
    const offsetLine = positiveReadLine(params.offsetLine, 1, Number.MAX_SAFE_INTEGER);
    const limitLines = positiveReadLine(params.limitLines, DEFAULT_READ_LINES, Number.MAX_SAFE_INTEGER);
    const maxBytes = clampReadBytes(params.maxBytes);
    const query = typeof params.query === "string" && params.query.length > 0
      ? params.query.toLowerCase()
      : null;

    let startLine = offsetLine;
    let hasMore = false;
    let candidates: Array<{ lineNumber: number; text: string }> = [];
    if (query === null) {
      const startIndex = Math.min(offsetLine - 1, totalLines);
      const endIndex = Math.min(startIndex + limitLines, totalLines);
      candidates = lines.slice(startIndex, endIndex).map((line, index) => ({ lineNumber: startIndex + index + 1, text: line }));
      startLine = totalLines === 0 ? offsetLine : startIndex + 1;
      hasMore = endIndex < totalLines;
    } else {
      const matches = lines
        .map((line, index) => ({ line, lineNumber: index + 1 }))
        .filter((entry) => entry.lineNumber >= offsetLine && entry.line.toLowerCase().includes(query));
      candidates = matches.slice(0, limitLines).map((entry) => ({ lineNumber: entry.lineNumber, text: `${entry.lineNumber}: ${entry.line}` }));
      startLine = candidates.length > 0 ? candidates[0].lineNumber : Math.min(offsetLine, totalLines + 1);
      hasMore = matches.length > candidates.length;
    }

    let output = "";
    let endLine = startLine - 1;
    let usedBytes = 0;
    let included = false;
    for (const candidate of candidates) {
      const separatorBytes = included ? 1 : 0;
      const candidateBytes = utf8Bytes(candidate.text);
      if (!included && candidateBytes > maxBytes) {
        output = sliceUtf8Head(candidate.text, maxBytes);
        endLine = candidate.lineNumber;
        hasMore = true;
        break;
      }
      if (usedBytes + separatorBytes + candidateBytes > maxBytes) {
        hasMore = true;
        break;
      }
      output += `${included ? "\n" : ""}${candidate.text}`;
      usedBytes += separatorBytes + candidateBytes;
      endLine = candidate.lineNumber;
      included = true;
    }

    return { ok: true, id: params.id, totalLines, totalBytes, startLine, endLine, hasMore, text: output };
  }

  return { writeSpill, readSpill };
}

export function formatSpillMarker(info: { id: string; bytes: number; lines: number }): string {
  return `[Paperwork spill: id=${info.id}, bytes=${info.bytes}, lines=${info.lines}. Use read_spill(id, offsetLine, limitLines, query?) to inspect omitted content.]`;
}
