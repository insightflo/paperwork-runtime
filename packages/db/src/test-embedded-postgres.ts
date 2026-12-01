import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createDatabaseFromSharedTemplate,
  getEmbeddedPostgresMigrationTreeHash,
} from "./test-embedded-postgres-shared.js";
import {
  cloneEmbeddedPostgresTemplate,
  createEmbeddedPostgres,
  ensureEmbeddedPostgresTestTemplate,
  getAvailablePort,
  preparePaperclipDatabase,
  stopEmbeddedPostgresSafely,
} from "./test-embedded-postgres-template.js";

export type EmbeddedPostgresTestSupport = {
  supported: boolean;
  reason?: string;
};

export type EmbeddedPostgresTestDatabase = {
  connectionString: string;
  templateDir?: string;
  cleanup(): Promise<void>;
};

export type EmbeddedPostgresTestDatabaseOptions = {
  freshMigrations?: boolean;
  isolatedInstance?: boolean;
};

type SharedEmbeddedPostgresEnvConfig = {
  adminConnectionString: string;
  templateDbName: string;
  migrationHash: string;
};

let embeddedPostgresSupportPromise: Promise<EmbeddedPostgresTestSupport> | null = null;

function formatEmbeddedPostgresError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return "embedded Postgres startup failed";
}

function readSharedEmbeddedPostgresEnv(): SharedEmbeddedPostgresEnvConfig | null {
  const portValue = process.env.PAPERCLIP_TEST_SHARED_PG_PORT;
  const templateDbName = process.env.PAPERCLIP_TEST_SHARED_PG_TEMPLATE_DB;
  const migrationHash = process.env.PAPERCLIP_TEST_SHARED_PG_MIGRATION_HASH;
  if (!portValue || !templateDbName || !migrationHash) return null;
  const port = Number(portValue);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null;
  return {
    adminConnectionString: `postgres://paperclip:paperclip@127.0.0.1:${port}/postgres`,
    templateDbName,
    migrationHash,
  };
}

async function probeEmbeddedPostgresSupport(): Promise<EmbeddedPostgresTestSupport> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-embedded-postgres-probe-"));
  const port = await getAvailablePort();
  const instance = await createEmbeddedPostgres(dataDir, port);
  try {
    await instance.initialise();
    await instance.start();
    return { supported: true };
  } catch (error) {
    return { supported: false, reason: formatEmbeddedPostgresError(error) };
  } finally {
    await stopEmbeddedPostgresSafely(instance);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

export async function getEmbeddedPostgresTestSupport(): Promise<EmbeddedPostgresTestSupport> {
  if (readSharedEmbeddedPostgresEnv()) return { supported: true };
  if (!embeddedPostgresSupportPromise) {
    embeddedPostgresSupportPromise = probeEmbeddedPostgresSupport();
  }
  return await embeddedPostgresSupportPromise;
}

export async function startEmbeddedPostgresTestDatabase(
  tempDirPrefix: string,
  options: EmbeddedPostgresTestDatabaseOptions = {},
): Promise<EmbeddedPostgresTestDatabase> {
  const sharedConfig = readSharedEmbeddedPostgresEnv();
  if (!options.freshMigrations && !options.isolatedInstance && sharedConfig) {
    const migrationHash = await getEmbeddedPostgresMigrationTreeHash();
    if (sharedConfig.migrationHash === migrationHash) {
      return await createDatabaseFromSharedTemplate(sharedConfig);
    }
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), tempDirPrefix));
  const port = await getAvailablePort();
  const instance = await createEmbeddedPostgres(dataDir, port);
  try {
    let connectionString: string;
    let templateDir: string | undefined;
    if (options.freshMigrations) {
      await instance.initialise();
      await instance.start();
      connectionString = await preparePaperclipDatabase(port);
    } else {
      templateDir = await ensureEmbeddedPostgresTestTemplate();
      await cloneEmbeddedPostgresTemplate(templateDir, dataDir);
      await instance.start();
      connectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`;
    }

    return {
      connectionString,
      ...(templateDir ? { templateDir } : {}),
      cleanup: async () => {
        await stopEmbeddedPostgresSafely(instance);
        fs.rmSync(dataDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await stopEmbeddedPostgresSafely(instance);
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw new Error(
      `Failed to start embedded PostgreSQL test database: ${formatEmbeddedPostgresError(error)}`,
    );
  }
}
