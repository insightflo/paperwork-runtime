import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execute, resetPiSkillsInjectCacheForTests } from "./execute.js";
import { resetPiModelsCacheForTests } from "./models.js";
import { PI_PER_CALL_TIME_FUSE_ERROR_CODE } from "./turn-loop-guard.js";

async function writeExecutable(filePath: string, content: string): Promise<void> {
  await fs.writeFile(filePath, content, "utf8");
  await fs.chmod(filePath, 0o755);
}

async function prepareFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-ownership-"));
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "home");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  const command = path.join(root, "pi");
  const capturePath = path.join(root, "stdin-capture.ndjson");
  const daemonPidPath = path.join(root, "daemon.pid");
  const launcherPath = path.join(root, "launcher.js");
  const intermediatePath = path.join(root, "intermediate.js");
  const daemonPath = path.join(root, "daemon.js");

  await writeExecutable(daemonPath, `setInterval(() => {}, 1000);\n`);
  await writeExecutable(intermediatePath, `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const daemonDelayMs = Number(process.env.PI_TEST_DAEMON_DELAY_MS ?? "0");
const exitDelayMs = Number(process.env.PI_TEST_INTERMEDIATE_EXIT_DELAY_MS ?? "250");
const spawnDaemon = () => {
  const daemon = spawn(process.execPath, [${JSON.stringify(daemonPath)}], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
    env: process.env,
  });
  fs.writeFileSync(process.env.PI_TEST_DAEMON_PID_PATH, String(daemon.pid));
};
if (daemonDelayMs === 0) spawnDaemon();
else setTimeout(spawnDaemon, daemonDelayMs);
setTimeout(() => process.exit(0), daemonDelayMs + exitDelayMs);
`);
  await writeExecutable(launcherPath, `
const { spawn } = require("node:child_process");
spawn(process.execPath, [${JSON.stringify(intermediatePath)}], {
  stdio: ["ignore", "inherit", "inherit"],
  env: process.env,
});
setTimeout(() => process.exit(0), 350);
`);
  await writeExecutable(command, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
if (process.argv.includes("--list-models")) {
  process.stdout.write("provider  model\\n");
  process.stdout.write("test  model\\n");
  process.exit(0);
}
let started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  fs.appendFileSync(process.env.PI_TEST_CAPTURE_PATH, chunk);
  if (started) return;
  started = true;
  if (process.env.PI_TEST_PREFUSE_OUTPUT === "1") {
    process.stdout.write(JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        content: "pre-fuse usage evidence",
        usage: { input: 123, output: 45, cacheRead: 67, cost: { total: 0.0123 } },
      },
    }) + "\\n");
    process.stderr.write("pre-fuse stderr marker\\n");
  }
  spawn(process.execPath, [${JSON.stringify(launcherPath)}], {
    stdio: ["ignore", "inherit", "inherit"],
    env: process.env,
  });
  process.stdout.write(JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "daemon-call",
    toolName: "bash",
    args: { command: "daemonize" },
  }) + "\\n");
});
`);
  return { root, cwd, home, command, capturePath, daemonPidPath };
}

function buildContext(
  fixture: Awaited<ReturnType<typeof prepareFixture>>,
  options: { env?: Record<string, string>; perCallTimeFuse?: Record<string, number> } = {},
): AdapterExecutionContext {
  return {
    runId: "run-ownership",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Pi worker",
      adapterType: "pi_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      command: fixture.command,
      cwd: fixture.cwd,
      model: "test/model",
      env: {
        HOME: fixture.home,
        PI_TEST_CAPTURE_PATH: fixture.capturePath,
        PI_TEST_DAEMON_PID_PATH: fixture.daemonPidPath,
        ...options.env,
      },
      perCallTimeFuse: {
        defaultBudgetMs: 700,
        shutdownHardBoundMs: 2_000,
        ownershipPollMs: 50,
        ...options.perCallTimeFuse,
      },
    },
    context: {},
    onLog: async () => {},
  };
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function killIfAlive(pid: number | null): void {
  if (pid === null || !pidIsAlive(pid)) return;
  try { process.kill(pid, "SIGKILL"); } catch {}
}

describe("pi_local continuous process ownership integration", () => {
  beforeEach(() => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
  });

  afterEach(() => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
  });

  it("terminates an early double-forked setsid daemon that inherited pipes before resolving", async () => {
    const fixture = await prepareFixture();
    let daemonPid: number | null = null;
    const startedAt = performance.now();
    try {
      const result = await execute(buildContext(fixture));
      daemonPid = Number(await fs.readFile(fixture.daemonPidPath, "utf8"));

      expect(result.errorCode).toBe(PI_PER_CALL_TIME_FUSE_ERROR_CODE);
      expect(result.errorMeta?.shutdown).toMatchObject({
        complete: true,
        bounded: true,
        survivors: 0,
      });
      expect(pidIsAlive(daemonPid)).toBe(false);
      expect(performance.now() - startedAt).toBeLessThan(4_000);
    } finally {
      killIfAlive(daemonPid);
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  }, 10_000);

  it("preserves pre-fuse output and usage when inherited pipes keep close pending", async () => {
    const fixture = await prepareFixture();
    let daemonPid: number | null = null;
    const startedAt = performance.now();
    try {
      const result = await execute(buildContext(fixture, {
        env: {
          PI_TEST_PREFUSE_OUTPUT: "1",
          PI_TEST_DAEMON_DELAY_MS: "600",
          PI_TEST_INTERMEDIATE_EXIT_DELAY_MS: "5",
        },
        perCallTimeFuse: {
          defaultBudgetMs: 1_200,
          shutdownHardBoundMs: 1_000,
          ownershipPollMs: 10_000,
        },
      }));
      daemonPid = Number(await fs.readFile(fixture.daemonPidPath, "utf8"));

      expect(result.errorCode).toBe(PI_PER_CALL_TIME_FUSE_ERROR_CODE);
      expect(pidIsAlive(daemonPid)).toBe(true);
      expect(String(result.resultJson?.stdout ?? "")).toContain("pre-fuse usage evidence");
      expect(String(result.resultJson?.stderr ?? "")).toContain("pre-fuse stderr marker");
      expect(result.usage).toMatchObject({
        inputTokens: 123,
        outputTokens: 45,
        cachedInputTokens: 67,
      });
      expect(result.costUsd).toBeCloseTo(0.0123, 4);
      expect(result.costPricingStatus).toBe("measured");
      expect(performance.now() - startedAt).toBeLessThan(7_000);
    } finally {
      killIfAlive(daemonPid);
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  }, 10_000);

});
