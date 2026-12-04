import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb, startEmbeddedPostgresTestDatabase, toolDefinitions } from "@paperclipai/db";
import { loadConfig } from "../config.js";
import { resolvePaperclipHomeDir } from "../home-paths.js";
import { resolvePaperclipConfigPath } from "../paths.js";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import { resolveRustBinary } from "../services/rust-binary-resolver.js";
import { executeCoreWorkflowTool } from "../services/workflow/core-tool-executor.js";

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_CWD = process.cwd();
const tempDirs: string[] = [];

function restoreEnv(): void {
  process.chdir(ORIGINAL_CWD);
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("paperwork env-compat wiring", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    restoreEnv();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loadConfig prefers PAPERWORK_* over PAPERCLIP_* and falls back cleanly", () => {
    const missingCfg = path.join(makeTempDir("pc-cfg-"), "missing", "config.json");
    process.env.PAPERWORK_CONFIG = missingCfg;
    process.env.PAPERWORK_DEPLOYMENT_MODE = "authenticated";
    process.env.PAPERCLIP_DEPLOYMENT_MODE = "local_trusted";
    process.env.PAPERWORK_DEPLOYMENT_EXPOSURE = "public";
    process.env.PAPERCLIP_DEPLOYMENT_EXPOSURE = "private";
    process.env.PAPERCLIP_SHUTDOWN_FLUSH_TIMEOUT_MS = "4500";
    delete process.env.PAPERWORK_SHUTDOWN_FLUSH_TIMEOUT_MS;

    const cfg = loadConfig();
    expect(cfg.deploymentMode).toBe("authenticated");
    expect(cfg.deploymentExposure).toBe("public");
    expect(cfg.shutdownFlushTimeoutMs).toBe(4500);

    process.env.PAPERWORK_SHUTDOWN_FLUSH_TIMEOUT_MS = "7000";
    expect(loadConfig().shutdownFlushTimeoutMs).toBe(7000);
  });

  it("resolveRustBinary prioritizes PAPERWORK_*_BIN, falls back to PAPERCLIP_*_BIN, and fails closed", () => {
    process.env.PAPERWORK_WORKFLOW_CORE_BIN = "/opt/paperwork/bin/paperwork-workflow-core";
    process.env.PAPERCLIP_WORKFLOW_CORE_BIN = "/opt/paperclip/bin/paperclip-workflow-core";
    expect(resolveRustBinary("PAPERCLIP_WORKFLOW_CORE_BIN", "workflow-core", "paperclip-workflow-core"))
      .toBe("/opt/paperwork/bin/paperwork-workflow-core");

    delete process.env.PAPERWORK_WORKFLOW_CORE_BIN;
    expect(resolveRustBinary("PAPERCLIP_WORKFLOW_CORE_BIN", "workflow-core", "paperclip-workflow-core"))
      .toBe("/opt/paperclip/bin/paperclip-workflow-core");

    process.env.PAPERWORK_BOT_BIN = "/opt/paperwork/bin/paperwork-bot";
    expect(resolveRustBinary("PAPERWORK_BOT_BIN", "bot-runtime", "paperwork-bot"))
      .toBe("/opt/paperwork/bin/paperwork-bot");

    process.env.PAPERWORK_WORKFLOW_CORE_BIN = "relative/bin";
    expect(() => resolveRustBinary("PAPERCLIP_WORKFLOW_CORE_BIN", "workflow-core", "paperclip-workflow-core"))
      .toThrow(/Invalid PAPERWORK_WORKFLOW_CORE_BIN/);

    vi.stubGlobal("process", Object.create(process, {
      env: { value: { PAPERWORK_WORKFLOW_CORE_BIN: "/bad\0path" }, configurable: true },
    }));
    expect(() => resolveRustBinary("PAPERCLIP_WORKFLOW_CORE_BIN", "workflow-core", "paperclip-workflow-core"))
      .toThrow(/Invalid PAPERWORK_WORKFLOW_CORE_BIN/);
    vi.unstubAllGlobals();
  });

  it("resolves home dir and config paths with .paperwork precedence and .paperclip fallback", () => {
    const fakeHome = makeTempDir("pc-home-");
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    delete process.env.PAPERWORK_HOME;
    delete process.env.PAPERCLIP_HOME;
    expect(resolvePaperclipHomeDir()).toBe(path.join(fakeHome, ".paperclip"));

    fs.mkdirSync(path.join(fakeHome, ".paperwork"), { recursive: true });
    expect(resolvePaperclipHomeDir()).toBe(path.join(fakeHome, ".paperwork"));

    process.env.PAPERCLIP_HOME = path.join(fakeHome, "legacy-home");
    expect(resolvePaperclipHomeDir()).toBe(path.join(fakeHome, "legacy-home"));

    process.env.PAPERWORK_HOME = path.join(fakeHome, "work-home");
    expect(resolvePaperclipHomeDir()).toBe(path.join(fakeHome, "work-home"));

    const repo = makeTempDir("pc-repo-");
    const legacyCfg = path.join(repo, ".paperclip", "config.json");
    fs.mkdirSync(path.dirname(legacyCfg), { recursive: true });
    fs.writeFileSync(legacyCfg, "{}");
    process.chdir(repo);
    delete process.env.PAPERWORK_CONFIG;
    delete process.env.PAPERCLIP_CONFIG;
    expect(fs.realpathSync(resolvePaperclipConfigPath())).toBe(fs.realpathSync(legacyCfg));

    const paperworkCfg = path.join(repo, ".paperwork", "config.json");
    fs.mkdirSync(path.dirname(paperworkCfg), { recursive: true });
    fs.writeFileSync(paperworkCfg, "{}");
    expect(fs.realpathSync(resolvePaperclipConfigPath())).toBe(fs.realpathSync(paperworkCfg));
  });

  it("localEncryptedProvider dual-reads PAPERWORK_SECRETS_MASTER_KEY and never leaks key value on error", async () => {
    const keyHex = "a5".repeat(32);
    process.env.PAPERWORK_SECRETS_MASTER_KEY = keyHex;
    delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;

    const created = await localEncryptedProvider.createVersion({ value: "super-secret-token" } as never);
    const decrypted = await localEncryptedProvider.resolveVersion({ material: created.material, externalRef: null } as never);
    expect(decrypted).toBe("super-secret-token");

    const sentinel = "bad-secret-sentinel-value-xyz";
    process.env.PAPERWORK_SECRETS_MASTER_KEY = sentinel;
    await expect(localEncryptedProvider.createVersion({ value: "x" } as never)).rejects.toThrow(/PAPERWORK_SECRETS_MASTER_KEY/);
    await expect(localEncryptedProvider.createVersion({ value: "x" } as never)).rejects.not.toThrow(new RegExp(sentinel));
  });
});

