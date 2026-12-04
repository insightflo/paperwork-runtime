import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { countSessionFileMessages } from "@paperclipai/adapter-utils";
import { companies, createDb, startEmbeddedPostgresTestDatabase, toolDefinitions } from "@paperclipai/db";
import { loadConfig } from "../config.js";
import { resolvePaperclipHomeDir } from "../home-paths.js";
import { resolvePaperclipConfigPath } from "../paths.js";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import { resolveRustBinary } from "../services/rust-binary-resolver.js";
import { captureArtifactRoot } from "../services/workflow/artifact-files.js";
import { writeArtifactFile } from "../services/workflow/artifact-writer.js";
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

  it("resolveRustBinary fails closed on whitespace-only PAPERWORK_*_BIN and PAPERCLIP_*_BIN", () => {
    delete process.env.PAPERWORK_WORKFLOW_CORE_BIN;
    process.env.PAPERCLIP_WORKFLOW_CORE_BIN = "   ";
    expect(() => resolveRustBinary("PAPERCLIP_WORKFLOW_CORE_BIN", "workflow-core", "paperclip-workflow-core"))
      .toThrow(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN: expected absolute path/);

    process.env.PAPERWORK_WORKFLOW_CORE_BIN = "   ";
    delete process.env.PAPERCLIP_WORKFLOW_CORE_BIN;
    expect(() => resolveRustBinary("PAPERCLIP_WORKFLOW_CORE_BIN", "workflow-core", "paperclip-workflow-core"))
      .toThrow(/Invalid PAPERWORK_WORKFLOW_CORE_BIN: expected absolute path/);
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

  it("artifact-writer dual-reads PAPERWORK_ARTIFACT_IO_BIN over PAPERCLIP_ARTIFACT_IO_BIN", async () => {
    const dir = fs.realpathSync(makeTempDir("pc-aw-"));
    const marker = path.join(dir, "calls.log");
    const mkBin = (name: string, tag: string) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(marker)},${JSON.stringify(`${tag}\n`)});process.stdout.write(JSON.stringify({dev:1,ino:1}));\n`, { mode: 0o755 });
      return p;
    };
    const [pwBin, pcBin] = [mkBin("pw-io.cjs", "pw"), mkBin("pc-io.cjs", "pc")];
    const root = await captureArtifactRoot(dir);
    process.env.PAPERWORK_ARTIFACT_IO_BIN = pwBin;
    process.env.PAPERCLIP_ARTIFACT_IO_BIN = pcBin;
    await writeArtifactFile(root, "a.txt", Buffer.from("a"));
    process.env.PAPERWORK_ARTIFACT_IO_BIN = "   ";
    await writeArtifactFile(root, "b.txt", Buffer.from("b"));
    expect(fs.readFileSync(marker, "utf8")).toBe("pw\npc\n");
    process.env.PAPERWORK_ARTIFACT_IO_BIN = "relative/bin";
    await expect(writeArtifactFile(root, "c.txt", Buffer.from("c"))).rejects.toThrow("artifact_io_bin_invalid");
  });

  it("session-file-stats dual-reads PAPERWORK_FS_SCAN_BIN and PAPERWORK_FS_SCAN_MIN_JSONL_BYTES", async () => {
    const dir = makeTempDir("pc-fs-");
    const file = path.join(dir, "session.jsonl");
    fs.writeFileSync(file, '{"type":"message"}\n', "utf8");
    const mkBin = (name: string, count: number) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({count:${count}}));\n`, { mode: 0o755 });
      return p;
    };
    const [pwBin, pcBin] = [mkBin("pw-fs.cjs", 101), mkBin("pc-fs.cjs", 202)];
    process.env.PAPERWORK_FS_SCAN_BIN = pwBin;
    process.env.PAPERCLIP_FS_SCAN_BIN = pcBin;
    process.env.PAPERWORK_FS_SCAN_MIN_JSONL_BYTES = "10";
    process.env.PAPERCLIP_FS_SCAN_MIN_JSONL_BYTES = "999999";
    expect(await countSessionFileMessages(file)).toBe(101);
    process.env.PAPERWORK_FS_SCAN_BIN = "  ";
    process.env.PAPERWORK_FS_SCAN_MIN_JSONL_BYTES = "  ";
    process.env.PAPERCLIP_FS_SCAN_MIN_JSONL_BYTES = "10";
    expect(await countSessionFileMessages(file)).toBe(202);
    process.env.PAPERWORK_FS_SCAN_MIN_JSONL_BYTES = "999999";
    expect(await countSessionFileMessages(file)).toBe(1);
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

  it("startServer resolves PAPERWORK_AGENT_JWT_SECRET in authenticated mode when BETTER_AUTH_SECRET is unset or blank", async () => {
    const beforeSigint = new Set(process.listeners("SIGINT"));
    const beforeSigterm = new Set(process.listeners("SIGTERM"));
    vi.doMock("../auth/better-auth.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../auth/better-auth.js")>();
      return {
        ...actual,
        createBetterAuthInstance: (...args: Parameters<typeof actual.createBetterAuthInstance>) => {
          actual.createBetterAuthInstance(...args);
          throw new Error("BETTER_AUTH_SECRET_REACHED");
        },
      };
    });
    try {
      process.env.PAPERWORK_CONFIG = path.join(makeTempDir("pc-auth-cfg-"), "missing", "config.json");
      process.env.DATABASE_URL = tempDb.connectionString;
      process.env.PAPERWORK_DEPLOYMENT_MODE = "authenticated";
      process.env.PAPERWORK_HOST = "127.0.0.1";
      delete process.env.BETTER_AUTH_SECRET;
      delete process.env.PAPERWORK_AGENT_JWT_SECRET;
      delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
      const { startServer } = await import("../index.js");

      process.env.BETTER_AUTH_SECRET = "   ";
      await expect(startServer()).rejects.toThrow(/PAPERWORK_AGENT_JWT_SECRET \/ PAPERCLIP_AGENT_JWT_SECRET/);

      delete process.env.BETTER_AUTH_SECRET;
      process.env.PAPERWORK_AGENT_JWT_SECRET = "pw-jwt-secret-test-value-32bytes";
      await expect(startServer()).rejects.toThrow("BETTER_AUTH_SECRET_REACHED");

      process.env.BETTER_AUTH_SECRET = "   ";
      await expect(startServer()).rejects.toThrow("BETTER_AUTH_SECRET_REACHED");
    } finally {
      vi.doUnmock("../auth/better-auth.js");
      for (const fn of process.listeners("SIGINT")) if (!beforeSigint.has(fn)) process.off("SIGINT", fn);
      for (const fn of process.listeners("SIGTERM")) if (!beforeSigterm.has(fn)) process.off("SIGTERM", fn);
    }
  });
});
