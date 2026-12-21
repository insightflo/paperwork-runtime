import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, operatorDecisions } from "@paperwork/db";
import {
  sweepDevinCliHealthAcrossCompanies,
  syncDevinCliHealthForCompany,
  type DevinCliHealthProbe,
  type DevinCliHealthProbeResult,
} from "../services/devin-cli-health-monitor.js";
import { registerAgentAdapterConfigRoutes } from "../routes/agent-adapter-config-routes.js";
import { errorHandler } from "../middleware/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip devin cli health monitor contract: ${support.reason ?? "unsupported"}`);

type Db = ReturnType<typeof createDb>;

function probeResult(overrides: Partial<DevinCliHealthProbeResult>): DevinCliHealthProbeResult {
  return {
    installed: false,
    version: null,
    supportsHeadlessPrompt: false,
    supportsWorkspaceTrustFlag: false,
    supportsInProcessModel: false,
    supportsSessionResume: false,
    readyForPaperwork: false,
    missingFlags: ["-p", "--respect-workspace-trust", "--process-model", "-r"],
    command: "devin",
    checkedAt: new Date().toISOString(),
    ...overrides,
  };
}

function fixedProbe(overrides: Partial<DevinCliHealthProbeResult>): DevinCliHealthProbe {
  return async (opts) => probeResult({ ...overrides, command: opts?.command ?? "devin" });
}

const brokenProbe = fixedProbe({ installed: false, readyForPaperwork: false });
const healthyProbe = fixedProbe({
  installed: true,
  version: "3000.15.14",
  supportsHeadlessPrompt: true,
  supportsWorkspaceTrustFlag: true,
  supportsInProcessModel: true,
  supportsSessionResume: true,
  readyForPaperwork: true,
  missingFlags: [],
});

async function seedCompany(db: Db, input: { withAgent?: boolean; command?: string; status?: string } = {}) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: `Devin CLI Co ${companyId.slice(0, 8)}`,
    issuePrefix: `D${companyId.replaceAll("-", "").slice(0, 12)}`,
    status: "active",
  });
  if (input.withAgent !== false) {
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Devin Worker",
      role: "engineer",
      status: input.status ?? "active",
      adapterType: "devin_local",
      adapterConfig: { command: input.command ?? "devin" },
      runtimeConfig: {},
      permissions: {},
    });
  }
  return { companyId, agentId };
}

async function outageCards(db: Db, companyId: string) {
  return db.select().from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, companyId),
    eq(operatorDecisions.requestKey, `devincli:${companyId}`),
  ));
}

