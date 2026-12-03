import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function mkFixture(prefix: string, scriptBody: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  const cwd = path.join(root, "workspace");
  const command = path.join(root, "codex");
  await fs.mkdir(cwd, { recursive: true });
  await fs.writeFile(command, `#!/usr/bin/env node\n${scriptBody}`, "utf8");
  await fs.chmod(command, 0o755);
  return { root, cwd, command };
}

function baseCtx(cwd: string, command: string, extra: Record<string, unknown> = {}) {
  return {
    runId: `run-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    agent: { id: "agent-1", companyId: "company-1", name: "Codex", adapterType: "codex_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command, cwd, env: { CODEX_HOME: path.join(path.dirname(cwd), "codex-home") } },
    context: {},
    onLog: async () => {},
    ...extra,
  };
}

describe("codex-local thin adapter contract", () => {
  it("consumes preparedExecution, strips rollout noise, and emits throttled onActivity chunk liveness", async () => {
    const { root, cwd, command } = await mkFixture(
      "codex-thin-prep-",
      `const fs = require("node:fs");
fs.writeFileSync(process.env.CAPTURE, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), prompt: fs.readFileSync(0, "utf8"), custom: process.env.PREPARED_VAR }));
console.error("2026-01-01T00:00:00Z ERROR codex_core::rollout::list: state db missing rollout path for thread t-1");
console.error("real stderr diagnostic");
console.log(JSON.stringify({ type: "thread.started", thread_id: "t-new" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 2, cached_input_tokens: 1, output_tokens: 3 } }));`,
    );
    const capturePath = path.join(root, "capture.json");
    const activities: Array<string | undefined> = [];
    const logs: Array<{ stream: string; chunk: string }> = [];
    const res = await execute({
      ...baseCtx(cwd, command, {
        onActivity: (s?: string) => { activities.push(s); },
        onLog: async (stream: string, chunk: string) => { logs.push({ stream, chunk }); },
      }),
      preparedExecution: {
        cwd,
        env: { ...process.env, CAPTURE: capturePath, PREPARED_VAR: "yes" } as Record<string, string>,
        redactedEnv: { PREPARED_VAR: "yes" },
        systemPrompt: "prepared system instructions",
        prompt: "prepared prompt body",
        resumeSessionId: "t-resume",
        skillsDir: path.join(root, "prebuilt-skills"),
      },
    });
    const captured = JSON.parse(await fs.readFile(capturePath, "utf8")) as { cwd: string; argv: string[]; prompt: string; custom: string };
    expect(captured.prompt).toBe("prepared system instructions\n\nprepared prompt body");
    expect(captured.custom).toBe("yes");
    expect(captured.argv).toEqual(expect.arrayContaining(["resume", "t-resume", "-"]));
    expect(activities.some((s) => s === "stdout_chunk" || s === "stderr_chunk")).toBe(true);
    expect(logs.some((l) => l.stream === "stderr" && l.chunk.includes("state db missing rollout path"))).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.sessionId).toBe("t-new");
  });

  it("returns errorCode unknown_session on single spawn without internal retry", async () => {
    const { root, cwd, command } = await mkFixture(
      "codex-thin-unknown-",
      `const fs = require("node:fs");
fs.appendFileSync(process.env.SPAWN_LOG, "spawn\\n");
console.error("2026-01-01T00:00:00Z ERROR codex_core::rollout::list: state db missing rollout path for thread s-stale");
process.exit(1);`,
    );
    const spawnLog = path.join(root, "spawns.txt");
    const res = await execute({
      ...baseCtx(cwd, command, {
        runtime: { sessionId: "s-stale", sessionParams: { sessionId: "s-stale", cwd }, sessionDisplayId: null, taskKey: null },
        config: { command, cwd, env: { CODEX_HOME: path.join(root, "ch"), SPAWN_LOG: spawnLog } },
      }),
    });
    expect(await fs.readFile(spawnLog, "utf8")).toBe("spawn\n");
    expect(res.errorCode).toBe("unknown_session");
    expect(res.clearSession).toBe(true);
    expect(res.sessionId).toBeNull();
  });

  it("aborts the running child when ctx.signal fires", async () => {
    const { cwd, command } = await mkFixture("codex-thin-abort-", `setInterval(() => {}, 1000);`);
    const controller = new AbortController();
    const resPromise = execute({
      ...baseCtx(cwd, command, {
        onSpawn: async () => { setTimeout(() => controller.abort(), 30); },
      }),
      signal: controller.signal,
    });
    const res = await resPromise;
    expect(res.exitCode).toBeNull();
    expect(res.signal).toBe("SIGTERM");
  });
});
