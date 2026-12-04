import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPaperclipRuntimeBrief,
  createDefaultSessionCodec,
  type AcpFlavor,
} from "@paperclipai/adapter-utils";
import { createManagedProviderDriver } from "@paperclipai/adapter-utils/managed-driver";
import {
  buildPaperclipExecutionEnv,
  isPaperclipRuntimeEnvKey,
  sanitizeInheritedPaperclipEnv,
} from "@paperclipai/adapter-utils/paperclip-env";
import { buildClaudeRuntimeConfig } from "../../../packages/adapters/claude-local/src/server/runtime-config.js";
import { buildCommandCodeRunEnv } from "../../../packages/adapters/commandcode-local/src/server/env.js";
import { getServerAdapter } from "../adapters/registry.js";

const tempRoots: string[] = [];
const ORIGINAL_RUN_SCRATCH = process.env.PAPERWORK_RUN_SCRATCH_DIR;
const ORIGINAL_AGENT_HOME = process.env.PAPERWORK_AGENT_HOME_DIR;
const ORIGINAL_TMPDIR = process.env.TMPDIR;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  if (ORIGINAL_RUN_SCRATCH === undefined) delete process.env.PAPERWORK_RUN_SCRATCH_DIR;
  else process.env.PAPERWORK_RUN_SCRATCH_DIR = ORIGINAL_RUN_SCRATCH;
  if (ORIGINAL_AGENT_HOME === undefined) delete process.env.PAPERWORK_AGENT_HOME_DIR;
  else process.env.PAPERWORK_AGENT_HOME_DIR = ORIGINAL_AGENT_HOME;
  if (ORIGINAL_TMPDIR === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = ORIGINAL_TMPDIR;

  while (tempRoots.length > 0) {
    await fs.rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("run-scratch adapter env & runtime brief contract", () => {
  it("propagates PAPERWORK_RUN_SCRATCH_DIR + PAPERWORK_AGENT_HOME_DIR and leaves TMPDIR untouched across all local CLI adapters", async () => {
    const root = await makeTempDir("pw-adapter-env-");
    const homeDir = path.join(root, "home");
    const preservedTmpDir = path.join(root, "preserved-tmpdir");
    const cwd = path.join(root, "project");
    const agentHome = path.join(root, "workspaces", randomUUID());
    const runScratchDir = path.join(root, "companies", randomUUID(), "scratch", "runs", randomUUID());
    const codexHome = path.join(root, "codex-home");
    const captureScript = path.join(root, "capture-env.sh");
    await Promise.all([
      fs.mkdir(homeDir, { recursive: true }),
      fs.mkdir(preservedTmpDir, { recursive: true }),
      fs.mkdir(cwd, { recursive: true }),
      fs.mkdir(agentHome, { recursive: true }),
      fs.mkdir(runScratchDir, { recursive: true }),
      fs.mkdir(codexHome, { recursive: true }),
    ]);
    await fs.writeFile(
      captureScript,
      [
        "#!/bin/sh",
        'node -e "const fs=require(\'node:fs\');fs.writeFileSync(process.env.CAPTURE_FILE,JSON.stringify({PAPERWORK_RUN_SCRATCH_DIR:process.env.PAPERWORK_RUN_SCRATCH_DIR,PAPERWORK_AGENT_HOME_DIR:process.env.PAPERWORK_AGENT_HOME_DIR,AGENT_HOME:process.env.AGENT_HOME,TMPDIR:process.env.TMPDIR}))"',
      ].join("\n"),
      { mode: 0o755 },
    );

    process.env.TMPDIR = preservedTmpDir;
    const agent = { id: randomUUID(), companyId: randomUUID(), name: "Worker", adapterType: "process", adapterConfig: {} };
    const context = {
      issueId: randomUUID(),
      paperclipWorkspace: { cwd, source: "project_primary", agentHome, runScratchDir },
    };
    const noopLog = async () => {};

    const claudeCfg = await buildClaudeRuntimeConfig({
      runId: randomUUID(),
      agent,
      config: { command: captureScript, cwd },
      context,
    });
    expect(claudeCfg.env.PAPERWORK_RUN_SCRATCH_DIR).toBe(runScratchDir);
    expect(claudeCfg.env.PAPERWORK_AGENT_HOME_DIR).toBe(agentHome);
    expect(claudeCfg.env.AGENT_HOME).toBe(agentHome);
    expect(claudeCfg.env.TMPDIR).toBe(preservedTmpDir);

    const cmdCodeEnv = buildCommandCodeRunEnv({
      runId: randomUUID(),
      agent,
      config: { cwd },
      context,
      workspace: { cwd, workspaceCwd: cwd, workspaceSource: "project_primary" },
    });
    expect(cmdCodeEnv.runtimeEnv.PAPERWORK_RUN_SCRATCH_DIR).toBe(runScratchDir);
    expect(cmdCodeEnv.runtimeEnv.PAPERWORK_AGENT_HOME_DIR).toBe(agentHome);
    expect(cmdCodeEnv.runtimeEnv.AGENT_HOME).toBe(agentHome);
    expect(cmdCodeEnv.runtimeEnv.TMPDIR).toBe(preservedTmpDir);

    const stubFlavor: AcpFlavor = {
      key: "stub_managed",
      displayName: "Stub Managed",
      protocolTransport: "jsonl",
      defaultCommand: captureScript,
      sessionCodec: createDefaultSessionCodec(),
      buildArgs: () => [],
      parseLine: () => null,
      supportsSessionResume: false,
    };
    const managedDriver = createManagedProviderDriver({ flavor: stubFlavor });

    const runners: Array<{ name: string; run: (captureFile: string) => Promise<unknown> }> = [
      "claude_local", "codex_local", "pi_local", "commandcode_local", "devin_local", "process",
    ].map((type) => ({
      name: type,
      run: (captureFile) =>
        getServerAdapter(type).execute({
          runId: randomUUID(),
          agent,
          runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
          config: { command: captureScript, cwd, env: { CAPTURE_FILE: captureFile, HOME: homeDir, CODEX_HOME: codexHome } },
          context,
          onLog: noopLog,
        }),
    }));
    runners.push({
      name: "managed-driver",
      run: (captureFile) =>
        managedDriver.execute({
          runId: randomUUID(),
          agent,
          runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
          config: { command: captureScript, cwd, env: { CAPTURE_FILE: captureFile, HOME: homeDir } },
          context,
          onLog: noopLog,
        }),
    });

    for (const runner of runners) {
      const captureFile = path.join(root, `env-${runner.name}.json`);
      await runner.run(captureFile);
      const captured = JSON.parse(await fs.readFile(captureFile, "utf8")) as Record<string, string | undefined>;
      expect(captured.PAPERWORK_RUN_SCRATCH_DIR, runner.name).toBe(runScratchDir);
      expect(captured.PAPERWORK_AGENT_HOME_DIR, runner.name).toBe(agentHome);
      expect(captured.AGENT_HOME, runner.name).toBe(agentHome);
      expect(captured.TMPDIR, runner.name).toBe(preservedTmpDir);
    }
  });

  it("emits run scratch & permanent agent home guidance in runtime brief while keeping Workspace line compatible", () => {
    const brief = buildPaperclipRuntimeBrief({
      issueId: "issue-1",
      paperclipWorkspace: {
        agentHome: "/srv/pw/workspaces/agent-1",
        runScratchDir: "/srv/pw/companies/c1/scratch/runs/r1",
      },
      paperclipStepInputManifest: {
        inputs: {
          workspace: { available: true, source: "project_primary", workspaceId: "ws-1" },
        },
      },
    });

    expect(brief).toContain("- Workspace: available (project_primary) [ws-1]");
    expect(brief).toContain("- Run scratch dir ($PAPERWORK_RUN_SCRATCH_DIR): /srv/pw/companies/c1/scratch/runs/r1");
    expect(brief).toContain("- Permanent agent home ($PAPERWORK_AGENT_HOME_DIR / $AGENT_HOME): /srv/pw/workspaces/agent-1");
  });

  it("strips leaked inherited run scratch env and blocks config.env overrides", () => {
    process.env.PAPERWORK_RUN_SCRATCH_DIR = "/leaked/parent/scratch";
    process.env.PAPERWORK_AGENT_HOME_DIR = "/leaked/parent/agent-home";
    const sanitized = sanitizeInheritedPaperclipEnv(process.env);
    expect(sanitized.PAPERWORK_RUN_SCRATCH_DIR).toBeUndefined();
    expect(sanitized.PAPERWORK_AGENT_HOME_DIR).toBeUndefined();

    expect(isPaperclipRuntimeEnvKey("PAPERWORK_RUN_SCRATCH_DIR")).toBe(true);
    expect(isPaperclipRuntimeEnvKey("PAPERWORK_AGENT_HOME_DIR")).toBe(true);
    expect(isPaperclipRuntimeEnvKey("PAPERWORK_PI_ISOLATED_SKILLS")).toBe(false);

    const execEnv = buildPaperclipExecutionEnv(
      { PAPERWORK_RUN_SCRATCH_DIR: "/authoritative/scratch", PAPERWORK_AGENT_HOME_DIR: "/authoritative/agent-home" },
      { PAPERWORK_RUN_SCRATCH_DIR: "/spoofed/scratch", PAPERWORK_AGENT_HOME_DIR: "/spoofed/agent-home" },
    );
    expect(execEnv.PAPERWORK_RUN_SCRATCH_DIR).toBe("/authoritative/scratch");
    expect(execEnv.PAPERWORK_AGENT_HOME_DIR).toBe("/authoritative/agent-home");
  });
});
