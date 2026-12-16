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

function tempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "spill-store-test-"));
  tempRoots.push(dir);
  return dir;
}

function spillFixture(opts: { maxFileBytes?: number; maxRunBytes?: number; maxFiles?: number } = {}) {
  const dir = createSpillDirectory(tempRoot());
  return { dir, store: createToolOutputSpillStore({ spillDir: dir, ...opts }) };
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

  it("rejects symlink directories and never removes their targets during cleanup", () => {
    const root = tempRoot();
    const target = path.join(root, "victim-target");
    mkdirSync(target);
    writeFileSync(path.join(target, "keep.txt"), "keep");
    chmodSync(target, 0o700);
    const link = path.join(root, "paperwork-spill-link");
    symlinkSync(target, link, "dir");

    expect(validateSpillDirectory(link)).toBe(false);
    cleanupSpillDirectory(link);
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
    const read = store.readSpill({ id: result!.id, maxBytes: 16_384 });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(Buffer.from(read.text, "utf8").toString("utf8")).toBe(read.text);
      expect(read.text).not.toContain("�");
    }
  });

  it("enforces maxRunBytes while deduping content hashes without double-counting", () => {
    const { store } = spillFixture({ maxRunBytes: 180, maxFiles: 8 });
    const firstText = "a".repeat(90);
    const secondText = "b".repeat(90);

    expect(store.writeSpill(firstText)?.bytes).toBe(90);
    expect(store.writeSpill(firstText)?.bytes).toBe(90);
    expect(store.writeSpill(secondText)?.bytes).toBe(90);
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
  function writeLines(store: ReturnType<typeof createToolOutputSpillStore>, count = 12): string {
    const text = Array.from({ length: count }, (_, index) => `line-${index + 1}`).join("\n");
    const written = store.writeSpill(text);
    if (!written) throw new Error("write failed");
    return written.id;
  }

  it("paginates with 1-based offsetLine, limitLines, and hasMore", () => {
    const { store } = spillFixture();
    const id = writeLines(store);

    const page = store.readSpill({ id, offsetLine: 4, limitLines: 3 });
    expect(page).toMatchObject({
      ok: true,
      totalLines: 12,
      startLine: 4,
      endLine: 6,
      hasMore: true,
      text: "line-4\nline-5\nline-6",
    });

    const tail = store.readSpill({ id, offsetLine: 10, limitLines: 5 });
    expect(tail).toMatchObject({
      ok: true,
      startLine: 10,
      endLine: 12,
      hasMore: false,
      text: "line-10\nline-11\nline-12",
    });
  });

  it("filters case-insensitively and returns matching lines with line numbers", () => {
    const { store } = spillFixture();
    const written = store.writeSpill("alpha\nBeta\ngamma beta\nDelta\nBETA final");
    const result = store.readSpill({ id: written!.id, query: "beta", limitLines: 2 });

    expect(result).toMatchObject({
      ok: true,
      startLine: 2,
      endLine: 3,
      hasMore: true,
      text: "2: Beta\n3: gamma beta",
    });
  });

  it("caps read output bytes without splitting UTF-8 text", () => {
    const { store } = spillFixture();
    const written = store.writeSpill(`한글-${"가".repeat(200)}-😀`);
    const result = store.readSpill({ id: written!.id, maxBytes: 300 });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(byteLength(result.text)).toBeLessThanOrEqual(300);
      expect(Buffer.from(result.text, "utf8").toString("utf8")).toBe(result.text);
      expect(result.text).not.toContain("�");
      expect(result.hasMore).toBe(true);
    }
  });

  it.each(["../etc/passwd", "a/b", ""])("rejects traversal or empty spill ID %j", (id) => {
    const { store } = spillFixture();
    const result = store.readSpill({ id });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.expired).toBeUndefined();
  });

  it("returns a friendly expired error for missing valid IDs and cleaned directories", () => {
    const { dir, store } = spillFixture();
    const missing = store.readSpill({ id: "sp_abcd1234" });
    expect(missing).toMatchObject({ ok: false, expired: true });
    if (!missing.ok) {
      expect(missing.error).toBe("Spill 'sp_abcd1234' is no longer available (expired or from a previous run). Re-run the tool if needed.");
    }

    const written = store.writeSpill("old run output");
    expect(written).not.toBeNull();
    cleanupSpillDirectory(dir);
    const expired = store.readSpill({ id: written!.id });
    expect(expired).toMatchObject({ ok: false, expired: true });
  });

  it("formats the exact spill marker", () => {
    expect(formatSpillMarker({ id: "sp_abcd1234", bytes: 42, lines: 7 })).toBe(
      "[Paperwork spill: id=sp_abcd1234, bytes=42, lines=7. Use read_spill(id, offsetLine, limitLines, query?) to inspect omitted content.]",
    );
  });
});
