import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import {
  cloneEmbeddedPostgresTemplate,
  createEmbeddedPostgres,
  ensureEmbeddedPostgresTestTemplate,
  getAvailablePort,
  hashMigrationTreeEntries,
  stopEmbeddedPostgresSafely,
  type EmbeddedPostgresInstance,
  type MigrationTreeHashEntry,
} from "./test-embedded-postgres-template.js";

export const SHARED_EMBEDDED_POSTGRES_ENV_KEYS = [
  "PAPERCLIP_TEST_SHARED_PG_PORT",
  "PAPERCLIP_TEST_SHARED_PG_TEMPLATE_DB",
  "PAPERCLIP_TEST_SHARED_PG_MIGRATION_HASH",
] as const;

export type SharedEmbeddedPostgresEnvVars = Record<(typeof SHARED_EMBEDDED_POSTGRES_ENV_KEYS)[number], string>;

export type SharedEmbeddedPostgresInstance = {
  port: number;
  adminConnectionString: string;
  templateDbName: string;
  migrationHash: string;
  envVars: SharedEmbeddedPostgresEnvVars;
  stop(): Promise<void>;
};

export type SharedEmbeddedPostgresTemplateConfig = {
  adminConnectionString: string;
  templateDbName: string;
};

export type SharedTemplateDatabase = {
  connectionString: string;
  cleanup(): Promise<void>;
};

const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations", import.meta.url));
const TEMPLATE_DB_NAME = "paperclip_template";
const CREATE_DATABASE_ADVISORY_LOCK_KEY = 726355194230023;
const ADMIN_STATEMENT_TIMEOUT_MS = 15_000;
const CLEANUP_TIMEOUT_MS = 10_000;
const DEVELOPMENT_POSTGRES_PORT = 54_329;
let migrationTreeHashPromise: Promise<string> | null = null;

async function getSharedInstancePort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await getAvailablePort();
    if (port !== DEVELOPMENT_POSTGRES_PORT) return port;
  }
  throw new Error("Failed to allocate a shared test PostgreSQL port outside the development port");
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

export async function getEmbeddedPostgresMigrationTreeHash(): Promise<string> {
  if (!migrationTreeHashPromise) {
    migrationTreeHashPromise = readMigrationTreeEntries(MIGRATIONS_DIR)
      .then(hashMigrationTreeEntries)
      .catch((error) => {
        migrationTreeHashPromise = null;
        throw error;
      });
  }
  return await migrationTreeHashPromise;
}

function createAdminSql(connectionString: string): ReturnType<typeof postgres> {
  return postgres(connectionString, {
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: {
      statement_timeout: ADMIN_STATEMENT_TIMEOUT_MS,
      lock_timeout: ADMIN_STATEMENT_TIMEOUT_MS,
    },
  });
}

function assertSafeDatabaseIdentifier(value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`Unsafe shared test database identifier: ${value}`);
  }
}

function databaseConnectionString(adminConnectionString: string, databaseName: string): string {
  const url = new URL(adminConnectionString);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function endSqlSilently(sql: ReturnType<typeof postgres>, timeoutSeconds = 2): Promise<void> {
  await sql.end({ timeout: timeoutSeconds }).catch(() => {});
}

async function waitForNoDatabaseSessions(
  sql: ReturnType<typeof postgres>,
  databaseName: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const rows = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count
      FROM pg_stat_activity
      WHERE datname = ${databaseName}
        AND pid <> pg_backend_pid()
    `;
    if ((rows[0]?.count ?? 0) === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for active sessions to leave database: ${databaseName}`);
    }
    await delay(25);
  }
}

async function terminateAllClientConnections(adminConnectionString: string): Promise<void> {
  const sql = createAdminSql(adminConnectionString);
  try {
    await withTimeout((async () => {
      await sql`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE pid <> pg_backend_pid()
          AND backend_type = 'client backend'
      `;
    })(), 3_000, "Timed out terminating shared test PostgreSQL clients");
  } catch {
  } finally {
    await endSqlSilently(sql, 1);
  }
}

