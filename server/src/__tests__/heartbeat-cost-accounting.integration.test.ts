import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, agents, companies, costEvents, heartbeatRuns, issues, missions } from "@paperclipai/db";
import { execute } from "../../../packages/adapters/pi-local/src/server/execute.js";
import { parsePiJsonl } from "../../../packages/adapters/pi-local/src/server/parse.js";
import { resetPiModelsCacheForTests } from "../../../packages/adapters/pi-local/src/server/models.js";
import { resetPiSkillsInjectCacheForTests } from "../../../packages/adapters/pi-local/src/server/execute.js";
import { successfulAdapterResult, waitForRunTerminal } from "./heartbeat-raw-provider-session-rotation.helpers.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const adapterExecuteSpy = vi.fn();
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: adapterExecuteSpy })),
  runningProcesses: new Map(),
}));
import { heartbeatService } from "../services/heartbeat.ts";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

function turnEnd(usage: Record<string, unknown> | null, content = "usage") {
  return JSON.stringify({
    type: "turn_end",
    message: { role: "assistant", content, ...(usage ? { usage } : {}) },
  });
}

describe("pi-local cost pricing parser contract", () => {
  it("marks a fully reported nonzero price as measured", () => {
    const parsed = parsePiJsonl(turnEnd({ input: 10, output: 4, cacheRead: 2, cost: { total: 0.0123 } }));
    expect(parsed.usage).toMatchObject({ inputTokens: 10, outputTokens: 4, cachedInputTokens: 2, costUsd: 0.0123 });
    expect(parsed.costPricingStatus).toBe("measured");
  });

  it("preserves an explicit measured zero instead of treating it as unknown", () => {
    const parsed = parsePiJsonl(turnEnd({ input: 10, output: 4, cacheRead: 2, cost: { total: 0 } }));
    expect(parsed.usage.costUsd).toBe(0);
    expect(parsed.costPricingStatus).toBe("zero");
  });

  it("keeps tokens but nulls cost when provider pricing is absent", () => {
    const parsed = parsePiJsonl(turnEnd({ input: 10, output: 4, cacheRead: 2 }));
    expect(parsed.usage).toMatchObject({ inputTokens: 10, outputTokens: 4, cachedInputTokens: 2, costUsd: null });
    expect(parsed.costPricingStatus).toBe("unknown");
  });

  it("marks mixed priced and unpriced usage as partial while keeping the reported amount", () => {
    const priced = turnEnd({ input: 10, output: 4, cacheRead: 2, cost: { total: 0.01 } }, "priced");
    const unpriced = turnEnd({ input: 7, output: 3, cacheRead: 1 }, "unpriced");
    const parsed = parsePiJsonl([priced, unpriced].join("\n"));
    expect(parsed.usage).toMatchObject({ inputTokens: 17, outputTokens: 7, cachedInputTokens: 3, costUsd: 0.01 });
    expect(parsed.costPricingStatus).toBe("partial");
  });
});

async function writeHangingPricedPi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.includes("--list-models")) {
  process.stdout.write("provider  model\\n");
  process.stdout.write("test  model\\n");
  process.exit(0);
}
let started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", () => {
  if (started) return;
  started = true;
  process.stdout.write(JSON.stringify({
    type: "usage",
    usage: { inputTokens: 11, outputTokens: 5, cachedInputTokens: 2, costUsd: 0.02 },
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "hung-priced-call",
    toolName: "bash",
    args: {},
  }) + "\\n");
});
setInterval(() => {}, 1000);
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

