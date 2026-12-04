import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const RESOLVER_SCRIPT = path.resolve(
  import.meta.dirname,
  "../../../scripts/resolve-shared-cargo-target.sh",
);

function buildCleanEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CARGO_TARGET_DIR;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function initRepoWithLinkedWorktree(tempRoot: string): {
  primaryRepo: string;
  linkedWorktree: string;
} {
  const primaryRepo = path.join(tempRoot, "primary-repo");
  const linkedWorktree = path.join(tempRoot, "linked-wt");
  mkdirSync(primaryRepo, { recursive: true });

  execFileSync("git", ["init"], { cwd: primaryRepo, stdio: "pipe" });
  execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init"],
    { cwd: primaryRepo, stdio: "pipe" },
  );
  execFileSync("git", ["worktree", "add", "-b", "feat/wt-test", linkedWorktree], {
    cwd: primaryRepo,
    stdio: "pipe",
  });

  return { primaryRepo, linkedWorktree };
}

describe("scripts/resolve-shared-cargo-target.sh (Defect 7 contract)", () => {
  it("resolves primary checkout and linked worktree to the exact same shared <primary>/target", () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "shared-cargo-target-"));
    try {
      const { primaryRepo, linkedWorktree } = initRepoWithLinkedWorktree(tempRoot);
      const expectedTarget = path.join(realpathSync(primaryRepo), "target");
      const env = buildCleanEnv();

      const fromPrimary = execFileSync("bash", [RESOLVER_SCRIPT], {
        cwd: primaryRepo,
        env,
        encoding: "utf8",
      }).trim();

      const fromWorktree = execFileSync("bash", [RESOLVER_SCRIPT], {
        cwd: linkedWorktree,
        env,
        encoding: "utf8",
      }).trim();

      expect(fromPrimary).toBe(expectedTarget);
      expect(fromWorktree).toBe(expectedTarget);
      expect(fromWorktree).toBe(fromPrimary);
      expect(existsSync(path.join(linkedWorktree, "target"))).toBe(false);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves explicit CARGO_TARGET_DIR override unchanged in both primary and linked worktree", () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "shared-cargo-override-"));
    try {
      const { primaryRepo, linkedWorktree } = initRepoWithLinkedWorktree(tempRoot);
      const customTarget = "/custom/path";
      const env = buildCleanEnv({ CARGO_TARGET_DIR: customTarget });

      const fromPrimary = execFileSync("bash", [RESOLVER_SCRIPT], {
        cwd: primaryRepo,
        env,
        encoding: "utf8",
      }).trim();

      const fromWorktree = execFileSync("bash", [RESOLVER_SCRIPT], {
        cwd: linkedWorktree,
        env,
        encoding: "utf8",
      }).trim();

      expect(fromPrimary).toBe(customTarget);
      expect(fromWorktree).toBe(customTarget);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
