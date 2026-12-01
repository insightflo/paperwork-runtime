import { performance } from "node:perf_hooks";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { inspectMigrations } from "./client.js";
import {
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";
import {
  SHARED_EMBEDDED_POSTGRES_ENV_KEYS,
  startSharedEmbeddedPostgresInstance,
  type SharedEmbeddedPostgresInstance,
} from "./test-embedded-postgres-shared.js";

function databaseName(connectionString: string): string {
  return decodeURIComponent(new URL(connectionString).pathname.slice(1));
}

function databasePort(connectionString: string): number {
  return Number(new URL(connectionString).port);
}

async function expectMigrated(connectionString: string): Promise<void> {
  const state = await inspectMigrations(connectionString);
  expect(state.status).toBe("upToDate");
}

async function withSharedEnvironment<T>(
  shared: SharedEmbeddedPostgresInstance,
  action: () => Promise<T>,
): Promise<T> {
  const previous = new Map(
    SHARED_EMBEDDED_POSTGRES_ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, shared.envVars);
  try {
    return await action();
  } finally {
    for (const key of SHARED_EMBEDDED_POSTGRES_ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function endClient(sql: ReturnType<typeof postgres>): Promise<void> {
  await sql.end({ timeout: 2 }).catch(() => {});
}

async function cleanupDatabases(databases: EmbeddedPostgresTestDatabase[]): Promise<void> {
  await Promise.all(databases.map((database) => database.cleanup()));
}

describe("shared embedded PostgreSQL instance", () => {
  it("creates four isolated databases concurrently from one shared instance", async () => {
    const sharedSetupStart = performance.now();
    const shared = await startSharedEmbeddedPostgresInstance();
    const sharedSetupMs = performance.now() - sharedSetupStart;

    try {
      await withSharedEnvironment(shared, async () => {
        let databases: EmbeddedPostgresTestDatabase[] = [];
        try {
          const batchStart = performance.now();
          const measurements = await Promise.all(Array.from({ length: 4 }, async (_unused, index) => {
            const readyStart = performance.now();
            const database = await startEmbeddedPostgresTestDatabase("paperclip-shared-unit-");
            return { database, index, readyMs: performance.now() - readyStart };
          }));
          const sharedBatch4Ms = performance.now() - batchStart;
          databases = measurements.map((measurement) => measurement.database);

          const names = databases.map((database) => databaseName(database.connectionString));
          expect(new Set(names).size).toBe(4);
          expect(names.every((name) => /^paperclip_t_[0-9a-f]{16}$/.test(name))).toBe(true);
          expect(databases.every((database) => databasePort(database.connectionString) === shared.port)).toBe(true);
          expect(databases.every((database) => database.templateDir === undefined)).toBe(true);

          const clients = databases.map((database) => postgres(database.connectionString, {
            max: 1,
            connect_timeout: 5,
            onnotice: () => {},
          }));
          try {
            await Promise.all(clients.map(async (sql, index) => {
              await sql`CREATE TABLE isolation_probe (id integer PRIMARY KEY, value text NOT NULL)`;
              await sql`INSERT INTO isolation_probe (id, value) VALUES (1, ${`worker-${index}`})`;
            }));
            await Promise.all(clients.map(async (sql, index) => {
              const rows = await sql<{ value: string }[]>`SELECT value FROM isolation_probe`;
              expect(rows).toEqual([{ value: `worker-${index}` }]);
            }));
          } finally {
            await Promise.all(clients.map(endClient));
          }

          let optionA: EmbeddedPostgresTestDatabase | undefined;
          let optionAReadyMs = 0;
          try {
            const optionAStart = performance.now();
            optionA = await startEmbeddedPostgresTestDatabase("paperclip-option-a-measure-", {
              isolatedInstance: true,
            });
            optionAReadyMs = performance.now() - optionAStart;
          } finally {
            await optionA?.cleanup();
          }

          const maxSharedReadyMs = Math.max(...measurements.map((measurement) => measurement.readyMs));
          console.log(
            `[shared-pg-benchmark] sharedSetupMs=${sharedSetupMs.toFixed(1)} `
            + `sharedBatch4Ms=${sharedBatch4Ms.toFixed(1)} `
            + `sharedPerDbMaxMs=${maxSharedReadyMs.toFixed(1)} `
            + `optionAIsolatedMs=${optionAReadyMs.toFixed(1)}`,
          );

          await cleanupDatabases(databases);
          databases = [];

          const admin = postgres(shared.adminConnectionString, { max: 1, connect_timeout: 5, onnotice: () => {} });
          try {
            for (const name of names) {
              const rows = await admin<{ one: number }[]>`
                SELECT 1 AS one FROM pg_database WHERE datname = ${name}
              `;
              expect(rows).toHaveLength(0);
            }
          } finally {
            await endClient(admin);
          }
        } finally {
          if (databases.length > 0) {
            await Promise.allSettled(databases.map((database) => database.cleanup()));
          }
        }
      });
    } finally {
      await shared.stop();
    }
  }, 180_000);

  it("keeps freshMigrations, isolatedInstance, and hash mismatch on isolated instances", async () => {
    const shared = await startSharedEmbeddedPostgresInstance();
    try {
      await withSharedEnvironment(shared, async () => {
        const databases: EmbeddedPostgresTestDatabase[] = [];
        try {
          const fresh = await startEmbeddedPostgresTestDatabase("paperclip-shared-fresh-", {
            freshMigrations: true,
          });
          databases.push(fresh);

          const isolated = await startEmbeddedPostgresTestDatabase("paperclip-shared-isolated-", {
            isolatedInstance: true,
          });
          databases.push(isolated);

          process.env.PAPERCLIP_TEST_SHARED_PG_MIGRATION_HASH = "0".repeat(64);
          let mismatch: EmbeddedPostgresTestDatabase;
          try {
            mismatch = await startEmbeddedPostgresTestDatabase("paperclip-shared-mismatch-");
          } finally {
            process.env.PAPERCLIP_TEST_SHARED_PG_MIGRATION_HASH = shared.migrationHash;
          }
          databases.push(mismatch);

          expect(databasePort(fresh.connectionString)).not.toBe(shared.port);
          expect(databaseName(fresh.connectionString)).toBe("paperclip");
          expect(fresh.templateDir).toBeUndefined();
          expect(databasePort(isolated.connectionString)).not.toBe(shared.port);
          expect(databaseName(isolated.connectionString)).toBe("paperclip");
          expect(isolated.templateDir).toBeTruthy();
          expect(databasePort(mismatch.connectionString)).not.toBe(shared.port);
          expect(databaseName(mismatch.connectionString)).toBe("paperclip");
          expect(mismatch.templateDir).toBeTruthy();

          await expectMigrated(fresh.connectionString);
          await expectMigrated(isolated.connectionString);
          await expectMigrated(mismatch.connectionString);
        } finally {
          await Promise.allSettled(databases.map((database) => database.cleanup()));
        }
      });
    } finally {
      await shared.stop();
    }
  }, 180_000);
});
