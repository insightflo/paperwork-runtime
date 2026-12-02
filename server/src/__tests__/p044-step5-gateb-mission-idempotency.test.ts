import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  missions,
  workflowRuns,
  workflowStepRuns,
} from "@paperclipai/db";
import { executeHttpWorkflowTool } from "../services/workflow/http-tool-adapter.js";
import { executeRemoteWorkflowTool } from "../services/workflow/remote-tool-executor.js";
import { missionService } from "../services/missions.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { setupWorkflow } from "./helpers/workflow-step-retry-fixtures.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip P0-44 step 5 tests: ${support.reason ?? "unsupported"}`);

describeEP("P0-44 step 5 Gate B precheck and mission idempotency", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("p044-step5-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const ownerAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `P044-${companyId.slice(0, 8)}`,
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 7).toUpperCase()}`,
    });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner" });
    return { companyId, ownerAgentId };
  }

  async function seedCollectWorld() {
    const { companyId, ownerAgentId } = await seedCompany();
    const missionId = randomUUID();
    const stepId = "collect-service-source";
    await db.insert(missions).values({
      id: missionId,
      companyId,
      ownerAgentId,
      title: "Collect mission",
      status: "active",
    });
    const { runId } = await setupWorkflow(db, companyId, [{ id: stepId, type: "tool", toolNames: ["collect-service-source"] }]);
    await db.update(workflowRuns).set({ missionId }).where(eq(workflowRuns.id, runId));
    const requestId = `req-${randomUUID()}`;
    const [stepRun] = await db.insert(workflowStepRuns).values({
      workflowRunId: runId,
      stepId,
      status: "running",
      lastDispatchRequestId: requestId,
    }).returning();
    return { companyId, missionId, runId, stepId, stepRunId: stepRun!.id, requestId };
  }

  function httpMock() {
    return vi.fn(async () => ({
      status: 200 as const,
      body: { tool: "collect-service-source", source: "core" as const, data: { ok: true } },
    }));
  }

  async function executeCollect(world: Awaited<ReturnType<typeof seedCollectWorld>>, input: {
    targetUrl: string;
    fetchImpl: typeof fetch;
    executeHttp: ReturnType<typeof httpMock>;
  }) {
    return executeRemoteWorkflowTool({
      db,
      companyId: world.companyId,
      toolId: randomUUID(),
      toolName: "collect-service-source",
      parameters: { url: input.targetUrl },
      requestId: world.requestId,
      workflowRunId: world.runId,
      stepId: world.stepId,
      adapterType: "http",
      adapterConfig: { url: "https://collector.example/fetch", method: "POST" },
      remoteDeps: {
        fetchImpl: input.fetchImpl,
        executeHttp: input.executeHttp as unknown as typeof executeHttpWorkflowTool,
      },
    });
  }

  it("skips Gate B pre-validation entirely when the checkpoint flag is OFF", async () => {
    const world = await seedCollectWorld();
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    const executeHttp = httpMock();

    const result = await executeCollect(world, { targetUrl: "https://93.184.216.34/service", fetchImpl: fetchMock, executeHttp });

    expect(result?.status).toBe(200);
    expect(executeHttp).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchMock)).not.toHaveBeenCalled();
  });

  it("fails closed with checkpoint evidence for a 404 target when the canary flag is ON", async () => {
    const world = await seedCollectWorld();
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", world.missionId);
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    const executeHttp = httpMock();

    const result = await executeCollect(world, { targetUrl: "https://93.184.216.34/service", fetchImpl: fetchMock, executeHttp });
    const data = result?.body.data as Record<string, any>;
    const pause = data.checkpointPause as Record<string, any>;

    expect(result?.status).toBe(422);
    expect(result?.body.error).toContain("collect_url_precheck_failed");
    expect(data.reasonCode).toBe("collect_url_precheck_failed");
    expect(pause).toMatchObject({
      reasonCode: "collect_url_precheck_failed",
      requestedRunStatus: "checkpoint_paused",
      reviewGate: "A",
      inputField: "url",
    });
    expect(pause.precheck).toMatchObject({ ok: false, status: 404, method: "HEAD", reason: "http_status_404" });
    expect(pause.evidence.error.code).toBe("collect_url_precheck_failed");
    expect(pause.evidence.state).toMatchObject({
      companyId: world.companyId,
      missionId: world.missionId,
      workflowRunId: world.runId,
      workflowStepRunId: world.stepRunId,
      stepId: world.stepId,
    });
    expect(pause.evidence.evidenceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(executeHttp).not.toHaveBeenCalled();
    expect(vi.mocked(fetchMock)).toHaveBeenCalledTimes(1);
  });

  it("proceeds to the collector after a 200 target precheck when the canary flag is ON", async () => {
    const world = await seedCollectWorld();
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", world.missionId);
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
    const executeHttp = httpMock();

    const result = await executeCollect(world, { targetUrl: "https://93.184.216.34/service", fetchImpl: fetchMock, executeHttp });

    expect(result?.status).toBe(200);
    expect(vi.mocked(fetchMock)).toHaveBeenCalledTimes(1);
    expect(executeHttp).toHaveBeenCalledTimes(1);
  });

  async function createMissionTwice(companyId: string, ownerAgentId: string, idempotencyKey?: string) {
    const input = {
      companyId,
      ownerAgentId,
      title: "Idempotent mission",
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    };
    const svc = missionService(db);
    const first = await svc.create(input, { deferWorkingNote: true });
    const second = await svc.create(input, { deferWorkingNote: true });
    const rows = await db.select().from(missions).where(eq(missions.companyId, companyId));
    return { first, second, rows };
  }

  it("replays an active mission for the same idempotency key", async () => {
    const { companyId, ownerAgentId } = await seedCompany();
    const { first, second, rows } = await createMissionTwice(companyId, ownerAgentId, `warehouse-${randomUUID()}`);

    expect(second.id).toBe(first.id);
    expect(second.replayed).toBe(true);
    expect(rows).toHaveLength(1);
  });

  it("preserves normal multi-create behavior when idempotencyKey is omitted", async () => {
    const { companyId, ownerAgentId } = await seedCompany();
    const { first, second, rows } = await createMissionTwice(companyId, ownerAgentId);

    expect(second.id).not.toBe(first.id);
    expect(second.replayed).toBeUndefined();
    expect(rows).toHaveLength(2);
  });

  it("single-flights concurrent creates for the same idempotency key", async () => {
    const { companyId, ownerAgentId } = await seedCompany();
    const svc = missionService(db);
    const input = { companyId, ownerAgentId, title: "Concurrent mission", idempotencyKey: `warehouse-${randomUUID()}` };

    const results = await Promise.all([
      svc.create(input, { deferWorkingNote: true }),
      svc.create(input, { deferWorkingNote: true }),
    ]);
    const rows = await db.select().from(missions).where(eq(missions.companyId, companyId));

    expect(new Set(results.map((mission) => mission.id)).size).toBe(1);
    expect(results.filter((mission) => mission.replayed === true)).toHaveLength(1);
    expect(rows).toHaveLength(1);
  });

  it("allows a fresh mission for the same key after the prior mission is terminal", async () => {
    const { companyId, ownerAgentId } = await seedCompany();
    const key = `warehouse-${randomUUID()}`;
    const svc = missionService(db);
    const input = { companyId, ownerAgentId, title: "Terminal-capable mission", idempotencyKey: key };
    const first = await svc.create(input, { deferWorkingNote: true });
    await db.update(missions).set({ status: "cancelled", completedAt: new Date() }).where(eq(missions.id, first.id));

    const second = await svc.create(input, { deferWorkingNote: true });
    const third = await svc.create(input, { deferWorkingNote: true });
    const rows = await db.select().from(missions).where(eq(missions.companyId, companyId));

    expect(second.id).not.toBe(first.id);
    expect(second.replayed).toBeUndefined();
    expect(third.id).toBe(second.id);
    expect(third.replayed).toBe(true);
    expect(rows).toHaveLength(2);
  });
});
