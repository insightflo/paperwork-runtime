import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentInstructionsService } from "../services/agent-instructions.js";

type TestAgent = {
  id: string;
  companyId: string;
  name: string;
  adapterConfig: Record<string, unknown>;
};

function makeAgent(adapterConfig: Record<string, unknown>): TestAgent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Agent 1",
    adapterConfig,
  };
}

async function makeTempDir(prefix: string) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeFiles(rootPath: string, files: Record<string, string>) {
  await Promise.all(Object.entries(files).map(async ([relativePath, content]) => {
    const absolutePath = path.join(rootPath, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, content, "utf8");
  }));
}

describe("misc services performance optimizations", () => {
  const originalPaperclipHome = process.env.PAPERCLIP_HOME;
  const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = originalPaperclipHome;
    if (originalPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId;

    await Promise.all([...cleanupDirs].map(async (dir) => {
      await fs.rm(dir, { recursive: true, force: true });
      cleanupDirs.delete(dir);
    }));
  });

  it("keeps nested bundle listings complete and sorted with parallel traversal", async () => {
    const externalRoot = await makeTempDir("paperclip-perf-instructions-tree-");
    cleanupDirs.add(externalRoot);
    await writeFiles(externalRoot, {
      "AGENTS.md": "# Agent\n",
      "alpha/one.md": "one\n",
      "alpha/nested/two.md": "two\n",
      "beta/three.md": "three\n",
      "beta/nested/deep/four.md": "four\n",
    });

    const svc = agentInstructionsService();
    const bundle = await svc.getBundle(makeAgent({
      instructionsBundleMode: "external",
      instructionsRootPath: externalRoot,
      instructionsEntryFile: "AGENTS.md",
      instructionsFilePath: path.join(externalRoot, "AGENTS.md"),
    }));

    expect(bundle.files.map((file) => file.path)).toEqual([
      "AGENTS.md",
      "alpha/nested/two.md",
      "alpha/one.md",
      "beta/nested/deep/four.md",
      "beta/three.md",
    ]);
    expect(bundle.files.find((file) => file.path === "AGENTS.md")).toMatchObject({
      isEntryFile: true,
      markdown: true,
      size: 8,
    });
    expect(bundle.files.find((file) => file.path === "beta/nested/deep/four.md")).toMatchObject({
      isEntryFile: false,
      markdown: true,
      size: 5,
    });
  });

  it("materializes nested files with the same final contents when writes are parallel", async () => {
    const paperclipHome = await makeTempDir("paperclip-perf-instructions-home-");
    cleanupDirs.add(paperclipHome);
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";

    const svc = agentInstructionsService();
    const result = await svc.materializeManagedBundle(makeAgent({}), {
      "docs/alpha.md": "alpha\n",
      "docs/nested/beta.md": "beta\n",
      "runbooks/gamma.md": "gamma\n",
      "docs//collision.md": "first\n",
      "docs/collision.md": "second\n",
    }, { entryFile: "docs/alpha.md" });

    expect(result.bundle.files.map((file) => file.path)).toEqual([
      "docs/alpha.md",
      "docs/collision.md",
      "docs/nested/beta.md",
      "runbooks/gamma.md",
    ]);
    await expect(fs.readFile(path.join(result.bundle.rootPath!, "docs", "collision.md"), "utf8"))
      .resolves.toBe("second\n");
    await expect(fs.readFile(path.join(result.bundle.rootPath!, "docs", "nested", "beta.md"), "utf8"))
      .resolves.toBe("beta\n");
    await expect(fs.readFile(path.join(result.bundle.rootPath!, "runbooks", "gamma.md"), "utf8"))
      .resolves.toBe("gamma\n");
  });
});
