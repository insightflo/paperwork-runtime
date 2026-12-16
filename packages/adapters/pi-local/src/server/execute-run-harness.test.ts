import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ThinAdapterExecutionContext } from "@paperwork/adapter-utils";
import { afterEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";
import { buildPiArgs, DEFAULT_PI_BASE_TOOLS, type PiFlavorBuildArgsInput } from "./pi-flavor.js";

const ORIGINAL_HARNESS_ENABLED = process.env.PAPERWORK_RUN_HARNESS_ENABLED;
const ORIGINAL_TOOL_SPILL = process.env.PAPERWORK_PI_TOOL_SPILL;

afterEach(() => {
  if (ORIGINAL_HARNESS_ENABLED === undefined) delete process.env.PAPERWORK_RUN_HARNESS_ENABLED;
  else process.env.PAPERWORK_RUN_HARNESS_ENABLED = ORIGINAL_HARNESS_ENABLED;
  if (ORIGINAL_TOOL_SPILL === undefined) delete process.env.PAPERWORK_PI_TOOL_SPILL;
  else process.env.PAPERWORK_PI_TOOL_SPILL = ORIGINAL_TOOL_SPILL;
});

async function writeFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const capturePath = process.env.PI_TEST_CAPTURE_PATH;
if (capturePath) {
  fs.writeFileSync(capturePath, JSON.stringify({
    argv: process.argv.slice(2),
    harnessEnabled: process.env.PAPERWORK_RUN_HARNESS_ENABLED,
    harnessDepth: process.env.PAPERWORK_RUN_HARNESS_DEPTH,
    apiKey: process.env.PAPERCLIP_API_KEY,
    spillDir: process.env.PAPERWORK_PI_SPILL_DIR,
  }, null, 2));
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", () => {
  process.stdout.write(JSON.stringify({ type: "turn_end", message: { role: "assistant", content: "ok" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  process.exit(0);
});
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

function flavorInput(overrides: Partial<PiFlavorBuildArgsInput> = {}): PiFlavorBuildArgsInput {
  return {
    command: "pi",
    prompt: "p",
    resumeSessionId: null,
    model: "test/model",
    effort: "",
    maxTurns: 0,
    extraArgs: [],
    config: {},
    provider: "test",
    modelId: "model",
    thinking: "",
    systemPromptExtension: "SYS",
    skillsDir: "/skills",
    sessionFile: null,
    ...overrides,
  };
}

function toolsFlagValue(argv: string[]): string | undefined {
  const idx = argv.indexOf("--tools");
  return idx >= 0 ? argv[idx + 1] : undefined;
}

describe("pi_local run-harness --tools and --extension wiring", () => {
  it("defaults buildPiArgs --tools to the 7 base tools and supports explicit tools override", () => {
    expect(toolsFlagValue(buildPiArgs(flavorInput()))).toBe(DEFAULT_PI_BASE_TOOLS.join(","));
    expect(
      toolsFlagValue(
        buildPiArgs(flavorInput({ tools: [...DEFAULT_PI_BASE_TOOLS, "read_spill", "harness_route", "harness_fanout"] })),
      ),
    ).toBe("read,bash,edit,write,grep,find,ls,read_spill,harness_route,harness_fanout");
  });

  it("includes run-harness-extension and harness tools in --tools at depth 0, and omits both at depth 1 or disabled", async () => {
    delete process.env.PAPERWORK_RUN_HARNESS_ENABLED;
    delete process.env.PAPERWORK_PI_TOOL_SPILL;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperwork-pi-harness-"));
    const cwd = path.join(root, "ws");
    const home = path.join(root, "home");
    const command = path.join(root, "pi");
    const capture = path.join(root, "capture.json");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await writeFakePi(command);

    const makeCtx = (
      context: Record<string, unknown>,
      overrides: Partial<ThinAdapterExecutionContext> = {},
    ): ThinAdapterExecutionContext => ({
      runId: "run-depth-test",
      agent: { id: "agent-1", companyId: "company-1", name: "Pi", adapterType: "pi_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command,
        cwd,
        model: "test/model",
        ephemeralSession: true,
        env: { HOME: home, PI_TEST_CAPTURE_PATH: capture, PAPERWORK_RUN_HARNESS_DEPTH: "0" },
      },
      context,
      authToken: "jwt-token",
      onLog: async () => {},
      ...overrides,
    });

    try {
      await execute(makeCtx({ paperworkRunHarnessDepth: 0, paperworkRunHarnessEnabled: true }));
      const capDepth0 = JSON.parse(await fs.readFile(capture, "utf8")) as {
        argv: string[];
        harnessEnabled: string;
        harnessDepth: string;
        spillDir?: string;
      };
      expect(capDepth0.harnessEnabled).toBe("1");
      expect(capDepth0.harnessDepth).toBe("0");
      expect(toolsFlagValue(capDepth0.argv)).toBe("read,bash,edit,write,grep,find,ls,read_spill,harness_route,harness_fanout");
      expect(path.basename(capDepth0.spillDir ?? "")).toMatch(/^paperwork-spill-/);
      expect(capDepth0.argv.filter((arg) => arg === "--extension")).toHaveLength(2);
      expect(capDepth0.argv.some((arg) => /run-harness-extension\.(ts|js)$/.test(arg))).toBe(true);

      await execute(makeCtx({ paperworkRunHarnessDepth: 1, paperworkRunHarnessEnabled: true }, { authToken: undefined }));
      const capDepth1 = JSON.parse(await fs.readFile(capture, "utf8")) as {
        argv: string[];
        harnessEnabled: string;
        harnessDepth: string;
        spillDir?: string;
      };
      expect(capDepth1.harnessEnabled).toBe("0");
      expect(capDepth1.harnessDepth).toBe("1");
      expect(toolsFlagValue(capDepth1.argv)).toBe("read,bash,edit,write,grep,find,ls,read_spill");
      expect(path.basename(capDepth1.spillDir ?? "")).toMatch(/^paperwork-spill-/);
      expect(capDepth1.argv.filter((arg) => arg === "--extension")).toHaveLength(1);
      expect(capDepth1.argv.some((arg) => /run-harness-extension\.(ts|js)$/.test(arg))).toBe(false);

      process.env.PAPERWORK_RUN_HARNESS_ENABLED = "0";
      await execute(makeCtx({ paperworkRunHarnessDepth: 0 }));
      const capDisabled = JSON.parse(await fs.readFile(capture, "utf8")) as { argv: string[]; harnessEnabled: string };
      expect(capDisabled.harnessEnabled).toBe("0");
      expect(toolsFlagValue(capDisabled.argv)).toBe("read,bash,edit,write,grep,find,ls,read_spill");
      expect(capDisabled.argv.some((arg) => /run-harness-extension\.(ts|js)$/.test(arg))).toBe(false);

      process.env.PAPERWORK_PI_TOOL_SPILL = "0";
      await execute(makeCtx({ paperworkRunHarnessDepth: 0 }));
      const capSpillOff = JSON.parse(await fs.readFile(capture, "utf8")) as { argv: string[]; spillDir?: string };
      expect(toolsFlagValue(capSpillOff.argv)).toBe("read,bash,edit,write,grep,find,ls");
      expect(capSpillOff.spillDir).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
