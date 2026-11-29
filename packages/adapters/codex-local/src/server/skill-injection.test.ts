import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureCodexSkillsInjected } from "./execute.js";

describe("ensureCodexSkillsInjected", () => {
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    await Promise.all(Array.from(cleanupDirs).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  it("links independent skills concurrently while preserving input-ordered logs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-skills-"));
    cleanupDirs.add(root);
    const alphaSource = path.join(root, "source", "alpha");
    const betaSource = path.join(root, "source", "beta");
    const skillsHome = path.join(root, ".agents", "skills");
    await fs.mkdir(alphaSource, { recursive: true });
    await fs.mkdir(betaSource, { recursive: true });

    const skillsEntries = [
      { key: "paperclipai/paperclip/alpha", runtimeName: "alpha", source: alphaSource },
      { key: "paperclipai/paperclip/beta", runtimeName: "beta", source: betaSource },
    ];
    let activeLinks = 0;
    let maxActiveLinks = 0;
    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];

    await ensureCodexSkillsInjected(
      async (stream, chunk) => {
        logs.push({ stream, chunk });
      },
      {
        skillsHome,
        skillsEntries,
        desiredSkillNames: skillsEntries.map((entry) => entry.key),
        linkSkill: async (source, target) => {
          activeLinks += 1;
          maxActiveLinks = Math.max(maxActiveLinks, activeLinks);
          await new Promise((resolve) => setTimeout(resolve, 25));
          await fs.symlink(source, target);
          activeLinks -= 1;
        },
      },
    );

    expect(maxActiveLinks).toBeGreaterThan(1);
    await expect(fs.readlink(path.join(skillsHome, "alpha"))).resolves.toBe(alphaSource);
    await expect(fs.readlink(path.join(skillsHome, "beta"))).resolves.toBe(betaSource);
    expect(logs).toEqual([
      {
        stream: "stdout",
        chunk: `[paperclip] Injected Codex skill "alpha" into ${skillsHome}\n`,
      },
      {
        stream: "stdout",
        chunk: `[paperclip] Injected Codex skill "beta" into ${skillsHome}\n`,
      },
    ]);
  });

  it("treats correct existing symlinks as already injected without relinking", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-skills-existing-"));
    cleanupDirs.add(root);
    const source = path.join(root, "source", "alpha");
    const skillsHome = path.join(root, ".agents", "skills");
    await fs.mkdir(source, { recursive: true });
    await fs.mkdir(skillsHome, { recursive: true });
    await fs.symlink(source, path.join(skillsHome, "alpha"));

    const logs: string[] = [];
    await ensureCodexSkillsInjected(
      async (_stream, chunk) => {
        logs.push(chunk);
      },
      {
        skillsHome,
        skillsEntries: [{ key: "paperclipai/paperclip/alpha", runtimeName: "alpha", source }],
        desiredSkillNames: ["paperclipai/paperclip/alpha"],
        linkSkill: async () => {
          throw new Error("correct symlink must not be relinked");
        },
      },
    );

    expect(logs).toEqual([]);
    await expect(fs.readlink(path.join(skillsHome, "alpha"))).resolves.toBe(source);
  });
});
