import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../../..");
const GENERATE_ENV = path.join(REPO_ROOT, "scripts", "generate-env.mjs");

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

function runGenerateEnv(args: string[]) {
  return spawnSync(process.execPath, [GENERATE_ENV, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

describe("Docker and environment documentation parity", () => {
  it("keeps Dockerfile and Compose files aligned on container port 3100", () => {
    const dockerfile = readRepoFile("Dockerfile");
    expect(dockerfile).toContain("PORT=3100");
    expect(dockerfile).toMatch(/^\s*EXPOSE 3100\s*$/m);
    expect(dockerfile).not.toContain("3200:3200");

    const composePortMapping = /^\s*-\s*"?(?:3100|\$\{PAPERWORK_PORT:-3100\}):3100"?\s*$/m;
    for (const relativePath of ["docker-compose.yml", "docker-compose.quickstart.yml"]) {
      const compose = readRepoFile(relativePath);
      expect(compose).toContain('PORT: "3100"');
      expect(compose).toMatch(composePortMapping);
      expect(compose).not.toContain("3200:3200");
    }
  });

  it("keeps stale port-3200 Docker run examples out of Docker and development docs", () => {
    const docs = [
      "docs/deploy/docker.md",
      "docs/ko/deploy/docker.md",
      "doc/DOCKER.md",
      "doc/DEVELOPING.md",
    ];
    const stalePortMapping = /-p\s+3200:3200/;

    for (const relativePath of docs) {
      const content = readRepoFile(relativePath);
      expect(content).not.toMatch(stalePortMapping);
      expect(content).toContain("BETTER_AUTH_SECRET");
    }
  });

  it("documents canonical PAPERWORK environment names and SMTP settings in both languages", () => {
    for (const relativePath of [
      "docs/deploy/environment-variables.md",
      "docs/ko/deploy/environment-variables.md",
    ]) {
      const content = readRepoFile(relativePath);
      expect(content).toContain("PAPERWORK_HOME");
      expect(content).toContain("PAPERCLIP_HOME");
      expect(content).toContain("PAPERWORK_SMTP_HOST");
      expect(content).toContain("BETTER_AUTH_SECRET");
    }
  });

  it("generates a protected env file and only overwrites it with --force", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperwork-env-"));
    try {
      const outputPath = path.join(tempDir, ".env");
      const secretLine = /^BETTER_AUTH_SECRET=[0-9a-f]{64}$/m;

      const created = runGenerateEnv(["--yes", "--output", outputPath]);
      expect(created.status).toBe(0);
      const initialEnv = fs.readFileSync(outputPath, "utf8");
      expect(initialEnv).toMatch(secretLine);
      expect(initialEnv).toContain("PAPERWORK_PORT=3100");
      expect(fs.statSync(outputPath).mode & 0o777).toBe(0o600);

      const refused = runGenerateEnv(["--yes", "--output", outputPath]);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("refusing to overwrite");
      expect(fs.readFileSync(outputPath, "utf8")).toBe(initialEnv);

      const forced = runGenerateEnv(["--yes", "--output", outputPath, "--force"]);
      expect(forced.status).toBe(0);
      expect(fs.readFileSync(outputPath, "utf8")).toMatch(secretLine);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
