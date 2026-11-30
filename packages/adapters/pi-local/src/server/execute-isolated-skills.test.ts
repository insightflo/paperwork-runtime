import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execute, resetPiSkillsInjectCacheForTests } from "./execute.js";
import { resetPiModelsCacheForTests } from "./models.js";
import { usePiIsolatedSkillsDir } from "./runtime-paths.js";

async function writeFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv.includes("--list-models")) {
  process.stdout.write("provider  model\\n");
  process.stdout.write("test  model\\n");
  process.exit(0);
}
let input = "";
let proceedTimer = null;
const proceed = () => {
  if (process.env.PI_TEST_CAPTURE_PATH) {
    fs.writeFileSync(process.env.PI_TEST_CAPTURE_PATH, JSON.stringify({ argv, input }, null, 2));
  }
  process.stdout.write(JSON.stringify({ type: "turn_end", message: { role: "assistant", content: "ok" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  process.exit(0);
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (proceedTimer) clearTimeout(proceedTimer);
  proceedTimer = setTimeout(proceed, 5);
});
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

async function makeSkill(root: string, name: string, body = `# ${name}\n`): Promise<string> {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), body, "utf8");
  return dir;
}

async function snapshotSkillDir(dir: string): Promise<string[]> {
  const names = (await fs.readdir(dir)).sort();
  return Promise.all(names.map(async (name) => {
    const fullPath = path.join(dir, name);
    const stat = await fs.lstat(fullPath);
    if (stat.isSymbolicLink()) return `${name}:symlink:${await fs.readlink(fullPath)}`;
    if (stat.isDirectory()) return `${name}:dir`;
    return `${name}:file`;
  }));
}

function buildContext(input: {
  command: string;
  cwd: string;
  home: string;
  capturePath: string;
  runtimeSkills: Array<{ key: string; runtimeName: string; source: string; required?: boolean }>;
  desiredSkills?: string[];
}): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Pi worker",
      adapterType: "pi_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config: {
      command: input.command,
      cwd: input.cwd,
      model: "test/model",
      env: {
        HOME: input.home,
        PI_TEST_CAPTURE_PATH: input.capturePath,
      },
      paperclipRuntimeSkills: input.runtimeSkills,
      ...(input.desiredSkills
        ? { paperclipSkillSync: { desiredSkills: input.desiredSkills } }
        : {}),
    },
    context: {},
    onLog: async () => {},
  };
}

