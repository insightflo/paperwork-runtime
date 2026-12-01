import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY } from "@paperclipai/adapter-utils";
import { execute } from "./execute.js";
import { resetPiModelsCacheForTests } from "./models.js";
import { resetPiSkillsInjectCacheForTests } from "./execute.js";

async function writeFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs=require("node:fs");
const argv=process.argv.slice(2);
if(argv.includes("--list-models")){process.stdout.write("provider  model\\ntest  model\\n");process.exit(0)}
let input="";
process.stdin.setEncoding("utf8");
process.stdin.on("data",chunk=>{
 input+=chunk;
 clearTimeout(globalThis.timer);
 globalThis.timer=setTimeout(()=>{
  if(process.env.PI_TEST_CAPTURE_PATH)fs.writeFileSync(process.env.PI_TEST_CAPTURE_PATH,JSON.stringify({argv,input}));
  let attempt=1;
  if(process.env.PI_TEST_ATTEMPT_PATH){try{attempt=Number(fs.readFileSync(process.env.PI_TEST_ATTEMPT_PATH,"utf8"))+1}catch{};fs.writeFileSync(process.env.PI_TEST_ATTEMPT_PATH,String(attempt))}
  if(process.env.PI_TEST_UNKNOWN_SESSION==="1"&&attempt===1){process.stderr.write("unknown session id\\n");process.exit(1)}
  process.stdout.write(JSON.stringify({type:"turn_end",message:{role:"assistant",content:"ok"}})+"\\n");
  process.stdout.write(JSON.stringify({type:"agent_end",willRetry:false})+"\\n");
  process.stdout.write(JSON.stringify({type:"agent_settled"})+"\\n");
  process.exit(0);
 },20);
});
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-turn-continuation-"));
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "home");
  const command = path.join(root, "pi");
  const capture = path.join(root, "capture.json");
  const attempts = path.join(root, "attempts");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await writeFakePi(command);
  return {
    root, cwd, home, command, capture, attempts,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

function continuationCheckpoint(sessionId: string, cwd: string) {
  return {
    version: 1,
    adapterType: "pi_local",
    sessionId,
    sessionParams: { sessionId, cwd },
    displayId: sessionId,
    cwd,
  };
}

function inputFor(fx: Awaited<ReturnType<typeof fixture>>, input: {
  sessionId: string; sessionCwd?: string; executeCwd?: string; unknownSession?: boolean;
}) {
  const executeCwd = input.executeCwd ?? fx.cwd;
  const sessionCwd = input.sessionCwd ?? executeCwd;
  return {
    runId: "continuation-run",
    agent: { id: "agent-1", companyId: "company-1", name: "Pi", adapterType: "pi_local", adapterConfig: {} },
    runtime: {
      sessionId: input.sessionId,
      sessionParams: { sessionId: input.sessionId, cwd: sessionCwd },
      sessionDisplayId: input.sessionId,
      taskKey: null,
    },
    config: {
      command: fx.command,
      cwd: executeCwd,
      model: "test/model",
      env: {
        HOME: fx.home,
        PI_TEST_CAPTURE_PATH: fx.capture,
        PI_TEST_ATTEMPT_PATH: fx.attempts,
        ...(input.unknownSession ? { PI_TEST_UNKNOWN_SESSION: "1" } : {}),
      },
    },
    context: {
      paperclipWorkspace: { cwd: executeCwd, source: "agent_home" },
      [TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]: continuationCheckpoint(input.sessionId, sessionCwd),
    },
    onLog: async () => {},
  } as const;
}

describe("pi turn-budget continuation resume-only enforcement", () => {
  it("fails before any prompt send when the admitted checkpoint cwd does not match", async () => {
    const fx = await fixture();
    try {
      const otherCwd = path.join(fx.root, "other-workspace");
      await fs.mkdir(otherCwd, { recursive: true });
      const session = path.join(fx.home, ".pi", "paperclips", "resume.jsonl");
      await fs.mkdir(path.dirname(session), { recursive: true });
      await fs.writeFile(session, "", "utf8");
      const result = await execute(inputFor(fx, { sessionId: session, sessionCwd: otherCwd }));
      expect(result.errorCode).toBe("turn_budget_continuation_checkpoint_invalid");
      await expect(fs.access(fx.capture)).rejects.toThrow();
      await expect(fs.access(fx.attempts)).rejects.toThrow();
    } finally {
      resetPiModelsCacheForTests(); resetPiSkillsInjectCacheForTests(); await fx.cleanup();
    }
  });

  it("fails before any prompt send when the admitted checkpoint file is missing", async () => {
    const fx = await fixture();
    try {
      const session = path.join(fx.home, ".pi", "paperclips", "missing.jsonl");
      const result = await execute(inputFor(fx, { sessionId: session }));
      expect(result.errorCode).toBe("turn_budget_continuation_checkpoint_invalid");
      await expect(fs.access(fx.capture)).rejects.toThrow();
      await expect(fs.access(fx.attempts)).rejects.toThrow();
    } finally {
      resetPiModelsCacheForTests(); resetPiSkillsInjectCacheForTests(); await fx.cleanup();
    }
  });

  it("does not retry unknown admitted sessions on a fresh path", async () => {
    const fx = await fixture();
    try {
      const session = path.join(fx.home, ".pi", "paperclips", "unknown.jsonl");
      await fs.mkdir(path.dirname(session), { recursive: true });
      await fs.writeFile(session, "", "utf8");
      const result = await execute(inputFor(fx, { sessionId: session, unknownSession: true }));
      expect(result.errorCode).toBe("turn_budget_continuation_checkpoint_invalid");
      expect(result.sessionId).toBe(session);
      expect(result.clearSession).toBe(false);
      expect(await fs.readFile(fx.attempts, "utf8")).toBe("1");
    } finally {
      resetPiModelsCacheForTests(); resetPiSkillsInjectCacheForTests(); await fx.cleanup();
    }
  });
});
