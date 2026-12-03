import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildThinAdapterBaseEnv,
  redactAdapterEnv,
  resolveThinAdapterCwd,
  stripNestedAdapterEnv,
} from "./thin-adapter-env.js";
import {
  createThrottledOutputActivityEmitter,
  wrapOnLogWithThrottledActivity,
} from "./thin-adapter-liveness.js";
import { terminateChildProcessWithEscalation } from "./child-process-termination.js";

function makeFakeChild(pid = 42424) {
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    pid,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  }) as unknown as ChildProcess & {
    killed: boolean;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  };
  const kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  child.kill = kill as ChildProcess["kill"];
  return { child, kill };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

describe("thin-adapter-liveness", () => {
  it("throttles activity signals at boundary (including t=0) without dropping logs", async () => {
    let nowMs = 0;
    const signals: Array<string | undefined> = [];
    const emit = createThrottledOutputActivityEmitter((signal) => {
      signals.push(signal);
    }, { intervalMs: 5_000, now: () => nowMs });

    await emit("stdout");
    nowMs = 4_999;
    await emit("stderr");
    await emit("stdout", true);
    nowMs = 5_000;
    await emit("stderr");

    expect(signals).toEqual(["stdout_chunk", "stderr_chunk"]);
  });

  it("delivers all log chunks even when throttled or when onActivity rejects", async () => {
    let nowMs = 1_000;
    const logs: Array<[string, string]> = [];
    const onLog = wrapOnLogWithThrottledActivity(
      async (stream, chunk) => {
        logs.push([stream, chunk]);
      },
      async () => {
        throw new Error("activity sink failure");
      },
      { intervalMs: 5_000, now: () => nowMs },
    );

    await onLog("stdout", "line-1\n");
    nowMs = 1_500;
    await onLog("stderr", "line-2\n");
    nowMs = 7_000;
    await onLog("stdout", "line-3\n");

    expect(logs).toEqual([
      ["stdout", "line-1\n"],
      ["stderr", "line-2\n"],
      ["stdout", "line-3\n"],
    ]);
  });
});

describe("thin-adapter-env", () => {
  it("resolves workspace cwd except when agent_home is overridden by config.cwd", () => {
    const workspaceWins = resolveThinAdapterCwd(
      { cwd: "/configured/dir" },
      { paperclipWorkspace: { cwd: "/workspace/dir", source: "project_workspace" } },
    );
    expect(workspaceWins.cwd).toBe("/workspace/dir");
    expect(workspaceWins.effectiveWorkspaceCwd).toBe("/workspace/dir");

    const agentHomeOverridden = resolveThinAdapterCwd(
      { cwd: "/configured/dir" },
      { paperclipWorkspace: { cwd: "/agent/home", source: "agent_home" } },
    );
    expect(agentHomeOverridden.cwd).toBe("/configured/dir");
    expect(agentHomeOverridden.effectiveWorkspaceCwd).toBe("");
  });

  it("strips inherited PAPERCLIP_* and CLAUDECODE* vars, injects run context, and redacts secrets", () => {
    const stripped = stripNestedAdapterEnv({
      PATH: "/usr/bin",
      PAPERCLIP_API_KEY: "stale-secret",
      PAPERCLIP_RUN_ID: "stale-run",
      CLAUDECODE: "1",
      CLAUDECODE_EXTRA: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_SESSION: "sess-old",
      CLAUDE_CODE_PARENT_SESSION: "parent-old",
      CUSTOM_KEEP: "ok",
    });
    expect(stripped).toEqual({ PATH: "/usr/bin", CUSTOM_KEEP: "ok" });

    const built = buildThinAdapterBaseEnv({
      runId: "run-123",
      agent: { id: "agent-1", companyId: "company-1" },
      config: {
        cwd: path.resolve("/tmp/work"),
        env: {
          PAPERCLIP_API_KEY: "spoofed",
          CLAUDECODE: "1",
          OPENAI_API_KEY: "sk-live-secret",
          PLAIN_VAR: "visible",
        },
      },
      context: {
        taskId: "issue-99",
        wakeReason: "issue_assigned",
        paperclipApiUrl: "http://127.0.0.1:3100",
        paperclipWorkspace: {
          cwd: path.resolve("/tmp/ws"),
          source: "worktree",
          workspaceId: "ws-1",
          branchName: "feat/test",
        },
      },
      authToken: "jwt-token-abc",
      inheritedEnv: {
        PATH: "/usr/bin",
        PAPERCLIP_RUN_ID: "inherited-stale",
        CLAUDECODE: "1",
      },
    });

    expect(built.runtimeEnv.PAPERCLIP_RUN_ID).toBe("run-123");
    expect(built.runtimeEnv.PAPERCLIP_TASK_ID).toBe("issue-99");
    expect(built.runtimeEnv.PAPERCLIP_WORKSPACE_BRANCH).toBe("feat/test");
    expect(built.runtimeEnv.PAPERCLIP_API_KEY).toBe("jwt-token-abc");
    expect(built.runtimeEnv.CLAUDECODE).toBeUndefined();
    expect(built.runtimeEnv.OPENAI_API_KEY).toBe("sk-live-secret");
    expect(built.runtimeEnv.PLAIN_VAR).toBe("visible");

    expect(built.redactedEnv.PAPERCLIP_API_KEY).toBe("***REDACTED***");
    expect(built.redactedEnv.OPENAI_API_KEY).toBe("***REDACTED***");
    expect(built.redactedEnv.PLAIN_VAR).toBe("visible");
    expect(redactAdapterEnv({ MY_TOKEN: "abc", NORMAL: "1" })).toEqual({
      MY_TOKEN: "***REDACTED***",
      NORMAL: "1",
    });
  });
});

describe("child-process-termination (PGID + AbortSignal)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("arms AbortSignal and signals PGID (-pid) + child with SIGKILL escalation", async () => {
    vi.useFakeTimers();
    const { child, kill } = makeFakeChild(54321);
    const killGroup = vi.fn();
    const controller = new AbortController();

    const timer = terminateChildProcessWithEscalation(child, 1, {
      signal: controller.signal,
      killProcessGroup: killGroup,
    });
    expect(timer).toBeNull();
    expect(kill).not.toHaveBeenCalled();

    controller.abort();
    expect(kill).toHaveBeenCalledWith("SIGTERM");
    if (process.platform !== "win32") {
      expect(killGroup).toHaveBeenCalledWith(-54321, "SIGTERM");
    }

    await vi.advanceTimersByTimeAsync(1_000);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    if (process.platform !== "win32") {
      expect(killGroup).toHaveBeenCalledWith(-54321, "SIGKILL");
    }
  });

  it("terminates both detached root child and grandchild on AbortSignal (P1-9)", async () => {
    if (process.platform === "win32") return;
    const script = [
      "const { spawn } = require('node:child_process');",
      "const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "console.log(String(gc.pid));",
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const child = spawn(process.execPath, ["-e", script], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const controller = new AbortController();
    terminateChildProcessWithEscalation(child, 0.2, { signal: controller.signal });

    const grandchildPid = await new Promise<number>((resolve, reject) => {
      let buf = "";
      child.stdout?.on("data", (chunk) => {
        buf += String(chunk);
        const match = /(\d+)\s*\n/.exec(buf);
        if (match) resolve(Number(match[1]));
      });
      child.once("error", reject);
    });

    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    controller.abort();
    await closed;
    await new Promise((r) => setTimeout(r, 80));

    expect(isPidAlive(child.pid!)).toBe(false);
    expect(isPidAlive(grandchildPid)).toBe(false);
  }, 5_000);
});
