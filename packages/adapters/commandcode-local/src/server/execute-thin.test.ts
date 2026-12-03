import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execute } from "./execute.js";
import { buildCtx, resultFrame } from "./execute-fixtures.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("commandcode-local thin adapter contract", () => {
  it("consumes preparedExecution and emits throttled onActivity stdout_chunk liveness", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cmd-thin-prep-"));
    tempDirs.push(root);
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "cmd");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    const script = `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(process.env.CAPTURE, JSON.stringify({ argv: process.argv.slice(2), prepared: process.env.PREPARED_VAR }), "utf8");
console.log(${JSON.stringify(resultFrame({ subtype: "success", sessionId: "s-new", finalText: "done", usage: { inputTokens: 3, outputTokens: 2 }, durationMs: 1 }))});
`;
    await fs.writeFile(commandPath, script, "utf8");
    await fs.chmod(commandPath, 0o755);

    const activities: Array<string | undefined> = [];
    const res = await execute({
      ...buildCtx({}, { command: commandPath, cwd: workspace, capture: capturePath }),
      onActivity: (signal) => { activities.push(signal); },
      preparedExecution: {
        cwd: workspace,
        env: { ...process.env, CAPTURE: capturePath, PREPARED_VAR: "ok" } as Record<string, string>,
        redactedEnv: { PREPARED_VAR: "ok" },
        prompt: "prepared-user-prompt",
        systemPrompt: "prepared-system-prompt",
        resumeSessionId: "s-resume",
      },
    });
    const captured = JSON.parse(await fs.readFile(capturePath, "utf8")) as { argv: string[]; prepared: string };
    expect(captured.prepared).toBe("ok");
    expect(captured.argv).toEqual(expect.arrayContaining(["--resume", "s-resume", "-p"]));
    expect(captured.argv[captured.argv.length - 1]).toContain("prepared-system-prompt");
    expect(captured.argv[captured.argv.length - 1]).toContain("prepared-user-prompt");
    expect(activities).toContain("stdout_chunk");
    expect(res.exitCode).toBe(0);
    expect(res.sessionId).toBe("s-new");
  });

  it("aborts the running child when ctx.signal fires", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cmd-thin-abort-"));
    tempDirs.push(root);
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "cmd");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(commandPath, `#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n`, "utf8");
    await fs.chmod(commandPath, 0o755);

    const controller = new AbortController();
    const res = await execute({
      ...buildCtx({}, { command: commandPath, cwd: workspace, capture: capturePath }),
      onSpawn: async () => { setTimeout(() => controller.abort(), 30); },
      signal: controller.signal,
    });
    expect(res.exitCode).toBeNull();
    expect(res.signal).toBe("SIGTERM");
  });
});
