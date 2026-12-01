import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { inspectMigrations } from "./client.js";
import { startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";
import {
  cloneEmbeddedPostgresTemplate,
  hashMigrationTreeEntries,
} from "./test-embedded-postgres-template.js";

async function expectMigrated(connectionString: string): Promise<void> {
  const state = await inspectMigrations(connectionString);
  expect(state.status).toBe("upToDate");
}

describe("embedded PostgreSQL test template", () => {
  it("reuses one stopped migrated template for two sequential starts", async () => {
    const first = await startEmbeddedPostgresTestDatabase("paperclip-template-first-", { isolatedInstance: true });
    let second: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
    try {
      const readyStart = performance.now();
      second = await startEmbeddedPostgresTestDatabase("paperclip-template-second-", { isolatedInstance: true });
      const secondReadyMs = performance.now() - readyStart;

      expect(first.templateDir).toBeTruthy();
      expect(second.templateDir).toBe(first.templateDir);
      expect(fs.existsSync(path.join(first.templateDir!, "postmaster.pid"))).toBe(false);
      expect(secondReadyMs).toBeLessThan(3_000);

      const sql = postgres(second.connectionString, { max: 1, onnotice: () => {} });
      try {
        await sql`SELECT 1`;
      } finally {
        await sql.end();
      }
      await expectMigrated(second.connectionString);
    } finally {
      await second?.cleanup();
      await first.cleanup();
    }
  }, 180_000);

  it("keeps the freshMigrations opt-out on the migration replay path", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-template-fresh-", {
      freshMigrations: true,
    });
    try {
      expect(database.templateDir).toBeUndefined();
      await expectMigrated(database.connectionString);
    } finally {
      await database.cleanup();
    }
  }, 180_000);

  it("changes the template hash when a migration file changes", () => {
    const entries = [
      { relativePath: "0001_alpha.sql", content: "CREATE TABLE alpha (id integer);" },
      { relativePath: "meta/_journal.json", content: "{\"entries\":[]}" },
    ];
    const reordered = [entries[1], entries[0]];
    const changed = [
      { ...entries[0], content: "CREATE TABLE alpha (id integer, name text);" },
      entries[1],
    ];

    expect(hashMigrationTreeEntries(entries)).toBe(hashMigrationTreeEntries(reordered));
    expect(hashMigrationTreeEntries(changed)).not.toBe(hashMigrationTreeEntries(entries));
  });

  it("refuses to clone a template while postmaster.pid exists", async () => {
    const templateDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-template-pid-source-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-template-pid-target-"));
    try {
      fs.writeFileSync(path.join(templateDir, "PG_VERSION"), "18\n");
      fs.mkdirSync(path.join(templateDir, "base"));
      fs.writeFileSync(path.join(templateDir, "postmaster.pid"), "123\n");

      await expect(cloneEmbeddedPostgresTemplate(templateDir, dataDir)).rejects.toThrow(/postmaster\.pid/);
    } finally {
      fs.rmSync(templateDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
