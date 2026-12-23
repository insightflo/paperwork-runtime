import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ThinAdapterExecutionContext } from "@paperwork/adapter-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";
import { resetPiModelsCacheForTests } from "./models.js";
import { buildPiPerCallTimeFuseNotice } from "./per-call-time-fuse-notice.js";
import { resolvePiPerCallTimeFuseConfig } from "./per-call-time-fuse.js";

async function writeFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const capturePath = process.env.PI_TEST_CAPTURE_PATH;
const attemptPath = process.env.PI_TEST_ATTEMPT_PATH;
const holdMs = Number(process.env.PI_TEST_HOLD_MS || "20");
let input = "";
let proceedTimer = null;
const proceed = () => {
  if (capturePath) {
    fs.writeFileSync(capturePath, JSON.stringify({
      argv,
      cwd: process.cwd(),
      input,
      apiKey: process.env.PAPERCLIP_API_KEY,
      agentId: process.env.PAPERCLIP_AGENT_ID,
      runId: process.env.PAPERCLIP_RUN_ID,
      providerKey: process.env.ANTHROPIC_API_KEY,
      home: process.env.HOME,
    }, null, 2));
  }
  let attempt = 1;
  if (attemptPath) {
    try { attempt = Number(fs.readFileSync(attemptPath, "utf8")) + 1; } catch {}
    fs.writeFileSync(attemptPath, String(attempt));
  }
  if (process.env.PI_TEST_UNKNOWN_SESSION === "1") { process.stderr.write("unknown session id\\n"); process.exit(1); }
  if (process.env.PI_TEST_RATE_LIMIT === "1") {
    process.stdout.write(JSON.stringify({ type: "auto_retry_end", success: false, finalError: "429: {\\"code\\":\\"1302\\",\\"message\\":\\"Rate limit reached for requests\\"}" }) + "\\n");
    process.exit(1);
  }
  if (process.env.PI_TEST_OVERLOADED === "1") {
    process.stdout.write(JSON.stringify({ type: "error", message: "529 Overloaded" }) + "\\n");
    process.exit(1);
  }
  if (process.env.PI_TEST_STRUCTURED_ERROR === "1") {
    process.stdout.write(JSON.stringify({ type: "turn_end", message: { role: "assistant", status: "error", stopReason: "error", errorMessage: "structured provider failure" } }) + "\\n");
    process.exit(0);
  }
  if (process.env.PI_TEST_NOOP_EOF === "1") process.exit(0);
  if (process.env.PI_TEST_HANG === "1") return;
  process.stdout.write(JSON.stringify({ type: "turn_end", message: { role: "assistant", content: "fake pi response" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  process.exit(0);
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (proceedTimer) clearTimeout(proceedTimer);
  proceedTimer = setTimeout(proceed, holdMs);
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
  attemptPath?: string;
  authToken?: string;
  explicitApiKey?: string;
  providerApiKey?: string;
  envFlags?: Record<string, string>;
  runtime?: ThinAdapterExecutionContext["runtime"];
  preparedExecution?: ThinAdapterExecutionContext["preparedExecution"];
  signal?: AbortSignal;
  onStdinReady?: ThinAdapterExecutionContext["onStdinReady"];
  onLog?: ThinAdapterExecutionContext["onLog"];
}): ThinAdapterExecutionContext {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Pi worker", adapterType: "pi_local", adapterConfig: {} },
    runtime: input.runtime ?? { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      command: input.command,
      cwd: input.cwd,
      model: "test/model",
      graceSec: 0.2,
      env: {
        HOME: input.home,
        PI_TEST_CAPTURE_PATH: input.capturePath,
        ...(input.attemptPath ? { PI_TEST_ATTEMPT_PATH: input.attemptPath } : {}),
        ...(input.explicitApiKey ? { PAPERCLIP_API_KEY: input.explicitApiKey } : {}),
        ...(input.providerApiKey ? { ANTHROPIC_API_KEY: input.providerApiKey } : {}),
        ...input.envFlags,
      },
    },
    context: {},
    authToken: input.authToken,
    preparedExecution: input.preparedExecution,
    signal: input.signal,
    onStdinReady: input.onStdinReady,
    onLog: input.onLog ?? (async () => {}),
  };
}

describe("pi_local thin execute contract", () => {
  beforeEach(() => resetPiModelsCacheForTests());
  afterEach(() => resetPiModelsCacheForTests());

  it("passes authToken as PAPERCLIP_API_KEY and strips inherited Paperclip keys without auth", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-exec-"));
    const cwd = path.join(root, "workspace");
    const home = path.join(root, "home");
    const command = path.join(root, "pi");
    const capture = path.join(root, "capture.json");
    const inherited = process.env.PAPERCLIP_API_KEY;
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await writeFakePi(command);
    process.env.PAPERCLIP_API_KEY = "inherited-token";
    try {
      const authed = await execute(buildContext({
        command, cwd, home, capturePath: capture,
        authToken: "claimed-token", explicitApiKey: "configured-token", providerApiKey: "provider-token",
      }));
      expect(authed.exitCode).toBe(0);
      expect(authed.summary).toBe("fake pi response");
      const cap1 = JSON.parse(await fs.readFile(capture, "utf8")) as Record<string, unknown>;
      expect(cap1.apiKey).toBe("claimed-token");
      expect(cap1.providerKey).toBe("provider-token");
      expect((cap1.argv as string[])).toContain("--mode");
      expect((cap1.argv as string[]).some((arg) => arg.endsWith("tool-output-budget-extension.ts"))).toBe(true);

      await execute(buildContext({ command, cwd, home, capturePath: capture, explicitApiKey: "configured-token" }));
      const cap2 = JSON.parse(await fs.readFile(capture, "utf8")) as Record<string, unknown>;
      expect(cap2.apiKey).toBeUndefined();
    } finally {
      if (inherited === undefined) delete process.env.PAPERCLIP_API_KEY;
      else process.env.PAPERCLIP_API_KEY = inherited;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("consumes preparedExecution cwd, env, prompt, systemPrompt, skillsDir, and resumeSessionId", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-prepared-"));
    try {
      const preparedCwd = path.join(root, "prepared-cwd");
      const home = path.join(root, "home");
      const skillsDir = path.join(root, "prepared-skills");
      const session = path.join(home, ".pi", "paperclips", "sess-1.jsonl");
      const command = path.join(root, "pi");
      const capture = path.join(root, "capture.json");
      await fs.mkdir(preparedCwd, { recursive: true });
      await fs.mkdir(skillsDir, { recursive: true });
      await fs.mkdir(path.dirname(session), { recursive: true });
      await fs.writeFile(session, "", "utf8");
      await writeFakePi(command);

      const res = await execute(buildContext({
        command, cwd: path.join(root, "fallback-cwd"), home, capturePath: capture,
        preparedExecution: {
          cwd: preparedCwd,
          env: { ...process.env, HOME: home, PI_TEST_CAPTURE_PATH: capture, PAPERCLIP_API_KEY: "prep-key" } as Record<string, string>,
          redactedEnv: { PAPERCLIP_API_KEY: "***REDACTED***" },
          prompt: "prepared prompt body",
          systemPrompt: "prepared system instructions",
          skillsDir,
          resumeSessionId: session,
        },
      }));
      expect(res.exitCode).toBe(0);
      expect(res.sessionId).toBe(session);
      const captured = JSON.parse(await fs.readFile(capture, "utf8")) as { argv: string[]; cwd: string; input: string; apiKey: string };
      expect(await fs.realpath(captured.cwd)).toBe(await fs.realpath(preparedCwd));
      expect(captured.apiKey).toBe("prep-key");
      expect(captured.argv[captured.argv.indexOf("--append-system-prompt") + 1]).toBe("prepared system instructions");
      expect(captured.argv[captured.argv.indexOf("--skill") + 1]).toBe(skillsDir);
      expect(captured.argv[captured.argv.indexOf("--session") + 1]).toBe(session);
      const promptLine = JSON.parse(captured.input) as { type: string; message: string };
      expect(promptLine).toMatchObject({ type: "prompt", message: `prepared prompt body\n\n${buildPiPerCallTimeFuseNotice(resolvePiPerCallTimeFuseConfig({}))}` });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed on structured errors and zero-output exits, and emits pi-local-timing", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-errors-"));
    try {
      const cwd = path.join(root, "workspace");
      const home = path.join(root, "home");
      const command = path.join(root, "pi");
      const capture = path.join(root, "capture.json");
      await fs.mkdir(cwd, { recursive: true });
      await fs.mkdir(home, { recursive: true });
      await writeFakePi(command);

      const errRes = await execute(buildContext({ command, cwd, home, capturePath: capture, envFlags: { PI_TEST_STRUCTURED_ERROR: "1" } }));
      expect(errRes.exitCode).toBe(1);
      expect(errRes.errorMessage).toBe("structured provider failure");

      const noopRes = await execute(buildContext({ command, cwd, home, capturePath: capture, envFlags: { PI_TEST_NOOP_EOF: "1" } }));
      expect(noopRes.exitCode).toBe(1);
      expect(noopRes.errorCode).toBe("pi_noop_stdin_eof");

      const stderrChunks: string[] = [];
      await execute(buildContext({
        command, cwd, home, capturePath: capture,
        onLog: async (stream, chunk) => { if (stream === "stderr") stderrChunks.push(chunk); },
      }));
      const timingLines = stderrChunks.join("").split("\n").filter((line) => line.includes("pi-local-timing"));
      expect(timingLines).toHaveLength(1);
      expect(JSON.parse(timingLines[0]!)).toMatchObject({ type: "pi-local-timing", spawnMs: expect.any(Number), totalMs: expect.any(Number) });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("exposes live child stdin via onStdinReady and aborts cleanly via signal", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-stdin-signal-"));
    try {
      const cwd = path.join(root, "workspace");
      const home = path.join(root, "home");
      const command = path.join(root, "pi");
      const capture = path.join(root, "capture.json");
      await fs.mkdir(cwd, { recursive: true });
      await fs.mkdir(home, { recursive: true });
      await writeFakePi(command);

      const okRes = await execute(buildContext({
        command, cwd, home, capturePath: capture,
        envFlags: { PI_TEST_HOLD_MS: "120" },
        onStdinReady: (write) => { write(`${JSON.stringify({ type: "prompt", message: "interrupt now" })}\n`); },
      }));
      expect(okRes.exitCode).toBe(0);
      const lines = (JSON.parse(await fs.readFile(capture, "utf8")) as { input: string }).input.trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[1]!)).toEqual({ type: "prompt", message: "interrupt now" });

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      const aborted = await execute(buildContext({
        command, cwd, home, capturePath: capture,
        envFlags: { PI_TEST_HANG: "1" }, signal: ac.signal,
      }));
      expect(aborted.signal).toBe("SIGTERM");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns typed unknown_session, provider_rate_limited, and provider_overloaded with zero internal retries", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-typed-"));
    try {
      const cwd = path.join(root, "workspace");
      const home = path.join(root, "home");
      const command = path.join(root, "pi");
      const capture = path.join(root, "capture.json");
      const previousSession = path.join(home, ".pi", "paperclips", "old.jsonl");
      await fs.mkdir(cwd, { recursive: true });
      await fs.mkdir(path.dirname(previousSession), { recursive: true });
      await fs.writeFile(previousSession, "", "utf8");
      await writeFakePi(command);

      const unknownAttempts = path.join(root, "attempts-unknown");
      const unknownRes = await execute(buildContext({
        command, cwd, home, capturePath: capture, attemptPath: unknownAttempts,
        envFlags: { PI_TEST_UNKNOWN_SESSION: "1" },
        runtime: { sessionId: previousSession, sessionParams: { sessionId: previousSession, cwd }, sessionDisplayId: previousSession, taskKey: null },
      }));
      expect(unknownRes.errorCode).toBe("unknown_session");
      expect(unknownRes.clearSession).toBe(true);
      expect(await fs.readFile(unknownAttempts, "utf8")).toBe("1");

      const rateAttempts = path.join(root, "attempts-rate");
      const rateRes = await execute(buildContext({
        command, cwd, home, capturePath: capture, attemptPath: rateAttempts,
        envFlags: { PI_TEST_RATE_LIMIT: "1" },
      }));
      expect(rateRes.errorCode).toBe("provider_rate_limited");
      expect(await fs.readFile(rateAttempts, "utf8")).toBe("1");

      const overloadAttempts = path.join(root, "attempts-overload");
      const overloadRes = await execute(buildContext({
        command, cwd, home, capturePath: capture, attemptPath: overloadAttempts,
        envFlags: { PI_TEST_OVERLOADED: "1" },
      }));
      expect(overloadRes.errorCode).toBe("provider_overloaded");
      expect(await fs.readFile(overloadAttempts, "utf8")).toBe("1");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
