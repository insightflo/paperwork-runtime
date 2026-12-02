import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";
import { resetPiModelsCacheForTests } from "./models.js";
import { resetPiSkillsInjectCacheForTests } from "./execute.js";

async function writeProgressFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.includes("--list-models")) {
  process.stdout.write("provider  model\\n");
  process.stdout.write("test  model\\n");
  process.exit(0);
}
let input = "";
let timer = null;
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const proceed = () => {
  emit({ type: "turn_start" });
  emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "sleep 2" } });
  emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: "done", isError: false });
  emit({ type: "turn_end", message: { role: "assistant", content: "fake pi response" } });
  emit({ type: "agent_end", willRetry: false });
  emit({ type: "agent_settled" });
  process.exit(0);
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (timer) clearTimeout(timer);
  timer = setTimeout(proceed, 10);
});
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

function buildActivityContext(input: {
  command: string;
  cwd: string;
  home: string;
  events: string[];
}): AdapterExecutionContext {
  return {
    runId: "run-activity",
    agent: {
      id: "agent-activity",
      companyId: "company-activity",
      name: "Pi activity worker",
      adapterType: "pi_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      command: input.command,
      cwd: input.cwd,
      model: "test/model",
      env: { HOME: input.home, PAPERWORK_PI_ISOLATED_SKILLS: "0" },
    },
    context: {},
    onLog: async () => {},
    onActivity: async (event) => {
      if (event) input.events.push(event);
    },
  };
}

describe("pi_local adapter activity signals", () => {
  beforeEach(() => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
  });

  afterEach(() => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
  });

  it("emits activity only for real turn and tool progress events", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-activity-"));
    const cwd = path.join(root, "workspace");
    const home = path.join(root, "home");
    const command = path.join(root, "pi");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await writeProgressFakePi(command);
    const events: string[] = [];

    try {
      const result = await execute(buildActivityContext({ command, cwd, home, events }));
      expect(result.exitCode).toBe(0);
      expect(events).toEqual([
        "turn_start",
        "tool_execution_start",
        "tool_execution_end",
        "turn_end",
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