describe("pi-local execute cost pricing forwarding", () => {
  afterEach(async () => {
    resetPiModelsCacheForTests();
    resetPiSkillsInjectCacheForTests();
  });

  it("records usage and measured partial-run price when the per-call fuse aborts the run", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-priced-fuse-"));
    const cwd = path.join(root, "workspace");
    const home = path.join(root, "home");
    const command = path.join(root, "pi");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await writeHangingPricedPi(command);
    try {
      const result = await execute({
        runId: "run-priced-fuse",
        agent: { id: "agent-1", companyId: "company-1", name: "Pi worker", adapterType: "pi_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: {
          command,
          cwd,
          model: "test/model",
          graceSec: 1,
          env: { HOME: home },
          perCallTimeFuse: { defaultBudgetMs: 80 },
        },
        context: {},
        onLog: async () => {},
      });
      expect(result.errorCode).toBe("per_call_time_fuse_exceeded");
      expect(result.usage).toMatchObject({ inputTokens: 11, outputTokens: 5, cachedInputTokens: 2 });
      expect(result.costUsd).toBe(0.02);
      expect(result.costPricingStatus).toBe("measured");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 10_000);
});

async function seedCostFixture(db: Db) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const issuePrefix = `CA${companyId.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
  await db.insert(companies).values({ id: companyId, name: "Cost Accounting", issuePrefix, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Cost Accounting Agent",
    role: "engineer",
    status: "active",
    adapterType: "pi_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Cost mission", status: "active" });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    missionId,
    title: "Cost issue",
    status: "todo",
    assigneeAgentId: agentId,
    identifier: `${issuePrefix}-1`,
  });
  return { companyId, agentId, missionId, issueId };
}

describeEmbeddedPostgres("heartbeat cost accounting", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cost-accounting-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(async () => {
    adapterExecuteSpy.mockReset();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("persists typed pricing state in the run surface and charges only the reported measured amount", async () => {
    const fixture = await seedCostFixture(db);
    adapterExecuteSpy.mockImplementation(async () => ({
      ...successfulAdapterResult(),
      usage: { inputTokens: 12, outputTokens: 6, cachedInputTokens: 3 },
      provider: "pi-test",
      biller: "pi-biller",
      model: "priced-model",
      billingType: "metered_api",
      costUsd: 0.126,
      costPricingStatus: "measured",
    }));
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId,
      missionId: fixture.missionId,
      taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected run");
    const terminal = await waitForRunTerminal(heartbeat, run.id);
    expect(terminal.status).toBe("succeeded");
    const stored = await heartbeat.getRun(run.id);
    expect(stored?.usageJson).toMatchObject({
      inputTokens: 12,
      outputTokens: 6,
      cachedInputTokens: 3,
      costUsd: 0.126,
      costPricingStatus: "measured",
    });
    const events = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, run.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ inputTokens: 12, outputTokens: 6, cachedInputTokens: 3, costCents: 13 });

    const heartbeatModule = await import("../services/heartbeat.ts");
    const recordAgain = (heartbeatModule as Record<string, unknown>).recordAutomaticHeartbeatCostEvent as
      | ((db: Db, input: Record<string, unknown>) => Promise<string>)
      | undefined;
    expect(recordAgain).toBeTypeOf("function");
    const replayDisposition = await recordAgain!(db, {
      companyId: fixture.companyId,
      runId: run.id,
      agentId: fixture.agentId,
      issueId: fixture.issueId,
      provider: "pi-test",
      biller: "pi-biller",
      billingType: "metered_api",
      model: "priced-model",
      inputTokens: 12,
      cachedInputTokens: 3,
      outputTokens: 6,
      costCents: 13,
      occurredAt: new Date(),
      pricingSourceClass: "measured",
    });
    expect(replayDisposition).toBe("duplicate");
    expect(await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, run.id))).toHaveLength(1);
  }, 20_000);

  it("keeps absent pricing nullable in the run surface without hiding token usage", async () => {
    const fixture = await seedCostFixture(db);
    adapterExecuteSpy.mockImplementation(async () => ({
      ...successfulAdapterResult(),
      usage: { inputTokens: 8, outputTokens: 2, cachedInputTokens: 1 },
      provider: "pi-test",
      model: "unpriced-model",
      billingType: "unknown",
      costUsd: null,
      costPricingStatus: "unknown",
    }));
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId,
      missionId: fixture.missionId,
      taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected run");
    await waitForRunTerminal(heartbeat, run.id);
    const stored = await heartbeat.getRun(run.id);
    expect(stored?.usageJson).toMatchObject({
      inputTokens: 8,
      outputTokens: 2,
      cachedInputTokens: 1,
      costPricingStatus: "unknown",
    });
    expect(stored?.usageJson).toMatchObject({ costUsd: null });
    const events = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, run.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ inputTokens: 8, outputTokens: 2, cachedInputTokens: 1, costCents: 0 });
  }, 20_000);

  it("persists explicit zero and partial pricing without collapsing either to unknown", async () => {
    for (const [costUsd, costPricingStatus] of [[0, "zero"], [0.01, "partial"]] as const) {
      const fixture = await seedCostFixture(db);
      adapterExecuteSpy.mockImplementationOnce(async () => ({
        ...successfulAdapterResult(),
        usage: { inputTokens: 5, outputTokens: 2, cachedInputTokens: 1 },
        provider: "pi-test", model: "priced-model", billingType: "metered_api", costUsd, costPricingStatus,
      }));
      const heartbeat = heartbeatService(db);
      const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
        issueId: fixture.issueId, missionId: fixture.missionId, taskKey: `mission:${fixture.missionId}`,
      }, "manual", { actorId: "test", actorType: "system" });
      if (!run) throw new Error("expected run");
      await waitForRunTerminal(heartbeat, run.id);
      expect((await heartbeat.getRun(run.id))?.usageJson).toMatchObject({ costUsd, costPricingStatus });
    }
  }, 20_000);

});