describeEP("devin cli health monitor contract (PostgreSQL)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("devin-cli-health-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(operatorDecisions);
    await db.delete(activityLog);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("(a) creates exactly one pending outage card for a broken CLI and no duplicate on the second sweep", async () => {
    const seeded = await seedCompany(db);
    const first = await syncDevinCliHealthForCompany(db, seeded.companyId, { probe: brokenProbe });
    expect(first).toMatchObject({ probed: true, readyForPaperwork: false, cardsCreated: 1, cardsResolved: 0 });

    const second = await sweepDevinCliHealthAcrossCompanies(db, { probe: brokenProbe });
    expect(second.errors).toEqual([]);
    expect(second.results[0]).toMatchObject({ companyId: seeded.companyId, cardsCreated: 0 });
    const cards = await outageCards(db, seeded.companyId);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      status: "pending",
      sourceType: "provider_quota_outage",
      issueId: null,
      continuationMode: "none",
      requestKey: `devincli:${seeded.companyId}`,
    });
    expect(cards[0]?.description).toContain("Devin Worker");
    expect(cards[0]?.description).toContain("~/.local/share/devin/cli/_versions/current");
  });

  it("(b) creates one pending card when the CLI is installed but required flags are missing", async () => {
    const seeded = await seedCompany(db);
    const missingFlagProbe = fixedProbe({
      installed: true,
      version: "3000.15.14",
      supportsHeadlessPrompt: true,
      supportsWorkspaceTrustFlag: true,
      supportsInProcessModel: false,
      supportsSessionResume: true,
      readyForPaperwork: false,
      missingFlags: ["--process-model"],
    });
    const result = await syncDevinCliHealthForCompany(db, seeded.companyId, { probe: missingFlagProbe });
    expect(result.cardsCreated).toBe(1);
    const cards = await outageCards(db, seeded.companyId);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.status).toBe("pending");
    expect(cards[0]?.description).toContain("--process-model");
  });

  it("(c) auto-resolves the pending outage card when the CLI recovers", async () => {
    const seeded = await seedCompany(db);
    await syncDevinCliHealthForCompany(db, seeded.companyId, { probe: brokenProbe });
    const recovered = await syncDevinCliHealthForCompany(db, seeded.companyId, { probe: healthyProbe });
    expect(recovered).toMatchObject({ readyForPaperwork: true, cardsCreated: 0, cardsResolved: 1 });

    const cards = await outageCards(db, seeded.companyId);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.status).toBe("resolved");
    expect(cards[0]?.resolvedAt).not.toBeNull();
    expect((cards[0]?.result as Record<string, unknown> | null)?.resolutionChoice).toBe("auto_recovered");
    expect((cards[0]?.result as Record<string, unknown> | null)?.resolutionNote).toContain("recovered");
  });

  it("(d) creates zero cards for a healthy initial state", async () => {
    const seeded = await seedCompany(db);
    const result = await syncDevinCliHealthForCompany(db, seeded.companyId, { probe: healthyProbe });
    expect(result).toMatchObject({ probed: true, readyForPaperwork: true, cardsCreated: 0, cardsResolved: 0 });
    expect(await outageCards(db, seeded.companyId)).toHaveLength(0);
  });

  it("(e) creates zero cards for a company with no active devin_local agents", async () => {
    const seeded = await seedCompany(db, { withAgent: false });
    let probeCalls = 0;
    const probe: DevinCliHealthProbe = async (opts) => {
      probeCalls += 1;
      return probeResult({ command: opts?.command ?? "devin" });
    };
    const result = await syncDevinCliHealthForCompany(db, seeded.companyId, { probe });
    expect(result).toMatchObject({ probed: false, activeAgentCount: 0, cardsCreated: 0, cardsResolved: 0 });
    expect(probeCalls).toBe(0);
    expect(await outageCards(db, seeded.companyId)).toHaveLength(0);
  });

  it("(e2) auto-resolves a pending card when no active devin_local agents remain", async () => {
    const seeded = await seedCompany(db);
    await syncDevinCliHealthForCompany(db, seeded.companyId, { probe: brokenProbe });
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, seeded.agentId));
    let probeCalls = 0;
    const probe: DevinCliHealthProbe = async (opts) => {
      probeCalls += 1;
      return probeResult({ command: opts?.command ?? "devin" });
    };

    const result = await syncDevinCliHealthForCompany(db, seeded.companyId, { probe });

    expect(result).toMatchObject({ probed: false, activeAgentCount: 0, cardsCreated: 0, cardsResolved: 1 });
    expect(probeCalls).toBe(0);
    const cards = await outageCards(db, seeded.companyId);
    expect(cards[0]?.status).toBe("resolved");
    expect((cards[0]?.result as Record<string, unknown> | null)?.resolutionChoice).toBe("auto_recovered");
  });

  it("(f) returns expected health JSON from the devin_local health route", async () => {
    const dir = await mkdtemp(join(tmpdir(), "devin-cli-health-route-"));
    const command = join(dir, "devin");
    await writeFile(command, [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "devin v3000.15.14"; exit 0; fi',
      'printf "%s\\n" "-p, --prompt <prompt>" "--respect-workspace-trust" "--process-model <model>" "-r, --resume <session-id>"',
      "",
    ].join("\n"));
    await chmod(command, 0o755);
    try {
      const app = express();
      app.use(express.json());
      const router = express.Router();
      registerAgentAdapterConfigRoutes(router, {
        db,
        assertCanReadConfigurations: async () => undefined,
      } as unknown as Parameters<typeof registerAgentAdapterConfigRoutes>[1]);
      app.use("/api", router);
      app.use(errorHandler);

      const companyId = randomUUID();
      const res = await request(app).get(`/api/companies/${companyId}/adapters/devin_local/health?command=${encodeURIComponent(command)}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({
        installed: true,
        version: "3000.15.14",
        supportsHeadlessPrompt: true,
        supportsWorkspaceTrustFlag: true,
        supportsInProcessModel: true,
        supportsSessionResume: true,
        readyForPaperwork: true,
        missingFlags: [],
        command,
      });
      expect(typeof res.body.checkedAt).toBe("string");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
