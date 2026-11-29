import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  costEvents,
  createDb,
  getEmbeddedPostgresTestSupport,
  pluginConfig,
  pluginJobs,
  plugins,
  startEmbeddedPostgresTestDatabase,
  type Db,
} from "@paperclipai/db";
import { companyService } from "../services/companies.js";
import { pluginRegistryService } from "../services/plugin-registry.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type QueryKind = "select" | "insert" | "update";

function createQueryCountingDb(realDb: Db) {
  const counts: Record<QueryKind, number> = { select: 0, insert: 0, update: 0 };
  const db = new Proxy(realDb, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if ((property === "select" || property === "insert" || property === "update") && typeof value === "function") {
        const queryKind = property;
        return (...args: unknown[]) => {
          counts[queryKind] += 1;
          return value.apply(target, args);
        };
      }
      return value;
    },
  }) as Db;

  return {
    db,
    counts,
    reset: () => {
      counts.select = 0;
      counts.insert = 0;
      counts.update = 0;
    },
  };
}

describeDb("hot service query round trips", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("perf-unbounded-lists-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(pluginJobs);
    await db.delete(pluginConfig);
    await db.delete(plugins);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedCompanySpend() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Perf Company",
      issuePrefix: `P${companyId.replaceAll("-", "").slice(0, 8).toUpperCase()}`,
      spentMonthlyCents: 999_999,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Perf Agent",
    });
    await db.insert(costEvents).values([
      {
        companyId,
        agentId,
        provider: "test-provider",
        model: "test-model",
        costCents: 400,
        occurredAt: new Date(),
      },
      {
        companyId,
        agentId,
        provider: "test-provider",
        model: "test-model",
        costCents: 20,
        occurredAt: new Date(),
      },
      {
        companyId,
        agentId,
        provider: "test-provider",
        model: "test-model",
        costCents: 999,
        occurredAt: new Date(Date.UTC(2000, 0, 1)),
      },
    ]);
    return companyId;
  }

  async function seedPlugin() {
    const key = randomUUID();
    const [row] = await db.insert(plugins).values({
      pluginKey: key,
      packageName: key,
      version: "1.0.0",
      manifestJson: {} as never,
    }).returning();
    return row!;
  }

  it("computes company monthly spend inside the single list read while preserving the response shape", async () => {
    const companyId = await seedCompanySpend();
    const counted = createQueryCountingDb(db);

    const rows = await companyService(counted.db).list();
    const row = rows.find((company) => company.id === companyId);

    expect(row).toMatchObject({
      id: companyId,
      name: "Perf Company",
      spentMonthlyCents: 420,
      logoAssetId: null,
      logoUrl: null,
    });
    expect(counted.counts).toEqual({ select: 1, insert: 0, update: 0 });
  });

  it("upserts plugin config atomically and preserves replace versus shallow-patch semantics", async () => {
    const plugin = await seedPlugin();
    const counted = createQueryCountingDb(db);
    const registry = pluginRegistryService(counted.db);

    await registry.upsertConfig(plugin.id, {
      configJson: { alpha: 1, nested: { keep: true }, removeMe: true },
    });

    counted.reset();
    const replaced = await registry.upsertConfig(plugin.id, {
      configJson: { alpha: 2 },
    });

    expect(replaced.configJson).toEqual({ alpha: 2 });
    expect(counted.counts).toEqual({ select: 1, insert: 1, update: 0 });

    counted.reset();
    const patched = await registry.patchConfig(plugin.id, {
      configJson: { beta: true, alpha: 3 },
    });

    expect(patched.configJson).toEqual({ alpha: 3, beta: true });
    expect(counted.counts).toEqual({ select: 1, insert: 1, update: 0 });
  });

  it("upserts plugin jobs atomically and preserves an existing status when it is omitted", async () => {
    const plugin = await seedPlugin();
    const counted = createQueryCountingDb(db);
    const registry = pluginRegistryService(counted.db);
    const jobKey = randomUUID();

    const created = await registry.upsertJob(plugin.id, jobKey, {
      schedule: "0 * * * *",
      status: "paused",
    });
    expect(created).toMatchObject({
      pluginId: plugin.id,
      jobKey,
      schedule: "0 * * * *",
      status: "paused",
    });
    expect(counted.counts).toEqual({ select: 0, insert: 1, update: 0 });

    counted.reset();
    const updated = await registry.upsertJob(plugin.id, jobKey, {
      schedule: "*/15 * * * *",
    });

    expect(updated).toMatchObject({
      id: created.id,
      schedule: "*/15 * * * *",
      status: "paused",
    });
    expect(counted.counts).toEqual({ select: 0, insert: 1, update: 0 });
  });
});
