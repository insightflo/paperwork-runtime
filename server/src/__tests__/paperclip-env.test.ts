import { afterEach, describe, expect, it } from "vitest";
import {
  buildPaperclipExecutionEnv,
  isPaperclipRuntimeEnvKey,
  sanitizeInheritedPaperclipEnv,
} from "@paperclipai/adapter-utils/paperclip-env";
import { buildPaperclipEnv } from "../adapters/utils.js";

const ORIGINAL_PAPERCLIP_API_URL = process.env.PAPERCLIP_API_URL;
const ORIGINAL_PAPERCLIP_LISTEN_HOST = process.env.PAPERCLIP_LISTEN_HOST;
const ORIGINAL_PAPERCLIP_LISTEN_PORT = process.env.PAPERCLIP_LISTEN_PORT;
const ORIGINAL_HOST = process.env.HOST;
const ORIGINAL_PORT = process.env.PORT;

afterEach(() => {
  if (ORIGINAL_PAPERCLIP_API_URL === undefined) delete process.env.PAPERCLIP_API_URL;
  else process.env.PAPERCLIP_API_URL = ORIGINAL_PAPERCLIP_API_URL;

  if (ORIGINAL_PAPERCLIP_LISTEN_HOST === undefined) delete process.env.PAPERCLIP_LISTEN_HOST;
  else process.env.PAPERCLIP_LISTEN_HOST = ORIGINAL_PAPERCLIP_LISTEN_HOST;

  if (ORIGINAL_PAPERCLIP_LISTEN_PORT === undefined) delete process.env.PAPERCLIP_LISTEN_PORT;
  else process.env.PAPERCLIP_LISTEN_PORT = ORIGINAL_PAPERCLIP_LISTEN_PORT;

  if (ORIGINAL_HOST === undefined) delete process.env.HOST;
  else process.env.HOST = ORIGINAL_HOST;

  if (ORIGINAL_PORT === undefined) delete process.env.PORT;
  else process.env.PORT = ORIGINAL_PORT;
});

