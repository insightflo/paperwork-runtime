import { afterEach, describe, expect, it } from "vitest";
import * as env from "./paperclip-env.js";
import * as compatibility from "./server-utils.js";

const originalApiKey = process.env.PAPERCLIP_API_KEY;
const originalRunId = process.env.PAPERCLIP_RUN_ID;
const originalHarnessEnabled = process.env.PAPERWORK_RUN_HARNESS_ENABLED;
const originalHarnessDepth = process.env.PAPERWORK_RUN_HARNESS_DEPTH;

afterEach(() => {
  if (originalApiKey === undefined) delete process.env.PAPERCLIP_API_KEY;
  else process.env.PAPERCLIP_API_KEY = originalApiKey;
  if (originalRunId === undefined) delete process.env.PAPERCLIP_RUN_ID;
  else process.env.PAPERCLIP_RUN_ID = originalRunId;
  if (originalHarnessEnabled === undefined) delete process.env.PAPERWORK_RUN_HARNESS_ENABLED;
  else process.env.PAPERWORK_RUN_HARNESS_ENABLED = originalHarnessEnabled;
  if (originalHarnessDepth === undefined) delete process.env.PAPERWORK_RUN_HARNESS_DEPTH;
  else process.env.PAPERWORK_RUN_HARNESS_DEPTH = originalHarnessDepth;
});

describe("Paperclip child environment boundaries", () => {
  it("preserves direct-module and server-utils compatibility exports", () => {
    expect(compatibility.buildPaperclipEnv).toBe(env.buildPaperclipEnv);
    expect(compatibility.buildPaperclipExecutionEnv).toBe(
      env.buildPaperclipExecutionEnv,
    );
    expect(compatibility.sanitizeInheritedPaperclipEnv).toBe(
      env.sanitizeInheritedPaperclipEnv,
    );
  });

  it("builds runtime values over config values and never accepts a configured API key", () => {
    const executionEnv = compatibility.buildPaperclipExecutionEnv(
      {
        PAPERCLIP_AGENT_ID: "agent-1",
        PAPERCLIP_API_URL: "http://paperclip/api",
        PAPERCLIP_API_KEY: "runtime-token",
      },
      {
        PAPERCLIP_AGENT_ID: "spoofed-agent",
        PAPERCLIP_API_KEY: "configured-token",
        ANTHROPIC_API_KEY: "provider-token",
      },
      "auth-token",
    );

    expect(executionEnv).toEqual({
      PAPERCLIP_AGENT_ID: "agent-1",
      PAPERCLIP_API_URL: "http://paperclip/api",
      PAPERCLIP_API_KEY: "auth-token",
      ANTHROPIC_API_KEY: "provider-token",
    });
  });

  it("removes inherited Paperclip runtime variables while preserving provider credentials", () => {
    process.env.PAPERCLIP_API_KEY = "inherited-token";
    process.env.PAPERCLIP_RUN_ID = "inherited-run";
    process.env.ANTHROPIC_API_KEY = "provider-token";

    const sanitized = compatibility.sanitizeInheritedPaperclipEnv(process.env);

    expect(sanitized.PAPERCLIP_API_KEY).toBeUndefined();
    expect(sanitized.PAPERCLIP_RUN_ID).toBeUndefined();
    expect(sanitized.ANTHROPIC_API_KEY).toBe("provider-token");
    delete process.env.ANTHROPIC_API_KEY;
  });

  it("strips spoofed run harness env keys from inherited and configured env", () => {
    expect(env.isPaperclipRuntimeEnvKey("PAPERWORK_RUN_HARNESS_ENABLED")).toBe(true);
    expect(env.isPaperclipRuntimeEnvKey("PAPERWORK_RUN_HARNESS_DEPTH")).toBe(true);

    process.env.PAPERWORK_RUN_HARNESS_ENABLED = "1";
    process.env.PAPERWORK_RUN_HARNESS_DEPTH = "0";
    const sanitized = compatibility.sanitizeInheritedPaperclipEnv(process.env);
    expect(sanitized.PAPERWORK_RUN_HARNESS_ENABLED).toBeUndefined();
    expect(sanitized.PAPERWORK_RUN_HARNESS_DEPTH).toBeUndefined();

    const execEnv = compatibility.buildPaperclipExecutionEnv(
      {
        PAPERWORK_RUN_HARNESS_ENABLED: "0",
        PAPERWORK_RUN_HARNESS_DEPTH: "1",
      },
      {
        PAPERWORK_RUN_HARNESS_ENABLED: "1",
        PAPERWORK_RUN_HARNESS_DEPTH: "0",
        CUSTOM_SAFE: "yes",
      },
    );
    expect(execEnv.PAPERWORK_RUN_HARNESS_ENABLED).toBe("0");
    expect(execEnv.PAPERWORK_RUN_HARNESS_DEPTH).toBe("1");
    expect(execEnv.CUSTOM_SAFE).toBe("yes");
  });

  it("derives PAPERWORK_RUN_HARNESS_DEPTH and PAPERWORK_RUN_HARNESS_ENABLED strictly from context and host flag", () => {
    delete process.env.PAPERWORK_RUN_HARNESS_ENABLED;
    const defaultEnv = compatibility.buildPaperclipEnv({ id: "a1", companyId: "c1" });
    expect(defaultEnv.PAPERWORK_RUN_HARNESS_DEPTH).toBe("0");
    expect(defaultEnv.PAPERWORK_RUN_HARNESS_ENABLED).toBe("1");

    const depthOneEnv = compatibility.buildPaperclipEnv(
      { id: "a1", companyId: "c1" },
      { context: { paperworkRunHarnessDepth: 1, paperworkRunHarnessEnabled: true } },
    );
    expect(depthOneEnv.PAPERWORK_RUN_HARNESS_DEPTH).toBe("1");
    expect(depthOneEnv.PAPERWORK_RUN_HARNESS_ENABLED).toBe("0");

    const disabledByContext = compatibility.buildPaperclipEnv(
      { id: "a1", companyId: "c1" },
      { context: { paperworkRunHarnessEnabled: false } },
    );
    expect(disabledByContext.PAPERWORK_RUN_HARNESS_DEPTH).toBe("0");
    expect(disabledByContext.PAPERWORK_RUN_HARNESS_ENABLED).toBe("0");

    process.env.PAPERWORK_RUN_HARNESS_ENABLED = "0";
    expect(compatibility.buildPaperclipEnv({ id: "a1", companyId: "c1" }).PAPERWORK_RUN_HARNESS_ENABLED).toBe("0");

    process.env.PAPERWORK_RUN_HARNESS_ENABLED = "false";
    expect(compatibility.buildPaperclipEnv({ id: "a1", companyId: "c1" }).PAPERWORK_RUN_HARNESS_ENABLED).toBe("0");
  });
});
