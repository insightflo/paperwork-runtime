import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { applyPendingMigrations, ensurePostgresDatabase } from "./client.js";

export type EmbeddedPostgresInstance = {
  initialise(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
};

type EmbeddedPostgresCtor = new (opts: {
  databaseDir: string;
  user: string;
  password: string;
  port: number;
  persistent: boolean;
  initdbFlags?: string[];
  onLog?: (message: unknown) => void;
  onError?: (message: unknown) => void;
}) => EmbeddedPostgresInstance;

export type MigrationTreeHashEntry = {
  relativePath: string;
  content: string | Buffer;
};

const execFileAsync = promisify(execFile);
const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations", import.meta.url));
const POSTMASTER_ABSENT_TIMEOUT_MS = 5_000;
const TEMPLATE_LOCK_TIMEOUT_MS = 15 * 60_000;
const templatePromises = new Map<string, Promise<string>>();
let migrationTreeHashPromise: Promise<string> | null = null;

async function getEmbeddedPostgresCtor(): Promise<EmbeddedPostgresCtor> {
  const mod = await import("embedded-postgres");
  return mod.default as EmbeddedPostgresCtor;
}

export async function createEmbeddedPostgres(dataDir: string, port: number): Promise<EmbeddedPostgresInstance> {
  const EmbeddedPostgres = await getEmbeddedPostgresCtor();
  return new EmbeddedPostgres({
    databaseDir: dataDir,
    user: "paperclip",
    password: "paperclip",
    port,
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C", "--lc-messages=C"],
    onLog: () => {},
    onError: () => {},
  });
}

export async function getAvailablePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate test port")));
        return;
      }
      const { port } = address;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

// embedded-postgres stop() waits for an 'exit' event that never fires when the child
// already exited or SIGINT stalls, deadlocking test cleanup; bound it and escalate.
export async function stopEmbeddedPostgresSafely(instance: EmbeddedPostgresInstance): Promise<void> {
  const proc = (instance as unknown as { process?: import("node:child_process").ChildProcess }).process;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      instance.stop().catch(() => {}),
      new Promise<void>((resolve) => {
        forceTimer = setTimeout(() => {
          try { proc.kill("SIGQUIT"); } catch {}
          killTimer = setTimeout(() => {
            try { proc.kill("SIGKILL"); } catch {}
            resolve();
          }, 500);
          killTimer.unref?.();
        }, 5_000);
        forceTimer.unref?.();
      }),
    ]);
  } finally {
    if (forceTimer) clearTimeout(forceTimer);
    if (killTimer) clearTimeout(killTimer);
  }
}

export async function preparePaperclipDatabase(port: number): Promise<string> {
  const adminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/postgres`;
  await ensurePostgresDatabase(adminConnectionString, "paperclip");
  const connectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`;
  await applyPendingMigrations(connectionString);
  return connectionString;
}

