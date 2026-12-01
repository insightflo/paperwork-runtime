import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
};

let embeddedPostgresSupportPromise: Promise<EmbeddedPostgresTestSupport> | null = null;

function formatEmbeddedPostgresError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return "embedded Postgres startup failed";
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
  if (!embeddedPostgresSupportPromise) {
    embeddedPostgresSupportPromise = probeEmbeddedPostgresSupport();
  }
  return await embeddedPostgresSupportPromise;
}

export async function startEmbeddedPostgresTestDatabase(
  tempDirPrefix: string,
  options: EmbeddedPostgresTestDatabaseOptions = {},
): Promise<EmbeddedPostgresTestDatabase> {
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