async function prepareTemplateDatabase(adminConnectionString: string): Promise<void> {
  const sql = createAdminSql(adminConnectionString);
  try {
    await sql`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = 'paperclip'
        AND pid <> pg_backend_pid()
    `;
    await waitForNoDatabaseSessions(sql, "paperclip");
    await sql.unsafe(`ALTER DATABASE "paperclip" RENAME TO "${TEMPLATE_DB_NAME}"`);
    await sql.unsafe(`ALTER DATABASE "${TEMPLATE_DB_NAME}" WITH IS_TEMPLATE true`);
    await sql.unsafe(`ALTER DATABASE "${TEMPLATE_DB_NAME}" WITH ALLOW_CONNECTIONS false`);
  } finally {
    await endSqlSilently(sql);
  }
}

export async function startSharedEmbeddedPostgresInstance(): Promise<SharedEmbeddedPostgresInstance> {
  const migrationHash = await getEmbeddedPostgresMigrationTreeHash();
  const templateDir = await ensureEmbeddedPostgresTestTemplate();
  const port = await getSharedInstancePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-shared-test-postgres-"));
  const adminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/postgres`;
  let instance: EmbeddedPostgresInstance | undefined;

  try {
    instance = await createEmbeddedPostgres(dataDir, port);
    await cloneEmbeddedPostgresTemplate(templateDir, dataDir);
    fs.appendFileSync(path.join(dataDir, "postgresql.conf"), "\nmax_connections = 300\n");
    await instance.start();
    await prepareTemplateDatabase(adminConnectionString);

    let stopPromise: Promise<void> | null = null;
    const stop = async (): Promise<void> => {
      if (!stopPromise) {
        stopPromise = (async () => {
          await terminateAllClientConnections(adminConnectionString);
          await stopEmbeddedPostgresSafely(instance!);
          fs.rmSync(dataDir, { recursive: true, force: true });
        })();
      }
      await stopPromise;
    };

    return {
      port,
      adminConnectionString,
      templateDbName: TEMPLATE_DB_NAME,
      migrationHash,
      envVars: {
        PAPERCLIP_TEST_SHARED_PG_PORT: String(port),
        PAPERCLIP_TEST_SHARED_PG_TEMPLATE_DB: TEMPLATE_DB_NAME,
        PAPERCLIP_TEST_SHARED_PG_MIGRATION_HASH: migrationHash,
      },
      stop,
    };
  } catch (error) {
    await terminateAllClientConnections(adminConnectionString);
    if (instance) await stopEmbeddedPostgresSafely(instance);
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }
}

export async function createDatabaseFromSharedTemplate(
  config: SharedEmbeddedPostgresTemplateConfig,
): Promise<SharedTemplateDatabase> {
  assertSafeDatabaseIdentifier(config.templateDbName);
  const databaseName = `paperclip_t_${randomBytes(8).toString("hex")}`;
  const sql = createAdminSql(config.adminConnectionString);
  let lockAcquired = false;

  try {
    await sql.unsafe(`SELECT pg_advisory_lock(${CREATE_DATABASE_ADVISORY_LOCK_KEY})`);
    lockAcquired = true;
    await sql.unsafe(`CREATE DATABASE "${databaseName}" TEMPLATE "${config.templateDbName}"`);
  } finally {
    try {
      if (lockAcquired) {
        await sql.unsafe(`SELECT pg_advisory_unlock(${CREATE_DATABASE_ADVISORY_LOCK_KEY})`);
      }
    } catch {
    } finally {
      await endSqlSilently(sql);
    }
  }

  return {
    connectionString: databaseConnectionString(config.adminConnectionString, databaseName),
    cleanup: async () => {
      const admin = createAdminSql(config.adminConnectionString);
      try {
        await withTimeout((async () => {
          await admin.unsafe(`ALTER DATABASE "${databaseName}" WITH ALLOW_CONNECTIONS false`).catch(() => {});
          await admin`
            SELECT pg_terminate_backend(pid)
            FROM pg_stat_activity
            WHERE datname = ${databaseName}
              AND pid <> pg_backend_pid()
          `;
          await waitForNoDatabaseSessions(admin, databaseName);
          await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
        })(), CLEANUP_TIMEOUT_MS, `Timed out dropping shared test database: ${databaseName}`);
      } finally {
        await endSqlSilently(admin, 1);
      }
    },
  };
}