export function hashMigrationTreeEntries(entries: MigrationTreeHashEntry[]): string {
  const hash = createHash("sha256");
  const sorted = [...entries].sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  for (const entry of sorted) {
    hash.update(entry.relativePath, "utf8");
    hash.update("\0");
    hash.update(entry.content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function readMigrationTreeEntries(root: string, prefix = ""): Promise<MigrationTreeHashEntry[]> {
  const entries = await fs.promises.readdir(root, { withFileTypes: true });
  const output: MigrationTreeHashEntry[] = [];
  for (const entry of entries) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const filePath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      output.push(...await readMigrationTreeEntries(filePath, relativePath));
    } else if (entry.isFile()) {
      output.push({ relativePath, content: await fs.promises.readFile(filePath) });
    }
  }
  return output;
}

function getMigrationTreeHash(): Promise<string> {
  if (!migrationTreeHashPromise) {
    migrationTreeHashPromise = readMigrationTreeEntries(MIGRATIONS_DIR)
      .then(hashMigrationTreeEntries)
      .catch((error) => {
        migrationTreeHashPromise = null;
        throw error;
      });
  }
  return migrationTreeHashPromise;
}

function templatePidFile(templateDir: string): string {
  return path.join(templateDir, "postmaster.pid");
}

function isTemplateReady(templateDir: string): boolean {
  return fs.existsSync(path.join(templateDir, "PG_VERSION"))
    && fs.existsSync(path.join(templateDir, "base"))
    && !fs.existsSync(templatePidFile(templateDir));
}

async function assertPostmasterPidAbsent(dataDir: string): Promise<void> {
  const pidFile = templatePidFile(dataDir);
  const deadline = Date.now() + POSTMASTER_ABSENT_TIMEOUT_MS;
  while (fs.existsSync(pidFile)) {
    if (Date.now() >= deadline) {
      throw new Error(`PostgreSQL data directory still has postmaster.pid after shutdown: ${dataDir}`);
    }
    await delay(50);
  }
}

function readLockPid(lockPath: string): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" ? parsed.pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

async function acquireTemplateLock(lockPath: string, templateDir: string): Promise<(() => void) | null> {
  const startedAt = Date.now();
  for (;;) {
    if (isTemplateReady(templateDir)) return null;
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { flag: "wx" });
      return () => fs.rmSync(lockPath, { force: true });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    const lockPid = readLockPid(lockPath);
    if (lockPid !== null && !isProcessAlive(lockPid)) {
      fs.rmSync(lockPath, { force: true });
      continue;
    }
    if (Date.now() - startedAt > TEMPLATE_LOCK_TIMEOUT_MS) {
      throw new Error(`Timed out waiting for embedded PostgreSQL template lock: ${lockPath}`);
    }
    await delay(200);
  }
}

async function buildTemplate(templateDir: string): Promise<void> {
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-test-template-build-"));
  const port = await getAvailablePort();
  const instance = await createEmbeddedPostgres(stagingDir, port);
  try {
    await instance.initialise();
    await instance.start();
    await preparePaperclipDatabase(port);
    await stopEmbeddedPostgresSafely(instance);
    await assertPostmasterPidAbsent(stagingDir);
    try {
      fs.renameSync(stagingDir, templateDir);
    } catch (error) {
      if (!isTemplateReady(templateDir)) throw error;
    }
  } catch (error) {
    await stopEmbeddedPostgresSafely(instance);
    throw error;
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  if (!isTemplateReady(templateDir)) {
    throw new Error(`Embedded PostgreSQL template is incomplete or still running: ${templateDir}`);
  }
}

async function ensureTemplateWithLock(templateDir: string): Promise<string> {
  if (isTemplateReady(templateDir)) return templateDir;
  const lockPath = `${templateDir}.lock`;
  const releaseLock = await acquireTemplateLock(lockPath, templateDir);
  if (!releaseLock) return templateDir;
  try {
    if (!isTemplateReady(templateDir)) await buildTemplate(templateDir);
    return templateDir;
  } finally {
    releaseLock();
  }
}

export async function ensureEmbeddedPostgresTestTemplate(): Promise<string> {
  const hash = await getMigrationTreeHash();
  const templateDir = path.join(os.tmpdir(), `paperclip-test-template-${hash}`);
  let promise = templatePromises.get(hash);
  if (!promise) {
    promise = ensureTemplateWithLock(templateDir).catch((error) => {
      templatePromises.delete(hash);
      throw error;
    });
    templatePromises.set(hash, promise);
  }
  return await promise;
}

export async function cloneEmbeddedPostgresTemplate(templateDir: string, dataDir: string): Promise<void> {
  if (fs.existsSync(templatePidFile(templateDir))) {
    throw new Error(`Refusing to clone embedded PostgreSQL template while postmaster.pid exists: ${templateDir}`);
  }
  if (!isTemplateReady(templateDir)) {
    throw new Error(`Refusing to clone incomplete embedded PostgreSQL template: ${templateDir}`);
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (process.platform === "darwin") {
    try {
      await execFileAsync("/bin/cp", ["-c", "-R", templateDir, dataDir]);
    } catch {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.cpSync(templateDir, dataDir, { recursive: true, verbatimSymlinks: true });
    }
  } else {
    fs.cpSync(templateDir, dataDir, { recursive: true, verbatimSymlinks: true });
  }
  fs.chmodSync(dataDir, 0o700);
  if (fs.existsSync(templatePidFile(dataDir))) {
    throw new Error(`Cloned embedded PostgreSQL data directory unexpectedly contains postmaster.pid: ${dataDir}`);
  }
}
