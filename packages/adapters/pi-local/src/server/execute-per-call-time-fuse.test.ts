import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execute, resetPiSkillsInjectCacheForTests } from "./execute.js";
import { resetPiModelsCacheForTests } from "./models.js";
import { PI_PER_CALL_TIME_FUSE_ERROR_CODE } from "./turn-loop-guard.js";

async function writeFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
if (argv.includes("--list-models")) {
  process.stdout.write("provider  model\\n");
  process.stdout.write("test  model\\n");
  process.exit(0);
}
if (process.env.PI_TEST_UNKNOWN_SESSION === "1") process.stderr.write("unknown session\\n");
let started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  fs.appendFileSync(process.env.PI_TEST_CAPTURE_PATH, chunk);
  if (started) return;
  started = true;
  if (process.env.PI_TEST_MODE === "build") {
    process.stdout.write(JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "build-call",
      toolName: "build",
      args: { target: "workspace" },
    }) + "\\n");
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "build-call",
        toolName: "build",
        result: "build complete",
        isError: false,
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "turn_end",
        message: { role: "assistant", content: "build complete" },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      process.exit(0);
    }, Number(process.env.PI_TEST_BUILD_MS || "120"));
    return;
  }
  const grandchild = spawn(process.execPath, [
    "-e",
    "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
  ], { stdio: "ignore" });
  fs.writeFileSync(process.env.PI_TEST_GRANDCHILD_PID_PATH, String(grandchild.pid));
  process.stdout.write(JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "hung-call",
    toolName: "bash",
    args: { command: "sleep 999" },
  }) + "\\n");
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
  mode: "hung" | "build";
  fuse: Record<string, unknown>;
  grandchildPidPath?: string;
  buildMs?: number;
  resumeSessionId?: string;
  unknownSession?: boolean;
}): AdapterExecutionContext {
  return {
    runId: `run-${input.mode}`,
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Pi worker",
      adapterType: "pi_local",
      adapterConfig: {},
    },
    runtime: { sessionId: input.resumeSessionId ?? null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      command: input.command,
      cwd: input.cwd,
      model: "test/model",
      graceSec: 1,
      env: {
        HOME: input.home,
        PI_TEST_CAPTURE_PATH: input.capturePath,
        PI_TEST_MODE: input.mode,
        ...(input.grandchildPidPath ? { PI_TEST_GRANDCHILD_PID_PATH: input.grandchildPidPath } : {}),
        ...(input.buildMs ? { PI_TEST_BUILD_MS: String(input.buildMs) } : {}),
        ...(input.unknownSession ? { PI_TEST_UNKNOWN_SESSION: "1" } : {}),
      },
      perCallTimeFuse: input.fuse,
    },
    context: {},
    onLog: async () => {},
  };
}

async function prepareFixture(mode: "hung" | "build") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `paperclip-pi-fuse-${mode}-`));
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "home");
  const command = path.join(root, "pi");
  const capturePath = path.join(root, "stdin-capture.ndjson");
  const grandchildPidPath = path.join(root, "grandchild.pid");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await writeFakePi(command);
  return { root, cwd, home, command, capturePath, grandchildPidPath };
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (!pidIsAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`process ${pid} was still alive after ${timeoutMs}ms`);
}

function killIfAlive(pid: number | null): void {
  if (pid === null || !pidIsAlive(pid)) return;
  try { process.kill(pid, "SIGKILL"); } catch {}
}

describe("pi_local per-call time fuse integration", () => {
  beforeEach(() => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
  });

  afterEach(() => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
  });

  it("aborts a silent hung call once and shuts down the child process tree in a bounded time", async () => {
    const fixture = await prepareFixture("hung");
    let grandchildPid: number | null = null;
    const startedAt = performance.now();
    try {
      const result = await execute(buildContext({
        command: fixture.command,
        cwd: fixture.cwd,
        home: fixture.home,
        capturePath: fixture.capturePath,
        mode: "hung",
        grandchildPidPath: fixture.grandchildPidPath,
        fuse: { defaultBudgetMs: 80 },
      }));

      expect(result.errorCode).toBe(PI_PER_CALL_TIME_FUSE_ERROR_CODE);
      expect(result.errorCode).not.toBe("adapter_failed");
      expect(result.errorMessage).toContain("per-call time fuse");
      expect(result.errorMessage).not.toContain("sleep 999");
      expect(result.signal).toBe("SIGTERM");
      grandchildPid = Number(await fs.readFile(fixture.grandchildPidPath, "utf8"));
      expect(Number.isInteger(grandchildPid)).toBe(true);
      await waitForPidExit(grandchildPid, 2_500);
      expect(performance.now() - startedAt).toBeLessThan(3_500);
    } finally {
      killIfAlive(grandchildPid);
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("does not silently retry a fuse-aborted resumable session when unknown-session text is present", async () => {
    const fixture = await prepareFixture("hung");
    const resumeSessionId = path.join(fixture.root, "resume.jsonl");
    await fs.writeFile(resumeSessionId, "");
    let grandchildPid: number | null = null;
    try {
      const result = await execute(buildContext({
        command: fixture.command,
        cwd: fixture.cwd,
        home: fixture.home,
        capturePath: fixture.capturePath,
        mode: "hung",
        grandchildPidPath: fixture.grandchildPidPath,
        resumeSessionId,
        unknownSession: true,
        fuse: { defaultBudgetMs: 80 },
      }));

      expect(result.errorCode).toBe(PI_PER_CALL_TIME_FUSE_ERROR_CODE);
      grandchildPid = Number(await fs.readFile(fixture.grandchildPidPath, "utf8"));
      const capture = await fs.readFile(fixture.capturePath, "utf8");
      expect(capture.match(/"type":"prompt"/g) ?? []).toHaveLength(1);
    } finally {
      killIfAlive(grandchildPid);
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("allows a trusted long-profile build tool to finish past the default fuse", async () => {
    const fixture = await prepareFixture("build");
    try {
      const result = await execute(buildContext({
        command: fixture.command,
        cwd: fixture.cwd,
        home: fixture.home,
        capturePath: fixture.capturePath,
        mode: "build",
        buildMs: 120,
        fuse: {
          defaultBudgetMs: 40,
          profile: "long",
          profiles: { long: 1_000 },
        },
      }));

      expect(result.exitCode).toBe(0);
      expect(result.errorCode ?? null).toBeNull();
      expect(result.summary).toBe("build complete");
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });
});