describe("core-tool-executor 4-key master secret scrub", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperwork-scrub-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(restoreEnv);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("scrubs all 4 PAPERWORK_* and PAPERCLIP_* master key vars from child tool env", async () => {
    const companyId = randomUUID();
    const toolId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Scrub Co", issuePrefix: companyId });

    const marker = path.join(makeTempDir("pc-probe-"), "marker.txt");
    const probeScript = fileURLToPath(new URL("fixtures/tool-env-probe.mjs", import.meta.url));
    await db.insert(toolDefinitions).values({
      id: toolId,
      companyId,
      name: "scrub-probe",
      adapterType: "builtin",
      adapterConfig: {
        command: `${process.execPath} -e console.log(JSON.stringify({pwKey:Object.hasOwn(process.env,"PAPERWORK_SECRETS_MASTER_KEY"),pwFile:Object.hasOwn(process.env,"PAPERWORK_SECRETS_MASTER_KEY_FILE"),pcKey:Object.hasOwn(process.env,"PAPERCLIP_SECRETS_MASTER_KEY"),pcFile:Object.hasOwn(process.env,"PAPERCLIP_SECRETS_MASTER_KEY_FILE")}))`,
        env: { TEST_LAUNCH_MARKER: marker, PROBE_REF: probeScript },
      },
    });

    process.env.PAPERWORK_SECRETS_MASTER_KEY = "11".repeat(32);
    process.env.PAPERWORK_SECRETS_MASTER_KEY_FILE = "/tmp/pw-unused.key";
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = "22".repeat(32);
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = "/tmp/pc-unused.key";

    const result = await executeCoreWorkflowTool({
      db,
      companyId,
      toolName: "scrub-probe",
      parameters: {},
      requestId: randomUUID(),
    });

    expect(result.status).toBe(200);
    expect(result.body.data).toEqual({
      pwKey: false,
      pwFile: false,
      pcKey: false,
      pcFile: false,
    });
  });
});
