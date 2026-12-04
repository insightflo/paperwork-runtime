import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openAppendNoCreate,
  runRustLogFinalize,
} from "../services/run-log-rust-client.js";
import {
  createLocalFileRunLogStore,
  serializeRunLogEvent,
} from "../services/run-log-store.js";

vi.mock("../services/run-log-rust-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/run-log-rust-client.js")>();
  return {
    ...actual,
    openAppendNoCreate: vi.fn(actual.openAppendNoCreate),
    resolveRunLogBin: vi.fn(() => "/mock/paperwork-run-log"),
    runRustLogFinalize: vi.fn(),
  };
});

const tempDirs: string[] = [];
const ev = (chunk: string) => ({ stream: "stdout" as const, chunk, ts: "2026-01-01T00:00:00.000Z" });

function makeTemp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "perf-run-log-store-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.mocked(runRustLogFinalize).mockImplementation(async (_bin, absPath) => {
    const bytes = (await fs.stat(absPath)).size;
    await fs.rename(absPath, `${absPath}.gz`);
    return { bytes, sha256: "test-sha256", compressed: true };
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("perf run log store append writer reuse", () => {
  it("reuses one append handle across chunks while preserving exact NDJSON bytes", async () => {
    const dir = makeTemp();
    const store = createLocalFileRunLogStore(dir);
    const handle = await store.begin({ companyId: "c1", agentId: "a1", runId: "r1" });
    const events = [ev("alpha 🚀\n"), ev(`beta ${"x".repeat(300)}\n`), ev(""), ev("tail\n")];

    for (const event of events) await store.append(handle, event);

    expect(vi.mocked(openAppendNoCreate)).toHaveBeenCalledTimes(1);
    expect(readFileSync(path.join(dir, handle.logRef), "utf8"))
      .toBe(events.map((event) => serializeRunLogEvent(event)).join(""));

    await store.finalize(handle);
  });

  it("closes and evicts the cached writer on finalize so late appends probe the missing path", async () => {
    const dir = makeTemp();
    const store = createLocalFileRunLogStore(dir);
    const handle = await store.begin({ companyId: "c1", agentId: "a1", runId: "ghost" });
    await store.append(handle, ev("recorded\n"));
    const absPath = path.join(dir, handle.logRef);

    await store.finalize(handle);
    expect(existsSync(absPath)).toBe(false);
    expect(existsSync(`${absPath}.gz`)).toBe(true);
    expect(vi.mocked(openAppendNoCreate)).toHaveBeenCalledTimes(1);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await store.append(handle, ev("late chunk\n"));
    warn.mockRestore();

    expect(vi.mocked(openAppendNoCreate)).toHaveBeenCalledTimes(2);
    expect(readFileSync(`${absPath}.gz`, "utf8")).not.toContain("late chunk");
  });

  it("still detects mid-run deletion instead of writing silently into an unlinked inode", async () => {
    const dir = makeTemp();
    const store = createLocalFileRunLogStore(dir);
    const handle = await store.begin({ companyId: "c1", agentId: "a1", runId: "deleted" });
    await store.append(handle, ev("before\n"));
    await fs.unlink(path.join(dir, handle.logRef));

    await expect(store.append(handle, ev("after\n"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(vi.mocked(openAppendNoCreate)).toHaveBeenCalledTimes(2);
  });

  it("evicts idle writers so later sparse chunks reopen instead of pinning descriptors", async () => {
    vi.useFakeTimers();
    try {
      const dir = makeTemp();
      const store = createLocalFileRunLogStore(dir);
      const handle = await store.begin({ companyId: "c1", agentId: "a1", runId: "sparse" });

      await store.append(handle, ev("first\n"));
      expect(vi.mocked(openAppendNoCreate)).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_000);
      await store.append(handle, ev("second\n"));
      expect(vi.mocked(openAppendNoCreate)).toHaveBeenCalledTimes(2);

      await store.finalize(handle);
    } finally {
      vi.useRealTimers();
    }
  });
});
