import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const patched = { ...actual, readdir: vi.fn(actual.readdir) };
  return { ...patched, default: patched };
});

import {
  listPaperclipSkillEntries,
  resetPaperclipSkillEntriesScanCacheForTests,
} from "./paperclip-skill-entries.js";
import * as serverUtils from "./server-utils.js";

const readdirMock = vi.mocked(fs.readdir);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skill-scan-cache-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Layout mirroring the published package: candidates resolve to
 * `<root>/a/b/c/skills` (priority) then `<root>/skills` (fallback). */
async function makeModuleLayout(root: string): Promise<{ moduleDir: string; priorityRoot: string; fallbackRoot: string }> {
  const moduleDir = path.join(root, "a", "b", "c", "d", "e");
  await fs.mkdir(moduleDir, { recursive: true });
  return {
    moduleDir,
    priorityRoot: path.join(root, "a", "b", "c", "skills"),
    fallbackRoot: path.join(root, "skills"),
  };
}

describe("listPaperclipSkillEntries scan cache", () => {
  beforeEach(() => {
    resetPaperclipSkillEntriesScanCacheForTests();
    readdirMock.mockClear();
  });

  afterEach(() => {
    resetPaperclipSkillEntriesScanCacheForTests();
  });

  it("serves repeated scans of an unchanged root from the cache without a second readdir", async () => {
    await withTempDir(async (dir) => {
      const { moduleDir, fallbackRoot } = await makeModuleLayout(dir);
      await fs.mkdir(path.join(fallbackRoot, "skill-a"), { recursive: true });

      const first = await listPaperclipSkillEntries(moduleDir);
      expect(first.map((entry) => entry.runtimeName)).toEqual(["skill-a"]);
      expect(first[0]?.key).toBe("paperclipai/paperclip/skill-a");
      expect(first[0]?.source).toBe(path.join(fallbackRoot, "skill-a"));
      expect(first[0]?.required).toBe(true);
      const readdirAfterFirst = readdirMock.mock.calls.length;
      expect(readdirAfterFirst).toBeGreaterThan(0);

      const second = await listPaperclipSkillEntries(moduleDir);
      expect(second.map((entry) => entry.runtimeName)).toEqual(["skill-a"]);
      expect(readdirMock.mock.calls.length).toBe(readdirAfterFirst);

      // A consumer mutating its returned array must not corrupt the cached copy.
      second.push({
        key: "injected/by-consumer",
        runtimeName: "injected",
        source: "/nowhere",
      });
      const third = await listPaperclipSkillEntries(moduleDir);
      expect(third.map((entry) => entry.runtimeName)).toEqual(["skill-a"]);
    });
  });

  it("re-scans when a skill directory is added to or removed from the root", async () => {
    await withTempDir(async (dir) => {
      const { moduleDir, fallbackRoot } = await makeModuleLayout(dir);
      const skillA = path.join(fallbackRoot, "skill-a");
      await fs.mkdir(skillA, { recursive: true });

      expect((await listPaperclipSkillEntries(moduleDir)).map((entry) => entry.runtimeName)).toEqual(["skill-a"]);

      await fs.mkdir(path.join(fallbackRoot, "skill-b"));
      const afterAdd = await listPaperclipSkillEntries(moduleDir);
      expect(afterAdd.map((entry) => entry.runtimeName).sort()).toEqual(["skill-a", "skill-b"]);

      await fs.rm(path.join(fallbackRoot, "skill-b"), { recursive: true, force: true });
      const afterRemove = await listPaperclipSkillEntries(moduleDir);
      expect(afterRemove.map((entry) => entry.runtimeName)).toEqual(["skill-a"]);
    });
  });

  it("follows a higher-priority candidate that appears after the first scan", async () => {
    await withTempDir(async (dir) => {
      const { moduleDir, priorityRoot, fallbackRoot } = await makeModuleLayout(dir);
      await fs.mkdir(path.join(fallbackRoot, "skill-fallback"), { recursive: true });

      const first = await listPaperclipSkillEntries(moduleDir);
      expect(first.map((entry) => entry.runtimeName)).toEqual(["skill-fallback"]);

      await fs.mkdir(path.join(priorityRoot, "skill-priority"), { recursive: true });
      const second = await listPaperclipSkillEntries(moduleDir);
      expect(second.map((entry) => entry.runtimeName)).toEqual(["skill-priority"]);
      expect(second[0]?.source).toBe(path.join(priorityRoot, "skill-priority"));
    });
  });

  it("returns an empty list when no candidate root exists", async () => {
    await withTempDir(async (dir) => {
      const { moduleDir } = await makeModuleLayout(dir);
      await expect(listPaperclipSkillEntries(moduleDir)).resolves.toEqual([]);
    });
  });

  it("is re-exported through server-utils for existing consumers", () => {
    expect(serverUtils.listPaperclipSkillEntries).toBe(listPaperclipSkillEntries);
    expect(typeof serverUtils.resolvePaperclipSkillsDir).toBe("function");
    expect(typeof serverUtils.resetPaperclipSkillEntriesScanCacheForTests).toBe("function");
  });
});
