import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ThinAdapterExecutionContext } from "@paperclipai/adapter-utils";
import { afterEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";

const tempDirs: string[] = [];

async function writeFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const capturePath = process.env.PI_TEST_CAPTURE_PATH;
process.stdin.setEncoding("utf8");
process.stdin.on("data", () => {
  if (capturePath) {
    fs.writeFileSync(capturePath, JSON.stringify({ argv: process.argv.slice(2) }));
  }
  process.stdout.write(JSON.stringify({ type: "turn_end", message: { role: "assistant", content: "ok" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  process.exit(0);
});
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

async function setupHarness() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperwork-pi-ephemeral-"));
  tempDirs.push(root);
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "home");
  const command = path.join(root, "pi");
  const capture = path.join(root, "capture.json");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await writeFakePi(command);
  return { root, cwd, home, command, capture };
}

function makeCtx(
  h: Awaited<ReturnType<typeof setupHarness>>,
  overrides?: {
    config?: Record<string, unknown>;
    context?: Record<string, unknown>;
    env?: Record<string, string>;
    runtime?: ThinAdapterExecutionContext["runtime"];
  },
): ThinAdapterExecutionContext {
  return {
    runId: "run-ephemeral-1",
    agent: { id: "agent-1", companyId: "c1", name: "Pi", adapterType: "pi_local", adapterConfig: {} },
    runtime: overrides?.runtime ?? { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      command: h.command,
      cwd: h.cwd,
      model: "test/model",
      env: { HOME: h.home, PI_TEST_CAPTURE_PATH: h.capture, ...overrides?.env },
      ...overrides?.config,
    },
    context: overrides?.context ?? {},
    onLog: async () => {},
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("pi_local stateless --no-session mode", () => {
  it("uses --no-session, skips creating ~/.pi/paperclips/*.jsonl, and clears session outputs for ephemeralSession", async () => {
    const h = await setupHarness();
    const res = await execute(makeCtx(h, { config: { ephemeralSession: true } }));

    const captured = JSON.parse(await fs.readFile(h.capture, "utf8")) as { argv: string[] };
    expect(captured.argv).toContain("--no-session");
    expect(captured.argv).not.toContain("--session");
    expect(res.sessionId).toBeNull();
    expect(res.sessionParams).toBeNull();
    expect(res.sessionDisplayId).toBeNull();
    await expect(fs.stat(path.join(h.home, ".pi", "paperclips"))).rejects.toThrow();
  });

  it("activates stateless mode for freshSessionOnly or PAPERWORK_PI_STATELESS_ONE_SHOT on workflow steps, while preserving multi-turn agents", async () => {
    const h1 = await setupHarness();
    const freshRes = await execute(makeCtx(h1, { context: { freshSessionOnly: true } }));
    expect(freshRes.sessionId).toBeNull();

    const h2 = await setupHarness();
    const wfRes = await execute(makeCtx(h2, {
      context: { workflowStepRunId: "step-run-1" },
      env: { PAPERWORK_PI_STATELESS_ONE_SHOT: "true" },
    }));
    expect(wfRes.sessionId).toBeNull();

    const h3 = await setupHarness();
    const multiTurnRes = await execute(makeCtx(h3, {
      context: {},
      env: { PAPERWORK_PI_STATELESS_ONE_SHOT: "true" },
    }));
    const captured = JSON.parse(await fs.readFile(h3.capture, "utf8")) as { argv: string[] };
    expect(captured.argv).toContain("--session");
    expect(captured.argv).not.toContain("--no-session");
    expect(multiTurnRes.sessionId).toMatch(/\.jsonl$/);
  });

  it("preserves explicit session resume even if ephemeralSession is set", async () => {
    const h = await setupHarness();
    const existingSession = path.join(h.home, ".pi", "paperclips", "existing.jsonl");
    await fs.mkdir(path.dirname(existingSession), { recursive: true });
    await fs.writeFile(existingSession, "", "utf8");

    const res = await execute(makeCtx(h, {
      config: { ephemeralSession: true },
      runtime: { sessionId: existingSession, sessionParams: { sessionId: existingSession, cwd: h.cwd }, sessionDisplayId: existingSession, taskKey: null },
    }));
    const captured = JSON.parse(await fs.readFile(h.capture, "utf8")) as { argv: string[] };
    expect(captured.argv).toContain("--session");
    expect(captured.argv).not.toContain("--no-session");
    expect(res.sessionId).toBe(existingSession);
  });
});
