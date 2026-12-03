import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ThinAdapterExecutionContext } from "@paperclipai/adapter-utils";
import { describe, expect, it } from "vitest";
import { execute } from "./execute.js";

async function writeFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  input += chunk;
  clearTimeout(globalThis.timer);
  globalThis.timer = setTimeout(() => {
    if (process.env.PI_TEST_CAPTURE_PATH) fs.writeFileSync(process.env.PI_TEST_CAPTURE_PATH, JSON.stringify({ argv, input }));
    let attempt = 1;
    if (process.env.PI_TEST_ATTEMPT_PATH) {
      try { attempt = Number(fs.readFileSync(process.env.PI_TEST_ATTEMPT_PATH, "utf8")) + 1; } catch {}
      fs.writeFileSync(process.env.PI_TEST_ATTEMPT_PATH, String(attempt));
    }
    if (process.env.PI_TEST_UNKNOWN_SESSION === "1") {
      process.stderr.write("unknown session id\\n");
      process.exit(1);
    }
    if (process.env.PI_TEST_TURN_BUDGET === "1") {
      process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({ type: "turn_end", message: { role: "assistant", content: "ok" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    process.exit(0);
  }, 15);
});
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

describe("pi_local thin-adapter session and P0-31 turn_budget_exceeded contract", () => {
  it("returns typed unknown_session on a single attempt without retrying internally", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-thin-unknown-sess-"));
    try {
      const cwd = path.join(root, "workspace");
      const home = path.join(root, "home");
      const command = path.join(root, "pi");
      const attempts = path.join(root, "attempts");
      const session = path.join(home, ".pi", "paperclips", "unknown.jsonl");
      await fs.mkdir(cwd, { recursive: true });
      await fs.mkdir(path.dirname(session), { recursive: true });
      await fs.writeFile(session, "", "utf8");
      await writeFakePi(command);

      const ctx: ThinAdapterExecutionContext = {
        runId: "run-unknown-sess",
        agent: { id: "agent-1", companyId: "company-1", name: "Pi", adapterType: "pi_local", adapterConfig: {} },
        runtime: { sessionId: session, sessionParams: { sessionId: session, cwd }, sessionDisplayId: session, taskKey: null },
        config: { command, cwd, model: "test/model", env: { HOME: home, PI_TEST_ATTEMPT_PATH: attempts, PI_TEST_UNKNOWN_SESSION: "1" } },
        context: {},
        onLog: async () => {},
      };
      const result = await execute(ctx);
      expect(result.errorCode).toBe("unknown_session");
      expect(result.clearSession).toBe(true);
      expect(result.sessionId).toBeNull();
      expect(await fs.readFile(attempts, "utf8")).toBe("1");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("preserves sessionId and emits turn_budget_exceeded when guardPolicy.maxTurns is exceeded (P0-31)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-thin-turn-budget-"));
    try {
      const cwd = path.join(root, "workspace");
      const home = path.join(root, "home");
      const command = path.join(root, "pi");
      const session = path.join(home, ".pi", "paperclips", "resume.jsonl");
      await fs.mkdir(cwd, { recursive: true });
      await fs.mkdir(path.dirname(session), { recursive: true });
      await fs.writeFile(session, "", "utf8");
      await writeFakePi(command);

      const ctx: ThinAdapterExecutionContext = {
        runId: "run-turn-budget",
        agent: { id: "agent-1", companyId: "company-1", name: "Pi", adapterType: "pi_local", adapterConfig: {} },
        runtime: { sessionId: session, sessionParams: { sessionId: session, cwd }, sessionDisplayId: session, taskKey: null },
        config: { command, cwd, model: "test/model", env: { HOME: home, PI_TEST_TURN_BUDGET: "1" } },
        context: {},
        preparedExecution: {
          cwd,
          env: { ...process.env, HOME: home, PI_TEST_TURN_BUDGET: "1" } as Record<string, string>,
          redactedEnv: {},
          prompt: "continue",
          resumeSessionId: session,
          guardPolicy: { maxTurns: 2, wrapUpTurn: 2, repeatLimit: 4 },
        },
        onLog: async () => {},
      };
      const result = await execute(ctx);
      expect(result.errorCode).toBe("turn_budget_exceeded");
      expect(result.clearSession).toBe(false);
      expect(result.sessionId).toBe(session);
      expect(result.sessionParams).toEqual({ sessionId: session, cwd });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
