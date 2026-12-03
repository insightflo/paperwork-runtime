import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ThinAdapterExecutionContext } from "@paperclipai/adapter-utils";
import { afterEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";
import { usePiIsolatedSkillsDir } from "./runtime-paths.js";

async function writeFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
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

function buildContext(input: {
  command: string;
  cwd: string;
  home: string;
  capturePath: string;
  preparedSkillsDir?: string;
}): ThinAdapterExecutionContext {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Pi worker", adapterType: "pi_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      command: input.command,
      cwd: input.cwd,
      model: "test/model",
      env: { HOME: input.home, PI_TEST_CAPTURE_PATH: input.capturePath },
    },
    context: {},
    ...(input.preparedSkillsDir
      ? {
          preparedExecution: {
            cwd: input.cwd,
            env: { ...process.env, HOME: input.home, PI_TEST_CAPTURE_PATH: input.capturePath } as Record<string, string>,
            redactedEnv: {},
            prompt: "ping",
            skillsDir: input.preparedSkillsDir,
            resumeSessionId: null,
          },
        }
      : {}),
    onLog: async () => {},
  };
}

describe("pi_local skills dir resolution", () => {
  afterEach(() => {
    delete process.env.PAPERWORK_PI_ISOLATED_SKILLS;
  });

  it("uses preparedExecution.skillsDir when provided by runtime", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-skills-dir-"));
    try {
      const cwd = path.join(root, "workspace");
      const home = path.join(root, "home");
      const preparedSkillsDir = path.join(root, "prepared-skills");
      const command = path.join(root, "pi");
      const capturePath = path.join(root, "capture.json");
      await fs.mkdir(cwd, { recursive: true });
      await fs.mkdir(home, { recursive: true });
      await fs.mkdir(preparedSkillsDir, { recursive: true });
      await writeFakePi(command);

      const res = await execute(buildContext({ command, cwd, home, capturePath, preparedSkillsDir }));
      expect(res.exitCode).toBe(0);
      const captured = JSON.parse(await fs.readFile(capturePath, "utf8")) as { argv: string[] };
      expect(captured.argv[captured.argv.indexOf("--skill") + 1]).toBe(preparedSkillsDir);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("defaults to isolated dir and falls back to legacy shared skills dir when PAPERWORK_PI_ISOLATED_SKILLS=0", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-skills-fallback-"));
    try {
      const cwd = path.join(root, "workspace");
      const home = path.join(root, "home");
      const command = path.join(root, "pi");
      const capturePath = path.join(root, "capture.json");
      await fs.mkdir(cwd, { recursive: true });
      await fs.mkdir(home, { recursive: true });
      await writeFakePi(command);

      await execute(buildContext({ command, cwd, home, capturePath }));
      const isoCaptured = JSON.parse(await fs.readFile(capturePath, "utf8")) as { argv: string[] };
      expect(isoCaptured.argv[isoCaptured.argv.indexOf("--skill") + 1]).toBe(
        path.join(home, ".pi", "paperclip-managed", "skills", "agent-1"),
      );

      process.env.PAPERWORK_PI_ISOLATED_SKILLS = "0";
      await execute(buildContext({ command, cwd, home, capturePath }));
      const legacyCaptured = JSON.parse(await fs.readFile(capturePath, "utf8")) as { argv: string[] };
      expect(legacyCaptured.argv[legacyCaptured.argv.indexOf("--skill") + 1]).toBe(
        path.join(home, ".pi", "agent", "skills"),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("honors the adapter env escape hatch", () => {
    expect(usePiIsolatedSkillsDir({ env: { PAPERWORK_PI_ISOLATED_SKILLS: "false" } })).toBe(false);
    expect(usePiIsolatedSkillsDir({ env: { PAPERWORK_PI_ISOLATED_SKILLS: "1" } })).toBe(true);
  });
});
