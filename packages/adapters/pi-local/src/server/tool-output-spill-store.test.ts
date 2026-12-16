import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupSpillDirectory,
  createSpillDirectory,
  createToolOutputSpillStore,
  formatSpillMarker,
  validateSpillDirectory,
} from "./tool-output-spill-store.js";

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");
const tempRoots: string[] = [];
type SpillStore = ReturnType<typeof createToolOutputSpillStore>;
type ReadParams = Parameters<SpillStore["readSpill"]>[0];

function tempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "spill-store-test-"));
  tempRoots.push(dir);
  return dir;
}

function spillFixture(opts: { maxFileBytes?: number; maxRunBytes?: number; maxFiles?: number } = {}) {
  const dir = createSpillDirectory(tempRoot());
  return { dir, store: createToolOutputSpillStore({ spillDir: dir, ...opts }) };
}

function writeText(store: SpillStore, text: string): string {
  const written = store.writeSpill(text);
  if (!written) throw new Error("write failed");
  return written.id;
}

function readOk(store: SpillStore, params: ReadParams) {
  const result = store.readSpill(params);
  if (!result.ok) throw new Error(result.error);
  return result;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("spill directory lifecycle", () => {
  it("creates an unpredictable 0700 directory and validates ownership, mode, and type", () => {
    const dir = createSpillDirectory(tempRoot());
    expect(path.basename(dir)).toMatch(/^paperwork-spill-/);
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect((lstatSync(dir).mode & 0o777).toString(8)).toBe("700");
    expect(validateSpillDirectory(dir)).toBe(true);
    chmodSync(dir, 0o755);
    expect(validateSpillDirectory(dir)).toBe(false);
  });

  it("rejects symlink directories, including trailing-slash paths, and never removes their targets", () => {
    const root = tempRoot();
    const target = path.join(root, "victim-target");
    mkdirSync(target);
    writeFileSync(path.join(target, "keep.txt"), "keep");
    chmodSync(target, 0o700);
    const link = path.join(root, "paperwork-spill-link");
    symlinkSync(target, link, "dir");
    expect(validateSpillDirectory(link)).toBe(false);
    expect(validateSpillDirectory(`${link}/`)).toBe(false);
    cleanupSpillDirectory(`${link}/`);
    expect(existsSync(link)).toBe(true);
    expect(existsSync(path.join(target, "keep.txt"))).toBe(true);
  });

  it("cleans only real directories with the spill prefix and tolerates invalid input", () => {
    const root = tempRoot();
    const valid = path.join(root, "paperwork-spill-manual");
    const other = path.join(root, "not-a-spill-dir");
    mkdirSync(valid, { mode: 0o700 });
    mkdirSync(other, { mode: 0o700 });
    writeFileSync(path.join(valid, "x.txt"), "x");
    writeFileSync(path.join(other, "x.txt"), "x");
    cleanupSpillDirectory(valid);
    cleanupSpillDirectory(other);
    cleanupSpillDirectory(undefined);
    cleanupSpillDirectory(path.join(root, "missing"));
    cleanupSpillDirectory("relative-paperwork-spill-dir");
    expect(existsSync(valid)).toBe(false);
    expect(existsSync(path.join(other, "x.txt"))).toBe(true);
  });
});

describe("tool output spill writes", () => {
  it("uses deterministic content-hash IDs and dedupes identical outputs", () => {
    const { dir, store } = spillFixture();
    const text = "oversized identical output\n".repeat(20);
    const expectedId = `sp_${createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16)}`;
    const first = store.writeSpill(text, { toolName: "read" });
    const second = store.writeSpill(text, { toolName: "read" });
    expect(first?.id).toBe(expectedId);
    expect(second).toEqual(first);
    expect(readdirSync(dir).filter((name) => name.endsWith(".txt"))).toHaveLength(1);
    expect((lstatSync(path.join(dir, `${expectedId}.txt`)).mode & 0o777).toString(8)).toBe("600");
  });

  it("enforces maxFileBytes without splitting UTF-8 characters", () => {
    const { store } = spillFixture({ maxFileBytes: 100 });
    const result = store.writeSpill(`한글-${"가".repeat(100)}-😀`);
    expect(result?.truncated).toBe(true);
    expect(result?.bytes).toBeLessThanOrEqual(100);
    const read = readOk(store, { id: result!.id, maxBytes: 16_384 });
    expect(Buffer.from(read.text, "utf8").toString("utf8")).toBe(read.text);
    expect(read.text).not.toContain("�");
  });

  it("enforces maxRunBytes while deduping content hashes without double-counting", () => {
    const { store } = spillFixture({ maxRunBytes: 180, maxFiles: 8 });
    expect(store.writeSpill("a".repeat(90))?.bytes).toBe(90);
    expect(store.writeSpill("a".repeat(90))?.bytes).toBe(90);
    expect(store.writeSpill("b".repeat(90))?.bytes).toBe(90);
    expect(store.writeSpill("c".repeat(90))).toBeNull();
  });

  it("enforces maxFiles while still deduping already-written content", () => {
    const { store } = spillFixture({ maxFiles: 2 });
    expect(store.writeSpill("one")).not.toBeNull();
    expect(store.writeSpill("two")).not.toBeNull();
    expect(store.writeSpill("three")).toBeNull();
    expect(store.writeSpill("one")?.bytes).toBe(3);
  });

  it("refuses to write when the spill directory validation fails", () => {
    const { dir, store } = spillFixture();
    chmodSync(dir, 0o755);
    expect(store.writeSpill("not written")).toBeNull();
  });
});

describe("read_spill pagination and search", () => {
  function writeLines(store: SpillStore, count = 12): string {
    return writeText(store, Array.from({ length: count }, (_, index) => `line-${index + 1}`).join("\n"));
  }

  it("paginates with 1-based offsetLine, limitLines, and hasMore", () => {
    const { store } = spillFixture();
    const id = writeLines(store);
    expect(readOk(store, { id, offsetLine: 4, limitLines: 3 })).toMatchObject({
      totalLines: 12, startLine: 4, endLine: 6, hasMore: true, text: "line-4\nline-5\nline-6",
    });
    expect(readOk(store, { id, offsetLine: 10, limitLines: 5 })).toMatchObject({
      startLine: 10, endLine: 12, hasMore: false, text: "line-10\nline-11\nline-12",
    });
  });

  it("filters case-insensitively and returns matching lines with line numbers", () => {
    const { store } = spillFixture();
    const id = writeText(store, "alpha\nBeta\ngamma beta\nDelta\nBETA final");
    expect(readOk(store, { id, query: "beta", limitLines: 2 })).toMatchObject({
      startLine: 2, endLine: 3, hasMore: true, text: "2: Beta\n3: gamma beta",
    });
  });

  it("caps a single oversized first line bytewise without splitting UTF-8 text", () => {
    const { store } = spillFixture();
    const id = writeText(store, `한글-${"가".repeat(200)}-😀`);
    const result = readOk(store, { id, maxBytes: 300 });
    expect(byteLength(result.text)).toBeLessThanOrEqual(300);
    expect(Buffer.from(result.text, "utf8").toString("utf8")).toBe(result.text);
    expect(result.text).not.toContain("�");
    expect(result).toMatchObject({ startLine: 1, endLine: 1, hasMore: true });
  });

  it("paginates multi-line maxBytes output without skipping any lines", () => {
    const { store } = spillFixture();
    const lines = Array.from({ length: 150 }, (_, index) => `line-${String(index + 1).padStart(3, "0")}-${"x".repeat(70)}`);
    const id = writeText(store, lines.join("\n"));
    const readPage = (offsetLine: number) => readOk(store, { id, offsetLine, maxBytes: 1024 });
    let page = readPage(1);
    expect(page.endLine).toBeLessThan(150);
    expect(page.endLine).toBeGreaterThan(1);
    expect(page.hasMore).toBe(true);
    expect(byteLength(page.text)).toBeLessThanOrEqual(1024);
    const reconstructed: string[] = [];
    for (;;) {
      reconstructed.push(...page.text.split("\n"));
      if (!page.hasMore) break;
      page = readPage(page.endLine + 1);
      expect(byteLength(page.text)).toBeLessThanOrEqual(1024);
    }
    expect(reconstructed).toEqual(lines);
    expect(reconstructed).toHaveLength(150);
  });

  it("paginates query matches under maxBytes without skipping matches", () => {
    const { store } = spillFixture();
    const lines = Array.from({ length: 150 }, (_, index) => `${(index + 1) % 3 === 0 ? "hit" : "miss"}-${String(index + 1).padStart(3, "0")}-${"x".repeat(65)}`);
    const id = writeText(store, lines.join("\n"));
    const readPage = (offsetLine: number) => readOk(store, { id, offsetLine, limitLines: 150, query: "hit", maxBytes: 1024 });
    let page = readPage(1);
    const seen: number[] = [];
    for (;;) {
      expect(byteLength(page.text)).toBeLessThanOrEqual(1024);
      for (const row of page.text.split("\n")) {
        const lineNumber = Number(row.slice(0, row.indexOf(":")));
        expect(row).toBe(`${lineNumber}: ${lines[lineNumber - 1]}`);
        seen.push(lineNumber);
      }
      if (!page.hasMore) break;
      page = readPage(page.endLine + 1);
    }
    expect(seen).toEqual(Array.from({ length: 50 }, (_, index) => (index + 1) * 3));
  });

  it.each(["../etc/passwd", "a/b", ""])("rejects traversal or empty spill ID %j", (id) => {
    const { store } = spillFixture();
    const result = store.readSpill({ id });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.expired).toBeUndefined();
  });

  it("rejects non-string runtime IDs as invalid instead of expired", () => {
    const { store } = spillFixture();
    const result = store.readSpill({ id: undefined as unknown as string });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.expired).toBeUndefined();
  });

  it("returns a friendly expired error for missing valid IDs and cleaned directories", () => {
    const { dir, store } = spillFixture();
    const missing = store.readSpill({ id: "sp_abcd1234" });
    expect(missing).toMatchObject({ ok: false, expired: true });
    if (!missing.ok) expect(missing.error).toBe("Spill 'sp_abcd1234' is no longer available (expired or from a previous run). Re-run the tool if needed.");
    const written = store.writeSpill("old run output");
    expect(written).not.toBeNull();
    cleanupSpillDirectory(dir);
    expect(store.readSpill({ id: written!.id })).toMatchObject({ ok: false, expired: true });
  });

  it("formats the exact spill marker", () => {
    expect(formatSpillMarker({ id: "sp_abcd1234", bytes: 42, lines: 7 })).toBe(
      "[Paperwork spill: id=sp_abcd1234, bytes=42, lines=7. Use read_spill(id, offsetLine, limitLines, query?) to inspect omitted content.]",
    );
  });
});