async function withFixture<T>(fn: (fixture: {
  root: string;
  cwd: string;
  home: string;
  legacySkillsDir: string;
  command: string;
  capturePath: string;
}) => Promise<T>): Promise<T> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-isolated-skills-"));
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "home");
  const legacySkillsDir = path.join(home, ".pi", "agent", "skills");
  const command = path.join(root, "pi");
  const capturePath = path.join(root, "capture.json");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(legacySkillsDir, { recursive: true });
  await writeFakePi(command);
  try {
    return await fn({ root, cwd, home, legacySkillsDir, command, capturePath });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function runAndReadSkillArg(ctx: AdapterExecutionContext, capturePath: string): Promise<string> {
  const result = await execute(ctx);
  expect(result.exitCode).toBe(0);
  const captured = JSON.parse(await fs.readFile(capturePath, "utf8")) as { argv: string[] };
  return captured.argv[captured.argv.indexOf("--skill") + 1]!;
}

describe("pi_local isolated skill directory", () => {
  beforeEach(() => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
    delete process.env.PAPERWORK_PI_ISOLATED_SKILLS;
  });

  afterEach(() => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
    delete process.env.PAPERWORK_PI_ISOLATED_SKILLS;
  });

  it("passes an isolated dir containing only required and explicitly desired skills", async () => {
    await withFixture(async ({ root, cwd, home, legacySkillsDir, command, capturePath }) => {
      for (let index = 0; index < 12; index += 1) {
        await makeSkill(legacySkillsDir, `polluted-${index}`);
      }
      const requiredAlpha = await makeSkill(path.join(root, "sources"), "required-alpha");
      const requiredBeta = await makeSkill(path.join(root, "sources"), "required-beta");
      const extraCompany = await makeSkill(path.join(root, "sources"), "extra-company");
      const legacyBefore = await snapshotSkillDir(legacySkillsDir);

      const ctx = buildContext({
        command,
        cwd,
        home,
        capturePath,
        runtimeSkills: [
          { key: "paperclipai/paperclip/required-alpha", runtimeName: "required-alpha", source: requiredAlpha, required: true },
          { key: "paperclipai/paperclip/required-beta", runtimeName: "required-beta", source: requiredBeta, required: true },
          { key: "company/extra-company", runtimeName: "extra-company", source: extraCompany },
        ],
        desiredSkills: ["company/extra-company"],
      });

      const skillArg = await runAndReadSkillArg(ctx, capturePath);
      const expectedIsolatedDir = path.join(home, ".pi", "paperclip-managed", "skills", "agent-1");
      expect(skillArg).toBe(expectedIsolatedDir);
      expect(skillArg).not.toBe(legacySkillsDir);
      expect((await fs.readdir(skillArg)).sort()).toEqual([
        "extra-company",
        "required-alpha",
        "required-beta",
      ]);
      await expect(fs.readlink(path.join(skillArg, "required-alpha"))).resolves.toBe(requiredAlpha);
      await expect(fs.readlink(path.join(skillArg, "required-beta"))).resolves.toBe(requiredBeta);
      await expect(fs.readlink(path.join(skillArg, "extra-company"))).resolves.toBe(extraCompany);
      expect(await snapshotSkillDir(legacySkillsDir)).toEqual(legacyBefore);
    });
  });

  it("links a missing explicit desired skill from legacy without pulling polluted skills", async () => {
    await withFixture(async ({ root, cwd, home, legacySkillsDir, command, capturePath }) => {
      for (let index = 0; index < 12; index += 1) {
        await makeSkill(legacySkillsDir, `polluted-${index}`);
      }
      const legacyDesired = await makeSkill(legacySkillsDir, "legacy-desired");
      const requiredAlpha = await makeSkill(path.join(root, "sources"), "required-alpha");
      const legacyBefore = await snapshotSkillDir(legacySkillsDir);

      const ctx = buildContext({
        command,
        cwd,
        home,
        capturePath,
        runtimeSkills: [
          { key: "paperclipai/paperclip/required-alpha", runtimeName: "required-alpha", source: requiredAlpha, required: true },
        ],
        desiredSkills: ["external/legacy-desired"],
      });

      const skillArg = await runAndReadSkillArg(ctx, capturePath);
      expect((await fs.readdir(skillArg)).sort()).toEqual(["legacy-desired", "required-alpha"]);
      await expect(fs.readlink(path.join(skillArg, "legacy-desired"))).resolves.toBe(legacyDesired);
      expect((await fs.readdir(skillArg)).some((name) => name.startsWith("polluted-"))).toBe(false);
      expect(await snapshotSkillDir(legacySkillsDir)).toEqual(legacyBefore);
    });
  });

  it("falls back to the legacy shared skills dir when PAPERWORK_PI_ISOLATED_SKILLS=0", async () => {
    await withFixture(async ({ root, cwd, home, legacySkillsDir, command, capturePath }) => {
      const requiredAlpha = await makeSkill(path.join(root, "sources"), "required-alpha");
      const ctx = buildContext({
        command,
        cwd,
        home,
        capturePath,
        runtimeSkills: [
          { key: "paperclipai/paperclip/required-alpha", runtimeName: "required-alpha", source: requiredAlpha, required: true },
        ],
      });

      process.env.PAPERWORK_PI_ISOLATED_SKILLS = "0";
      const skillArg = await runAndReadSkillArg(ctx, capturePath);
      expect(skillArg).toBe(legacySkillsDir);
    });
  });

  it("also honors the adapter env escape hatch", () => {
    expect(usePiIsolatedSkillsDir({ env: { PAPERWORK_PI_ISOLATED_SKILLS: "false" } })).toBe(false);
    expect(usePiIsolatedSkillsDir({ env: { PAPERWORK_PI_ISOLATED_SKILLS: "1" } })).toBe(true);
  });
});
