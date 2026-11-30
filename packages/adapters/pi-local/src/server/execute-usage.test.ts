import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";
import { resetPiModelsCacheForTests } from "./models.js";
import { resetPiSkillsInjectCacheForTests } from "./execute.js";

async function writeUsageFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.includes("--list-models")) {
  process.stdout.write("provider  model\\n");
  process.stdout.write("test  model\\n");
  process.exit(0);
}
let proceedTimer = null;
const proceed = () => {
  process.stdout.write(JSON.stringify({
    type: "turn_end",
    message: {
      role: "assistant",
      content: "usage response",
      usage: { input: 160000, output: 7, cacheRead: 150000, cost: { total: 0.01 } },
    },
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  process.exit(0);
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", () => {
  if (proceedTimer) clearTimeout(proceedTimer);
  proceedTimer = setTimeout(proceed, 25);
});
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

describe("pi_local execute usage mapping", () => {
  afterEach(() => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
  });

  it("forwards per-turn context tokens without changing cumulative billing usage", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-execute-usage-"));
    const cwd = path.join(root, "workspace");
    const home = path.join(root, "home");
    const command = path.join(root, "pi");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await writeUsageFakePi(command);

    try {
      const result = await execute({
        runId: "run-usage-1",
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "Pi usage worker",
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
          command,
          cwd,
          model: "test/model",
          env: { HOME: home },
        },
        context: {},
        onLog: async () => {},
      });

      expect(result.exitCode).toBe(0);
      expect(result.usage).toEqual({
        inputTokens: 160_000,
        outputTokens: 7,
        cachedInputTokens: 150_000,
        peakTurnContextTokens: 310_000,
        lastTurnContextTokens: 310_000,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