describe("buildPaperclipEnv", () => {
  it("prefers an explicit PAPERCLIP_API_URL", () => {
    process.env.PAPERCLIP_API_URL = "http://localhost:4100";
    process.env.PAPERCLIP_LISTEN_HOST = "127.0.0.1";
    process.env.PAPERCLIP_LISTEN_PORT = "3101";

    const env = buildPaperclipEnv({ id: "agent-1", companyId: "company-1" });

    expect(env.PAPERCLIP_API_URL).toBe("http://localhost:4100");
    expect(env.PAPERCLIP_API_BASE_URL).toBe("http://localhost:4100/api");
  });

  it("uses runtime listen host/port when explicit URL is not set", () => {
    delete process.env.PAPERCLIP_API_URL;
    process.env.PAPERCLIP_LISTEN_HOST = "0.0.0.0";
    process.env.PAPERCLIP_LISTEN_PORT = "3101";
    process.env.PORT = "3100";

    const env = buildPaperclipEnv({ id: "agent-1", companyId: "company-1" });

    expect(env.PAPERCLIP_API_URL).toBe("http://localhost:3101");
    expect(env.PAPERCLIP_API_BASE_URL).toBe("http://localhost:3101/api");
  });

  it("uses the control-plane URL carried in adapter context before falling back to process defaults", () => {
    delete process.env.PAPERCLIP_API_URL;
    delete process.env.PAPERCLIP_LISTEN_HOST;
    delete process.env.PAPERCLIP_LISTEN_PORT;
    delete process.env.HOST;
    delete process.env.PORT;

    const env = buildPaperclipEnv(
      { id: "agent-1", companyId: "company-1" },
      { context: { paperclipApiUrl: "http://127.0.0.1:3100" } },
    );

    expect(env.PAPERCLIP_API_URL).toBe("http://127.0.0.1:3100");
    expect(env.PAPERCLIP_API_BASE_URL).toBe("http://127.0.0.1:3100/api");
  });

  it("prefers the current runtime API URL over stale adapter context", () => {
    process.env.PAPERCLIP_API_URL = "http://127.0.0.1:3100";
    process.env.PAPERCLIP_LISTEN_HOST = "127.0.0.1";
    process.env.PAPERCLIP_LISTEN_PORT = "3100";

    const env = buildPaperclipEnv(
      { id: "agent-1", companyId: "company-1" },
      { context: { paperclipApiUrl: "http://localhost:3200" } },
    );

    expect(env.PAPERCLIP_API_URL).toBe("http://127.0.0.1:3100");
    expect(env.PAPERCLIP_API_BASE_URL).toBe("http://127.0.0.1:3100/api");
  });

  it("formats IPv6 hosts safely in fallback URL generation", () => {
    delete process.env.PAPERCLIP_API_URL;
    process.env.PAPERCLIP_LISTEN_HOST = "::1";
    process.env.PAPERCLIP_LISTEN_PORT = "3101";

    const env = buildPaperclipEnv({ id: "agent-1", companyId: "company-1" });

    expect(env.PAPERCLIP_API_URL).toBe("http://[::1]:3101");
    expect(env.PAPERCLIP_API_BASE_URL).toBe("http://[::1]:3101/api");
  });

  it("defaults plugin worker API URL to the Papercompany dev server port", () => {
    delete process.env.PAPERCLIP_API_URL;
    delete process.env.PAPERCLIP_LISTEN_HOST;
    delete process.env.PAPERCLIP_LISTEN_PORT;
    delete process.env.HOST;
    delete process.env.PORT;

    const env = buildPaperclipEnv({ id: "agent-1", companyId: "company-1" });

    expect(env.PAPERCLIP_API_URL).toBe("http://localhost:3200");
    expect(env.PAPERCLIP_API_BASE_URL).toBe("http://localhost:3200/api");
  });

  it("does not duplicate /api when explicit PAPERCLIP_API_URL already points at the API base", () => {
    process.env.PAPERCLIP_API_URL = "http://localhost:4100/api/";

    const env = buildPaperclipEnv({ id: "agent-1", companyId: "company-1" });

    expect(env.PAPERCLIP_API_URL).toBe("http://localhost:4100/api/");
    expect(env.PAPERCLIP_API_BASE_URL).toBe("http://localhost:4100/api");
  });

  it("injects PAPERWORK_RUN_SCRATCH_DIR, PAPERWORK_AGENT_HOME_DIR, and AGENT_HOME for absolute workspace paths", () => {
    const env = buildPaperclipEnv(
      { id: "agent-1", companyId: "company-1" },
      {
        context: {
          paperclipWorkspace: {
            runScratchDir: "/var/lib/paperwork/instances/default/companies/c1/scratch/runs/r1",
            agentHome: "/var/lib/paperwork/instances/default/workspaces/agent-1",
          },
        },
      },
    );

    expect(env.PAPERWORK_RUN_SCRATCH_DIR).toBe(
      "/var/lib/paperwork/instances/default/companies/c1/scratch/runs/r1",
    );
    expect(env.PAPERWORK_AGENT_HOME_DIR).toBe(
      "/var/lib/paperwork/instances/default/workspaces/agent-1",
    );
    expect(env.AGENT_HOME).toBe("/var/lib/paperwork/instances/default/workspaces/agent-1");
    expect(env.TMPDIR).toBeUndefined();
    expect(env.TEMP).toBeUndefined();
    expect(env.TMP).toBeUndefined();
  });

  it("rejects non-absolute runScratchDir and agentHome paths", () => {
    const env = buildPaperclipEnv(
      { id: "agent-1", companyId: "company-1" },
      {
        context: {
          paperclipWorkspace: {
            runScratchDir: "../relative/scratch",
            agentHome: "workspaces/agent-1",
          },
        },
      },
    );

    expect(env.PAPERWORK_RUN_SCRATCH_DIR).toBeUndefined();
    expect(env.PAPERWORK_AGENT_HOME_DIR).toBeUndefined();
    expect(env.AGENT_HOME).toBeUndefined();
  });

  it("protects managed PAPERWORK_* runtime keys from inheritance and config overrides without blocking feature flags", () => {
    expect(isPaperclipRuntimeEnvKey("PAPERWORK_RUN_SCRATCH_DIR")).toBe(true);
    expect(isPaperclipRuntimeEnvKey("PAPERWORK_AGENT_HOME_DIR")).toBe(true);
    expect(isPaperclipRuntimeEnvKey("PAPERWORK_PI_ISOLATED_SKILLS")).toBe(false);
    expect(isPaperclipRuntimeEnvKey("PAPERWORK_HOME")).toBe(false);
    expect(isPaperclipRuntimeEnvKey("PAPERWORK_INSTANCE_ID")).toBe(false);

    const sanitized = sanitizeInheritedPaperclipEnv({
      PAPERWORK_RUN_SCRATCH_DIR: "/leaked/scratch",
      PAPERWORK_AGENT_HOME_DIR: "/leaked/agent-home",
      PAPERWORK_PI_ISOLATED_SKILLS: "1",
      PAPERWORK_HOME: "/srv/paperwork",
      TMPDIR: "/var/folders/xx/T/",
    });
    expect(sanitized.PAPERWORK_RUN_SCRATCH_DIR).toBeUndefined();
    expect(sanitized.PAPERWORK_AGENT_HOME_DIR).toBeUndefined();
    expect(sanitized.PAPERWORK_PI_ISOLATED_SKILLS).toBe("1");
    expect(sanitized.PAPERWORK_HOME).toBe("/srv/paperwork");
    expect(sanitized.TMPDIR).toBe("/var/folders/xx/T/");

    const execEnv = buildPaperclipExecutionEnv(
      {
        PAPERWORK_RUN_SCRATCH_DIR: "/real/scratch",
        PAPERWORK_AGENT_HOME_DIR: "/real/agent-home",
      },
      {
        PAPERWORK_RUN_SCRATCH_DIR: "/spoofed/scratch",
        PAPERWORK_AGENT_HOME_DIR: "/spoofed/agent-home",
        PAPERWORK_PI_ISOLATED_SKILLS: "1",
      },
    );
    expect(execEnv.PAPERWORK_RUN_SCRATCH_DIR).toBe("/real/scratch");
    expect(execEnv.PAPERWORK_AGENT_HOME_DIR).toBe("/real/agent-home");
    expect(execEnv.PAPERWORK_PI_ISOLATED_SKILLS).toBe("1");
  });
});
