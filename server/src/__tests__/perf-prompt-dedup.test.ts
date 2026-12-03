import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDefaultSessionCodec,
  type AcpFlavor,
  type AcpFlavorBuildArgsInput,
  type AdapterExecutionContext,
} from "@paperclipai/adapter-utils";
import { createManagedProviderDriver } from "@paperclipai/adapter-utils/server-utils";
import { executeHeartbeatAdapter } from "../services/heartbeat-execute-adapter.js";
import {
  execute as executeCommandCode,
  sessionCodec as commandcodeSessionCodec,
  testEnvironment as testCommandCodeEnvironment,
} from "../../../packages/adapters/commandcode-local/src/server/index.js";

const BOOTSTRAP = "BOOTSTRAP_ONCE_MARKER_0123456789ABCDEF";
const BOOTSTRAP_SECTION_BYTES = Buffer.byteLength(`${BOOTSTRAP}\n\n`, "utf8");
const MANAGED_SESSION_FRAME = JSON.stringify({ protocolVersion: 1, kind: "session", sessionId: "sess-new" });

function managedContext(runtime: Partial<AdapterExecutionContext["runtime"]>): AdapterExecutionContext {
  return {
    runId: "prompt-dedup-run",
    agent: { id: "agent-1", companyId: "company-1", name: "Managed Agent", adapterType: "test_acp", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null, ...runtime },
    config: {
      command: process.execPath,
      cwd: process.cwd(),
      promptTemplate: "do the heartbeat work",
      bootstrapPromptTemplate: BOOTSTRAP,
    },
    context: {},
    onLog: async () => {},
  };
}

