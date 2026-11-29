import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { cleanupExecutionWorkspaceArtifacts } from "../services/workspace-runtime.js";

describe("perf storage service optimizations", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(tempRoots.map((root) => fs.rm(root, { recursive: true, force: true })));
    tempRoots.length = 0;
  });

  it("creates missing storage parent directories only on the cold write path", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-perf-storage-"));
    tempRoots.push(root);
    const provider = createLocalDiskStorageProvider(root);
    const mkdirSpy = vi.spyOn(fs, "mkdir");
    const put = (name: string) => {
      const body = Buffer.from(`body:${name}`, "utf8");
      return provider.putObject({
        objectKey: `company-1/nested/${name}`,
        body,
        contentType: "text/plain",
        contentLength: body.length,
      });
    };

    await put("one.txt");
    await put("two.txt");
    expect(mkdirSpy).toHaveBeenCalledTimes(1);

    await fs.rm(path.join(root, "company-1", "nested"), { recursive: true, force: true });
    await put("three.txt");
    expect(mkdirSpy).toHaveBeenCalledTimes(2);
    await expect(fs.readFile(path.join(root, "company-1", "nested", "three.txt"), "utf8")).resolves.toBe("body:three.txt");
  });

  it("preserves complete stdout and stderr from failing workspace commands", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-perf-workspace-"));
    tempRoots.push(workspaceRoot);
    const result = await cleanupExecutionWorkspaceArtifacts({
      workspace: {
        id: "execution-workspace-perf",
        cwd: workspaceRoot,
        providerType: "local_fs",
        providerRef: null,
        branchName: null,
        repoUrl: null,
        baseRef: null,
        projectId: "project-1",
        projectWorkspaceId: "workspace-1",
        sourceIssueId: null,
        metadata: { createdByRuntime: false },
      },
      projectWorkspace: null,
      teardownCommand: "node -e \"for(let i=0;i<200;i++)process.stdout.write('out'+i+';');for(let i=0;i<200;i++)process.stderr.write('err'+i+';');process.exitCode=1\"",
    });

    const warning = result.warnings.join("\n");
    expect(warning).toContain("out199;");
    expect(warning).toContain("err199;");
  });
});