describe("prompt assembly bootstrap deduplication", () => {
  it("omits the bootstrap section from managed-driver prompts when a session is resumed", async () => {
    const calls: AcpFlavorBuildArgsInput[] = [];
    const flavor: AcpFlavor = {
      key: "test_acp",
      protocolTransport: "stdout_protocol",
      sessionCodec: createDefaultSessionCodec(),
      buildArgs: (input) => {
        calls.push(input);
        return ["-e", `console.log(${JSON.stringify(MANAGED_SESSION_FRAME)});`];
      },
    };
    const driver = createManagedProviderDriver({ flavor });

    await driver.execute(managedContext({}));
    await driver.execute(managedContext({
      sessionId: "sess-old",
      sessionParams: { sessionId: "sess-old", cwd: process.cwd() },
    }));

    expect(calls).toHaveLength(2);
    const [freshPrompt, resumedPrompt] = calls.map((call) => call.prompt);
    expect(freshPrompt).toContain(BOOTSTRAP);
    expect(resumedPrompt).not.toContain(BOOTSTRAP);
    expect(resumedPrompt).toContain("do the heartbeat work");
    expect(Buffer.byteLength(freshPrompt, "utf8") - Buffer.byteLength(resumedPrompt, "utf8"))
      .toBe(BOOTSTRAP_SECTION_BYTES);
  });

  it("restores the bootstrap section when a managed-driver stale session retries fresh", async () => {
    const calls: AcpFlavorBuildArgsInput[] = [];
    const errorFrame = JSON.stringify({ protocolVersion: 1, kind: "error", code: "unknown_session", message: "gone" });
    const script = [
      'const r = process.argv.find((a) => a.startsWith("RESUME="));',
      'const resuming = r !== undefined && r !== "RESUME=";',
      `if (resuming) { console.log(${JSON.stringify(errorFrame)}); process.exit(1); }`,
      `console.log(${JSON.stringify(MANAGED_SESSION_FRAME)});`,
    ].join("\n");
    const flavor: AcpFlavor = {
      key: "test_acp",
      protocolTransport: "stdout_protocol",
      sessionCodec: createDefaultSessionCodec(),
      buildArgs: (input) => {
        calls.push(input);
        return ["-e", script, `RESUME=${input.resumeSessionId ?? ""}`];
      },
    };
    const driver = createManagedProviderDriver({ flavor });

    await driver.execute(managedContext({
      sessionId: "sess-old",
      sessionParams: { sessionId: "sess-old", cwd: process.cwd() },
    }));

    expect(calls).toHaveLength(2);
    expect(calls[0]!.resumeSessionId).toBe("sess-old");
    expect(calls[0]!.prompt).not.toContain(BOOTSTRAP);
    expect(calls[1]!.resumeSessionId).toBeNull();
    expect(calls[1]!.prompt).toContain(BOOTSTRAP);
  });

  it("omits the bootstrap section from commandcode prompts when a session is resumed", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "perf-prompt-dedup-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "cmd");
    const capturePath = path.join(root, "capture.json");
    await fs.mkdir(workspace, { recursive: true });
    const resultFrame = JSON.stringify({
      type: "result",
      subtype: "success",
      sessionId: "sess-new",
      usage: { inputTokens: 1, outputTokens: 1 },
      durationMs: 1,
      finalText: "done",
    });
    await fs.writeFile(commandPath, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.ADAPTER_TEST_CAPTURE_PATH, JSON.stringify({ argv: process.argv.slice(2) }), 'utf8');
console.log(${JSON.stringify(resultFrame)});
`, "utf8");
    await fs.chmod(commandPath, 0o755);

    const base: Omit<AdapterExecutionContext, "runtime"> = {
      runId: "prompt-dedup-run",
      agent: { id: "agent-1", companyId: "company-1", name: "Command Code", adapterType: "commandcode_local", adapterConfig: {} },
      config: {
        command: commandPath,
        cwd: workspace,
        env: { ADAPTER_TEST_CAPTURE_PATH: capturePath },
        promptTemplate: "do the heartbeat work",
        bootstrapPromptTemplate: BOOTSTRAP,
      },
      context: {},
      onLog: async () => {},
    };
    const readPrompt = async () => {
      const captured = JSON.parse(await fs.readFile(capturePath, "utf8")) as { argv: string[] };
      return captured.argv[captured.argv.indexOf("-p") + 1] ?? "";
    };

    try {
      await executeCommandCode({
        ...base,
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      });
      const freshPrompt = await readPrompt();
      await executeCommandCode({
        ...base,
        runtime: {
          sessionId: "sess-old",
          sessionParams: { sessionId: "sess-old", cwd: workspace },
          sessionDisplayId: "sess-old",
          taskKey: null,
        },
      });
      const resumedPrompt = await readPrompt();

      expect(freshPrompt).toContain(BOOTSTRAP);
      expect(resumedPrompt).not.toContain(BOOTSTRAP);
      expect(resumedPrompt).toContain("do the heartbeat work");
      expect(Buffer.byteLength(freshPrompt, "utf8") - Buffer.byteLength(resumedPrompt, "utf8"))
        .toBe(BOOTSTRAP_SECTION_BYTES);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("restores the bootstrap section when a commandcode stale session retries fresh", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "perf-prompt-dedup-retry-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "cmd");
    await fs.mkdir(workspace, { recursive: true });
    const resultFrame = JSON.stringify({
      type: "result",
      subtype: "success",
      sessionId: "sess-new",
      usage: { inputTokens: 1, outputTokens: 1 },
      durationMs: 1,
      finalText: "done",
    });
    await fs.writeFile(commandPath, `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.includes("--resume")) {
  console.error("Error: unknown session id sess-old");
  process.exit(1);
}
console.log(${JSON.stringify(resultFrame)});
`, "utf8");
    await fs.chmod(commandPath, 0o755);
    const prompts: string[] = [];

    try {
      const result = await executeHeartbeatAdapter({
        adapter: {
          type: "commandcode_local",
          execute: executeCommandCode,
          testEnvironment: testCommandCodeEnvironment,
          sessionCodec: commandcodeSessionCodec,
        },
        adapterType: "commandcode_local",
        runId: "prompt-dedup-run",
        agent: { id: "agent-1", companyId: "company-1", name: "Command Code", adapterType: "commandcode_local", adapterConfig: {} },
        runtime: {
          sessionId: "sess-old",
          sessionParams: { sessionId: "sess-old", cwd: workspace },
          sessionDisplayId: "sess-old",
          taskKey: null,
        },
        config: {
          command: commandPath,
          cwd: workspace,
          promptTemplate: "do the heartbeat work",
          bootstrapPromptTemplate: BOOTSTRAP,
        },
        context: {},
        onLog: async () => {},
        onMeta: async (meta) => {
          if (meta.prompt) prompts.push(meta.prompt);
        },
      });

      expect(result.errorMessage).toBeNull();
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).not.toContain(BOOTSTRAP);
      expect(prompts[1]).toContain(BOOTSTRAP);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
