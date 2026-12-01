import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, issues, missions, operatorDecisions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { executeHttpWorkflowTool } from "../services/workflow/http-tool-adapter.js";
import { readCollectTargetNotFound } from "../services/workflow/collect-target-fallback.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { setupWorkflow } from "./helpers/workflow-step-retry-fixtures.js";
import { completeWorkflowToolStepFromResult } from "../services/workflow/dag-engine.js";
import { emitTerminalMissionHumanOperatorReport } from "../services/missions/terminal-mission-human-operator-alert.js";

const adapterConfig = {
  url: "https://collector.example/fetch", method: "POST", allowInsecureUrl: true,
  auth: { type: "header", headerName: "X-Test", secretId: "secret", version: "latest" },
  response: { resultField: "result" }, timeoutMs: 5_000,
};
const input = (parameters: unknown) => ({
  companyId: "company", toolName: "scrapling-dynamic-fetch", parameters, requestId: "req", adapterConfig,
});
const remote404 = (url: string) => new Response(JSON.stringify({
  error: "target fetch failed", message: "target returned HTTP 404", targetStatus: 404, url,
}), { status: 424 });
const remoteOk = (url: string) => new Response(JSON.stringify({ result: { ok: true, url } }), { status: 200 });
const contract = {
  schemaVersion: 1, inputField: "url", userSupplied: true, userCorrectable: false,
  fallbacks: [{ kind: "alternate_host", host: "mirror.example" }],
};

describe("collection target 404 self-healing", () => {
  it("uses a deterministic fallback after a target 404 and does not fail the step", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      calls.push(String(JSON.parse(String(init?.body)).url));
      return calls.length === 1 ? remote404(calls[0]!) : remoteOk(calls[0]!);
    }) as unknown as typeof fetch;
    const result = await executeHttpWorkflowTool(input({ url: "https://dead.example/a", collectionTarget: contract }), {
      fetchImpl, resolveSecretValue: async () => "token",
    });
    expect(result.status).toBe(200);
    expect(calls).toEqual(["https://dead.example/a", "https://mirror.example/a"]);
    expect(result.body.error).toBeUndefined();
  });

  it("records typed collect_target_not_found with alternatives after fallback and one retry all hit 404", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => remote404(String(JSON.parse(String(init?.body)).url))) as unknown as typeof fetch;
    const result = await executeHttpWorkflowTool(input({ url: "https://dead.example/a", collectionTarget: contract }), {
      fetchImpl, resolveSecretValue: async () => "token",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const typed = readCollectTargetNotFound(result.body.data);
    expect(typed).toMatchObject({ type: "collect_target_not_found", inputField: "url", userSupplied: true, userCorrectable: false });
    expect(typed?.attemptedAlternatives.map((item) => item.url)).toEqual([
      "https://dead.example/a", "https://mirror.example/a", "https://dead.example/a",
    ]);
    expect(result.body.error).toContain("collect_target_not_found");
    expect(result.body.error).toContain("url");
  });

  it("leaves a non-404 collection failure unchanged", async () => {
    const response = new Response(JSON.stringify({ error: "target fetch failed", targetStatus: 503, url: "https://dead.example/a" }), { status: 424 });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;
    const result = await executeHttpWorkflowTool(input({ url: "https://dead.example/a", collectionTarget: contract }), {
      fetchImpl, resolveSecretValue: async () => "token",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.body.data).toBeUndefined();
    expect(result.body.error).toContain("503");
  });

  it("marks a user-correctable target in typed data", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => remote404(String(JSON.parse(String(init?.body)).url))) as unknown as typeof fetch;
    const result = await executeHttpWorkflowTool(input({
      url: "https://dead.example/a",
      collectionTarget: { schemaVersion: 1, inputField: "url", userSupplied: true, userCorrectable: true, fallbacks: [] },
    }), { fetchImpl, resolveSecretValue: async () => "token" });
    expect(readCollectTargetNotFound(result.body.data)).toMatchObject({ userCorrectable: true, inputField: "url" });
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip collect target settlement tests: ${support.reason ?? "unsupported"}`);

describeEP("collection target not-found settlement", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("collect-target-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function fixture(userCorrectable: boolean) {
    const companyId = randomUUID(), ownerAgentId = randomUUID(), missionId = randomUUID();
    const sourceIssueId = randomUUID(), ownerActionId = randomUUID(), heartbeatRunId = randomUUID(), stepId = `collect-${randomUUID().slice(0, 6)}`;
    await db.insert(companies).values({ id: companyId, name: "CollectCo", status: "active", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "Collect", status: "active" });
    const { runId } = await setupWorkflow(db, companyId, [{ id: stepId, type: "tool", toolNames: ["scrapling-dynamic-fetch"], onFailure: "fail" }]);
    await db.update(workflowRuns).set({ missionId }).where(eq(workflowRuns.id, runId));
    await db.insert(issues).values([
      { id: sourceIssueId, companyId, missionId, title: "Source collect", status: "blocked",
        assigneeAgentId: ownerAgentId, originKind: "workflow_execution" },
      { id: ownerActionId, companyId, missionId, title: "[Unblock] collect", status: "blocked",
        assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_unblock", originId: sourceIssueId },
    ]);
    await db.insert(heartbeatRuns).values({
      id: heartbeatRunId, companyId, agentId: ownerAgentId, issueId: ownerActionId, status: "failed",
      startedAt: new Date(), finishedAt: new Date(),
    });
    const requestId = `req-${randomUUID()}`;
    const [stepRun] = await db.insert(workflowStepRuns).values({
      workflowRunId: runId, stepId, status: "running", lastDispatchRequestId: requestId, startedAt: new Date(),
    }).returning();
    const typed = { collectTargetNotFound: {
      type: "collect_target_not_found", inputField: "url", primaryUrl: "https://dead.example/a",
      userSupplied: true, userCorrectable,
      attemptedAlternatives: [
        { kind: "primary", url: "https://dead.example/a", status: 404 },
        ...(userCorrectable ? [{ kind: "alternate_host", url: "https://mirror.example/a", status: 404 }] : []),
        { kind: "primary_retry", url: "https://dead.example/a", status: 404 },
      ],
    } };
    await completeWorkflowToolStepFromResult(db, {
      companyId, stepRunId: stepRun!.id, success: false, requestId, error: "remote 404 [collect_target_not_found inputField=url]", data: typed,
    });
    const read = async () => ({
      mission: (await db.select().from(missions).where(eq(missions.id, missionId)))[0]!,
      events: await db.select().from(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.workflowStepRunId, stepRun!.id), eq(workflowTransitionEvents.eventType, "collect_target_not_found"))),
      cards: await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId)),
      failedStep: (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRun!.id)))[0]!,
    });
    const emitTerminal = () => emitTerminalMissionHumanOperatorReport(db, {
      expectedCompanyId: companyId, expectedMissionId: missionId,
      issue: { id: ownerActionId, companyId, missionId, originKind: "mission_main_executor_unblock", originId: sourceIssueId, title: "[Unblock] collect", identifier: "T-collect" },
      missionTitle: "Collect", sourceIssueIdentifier: null, workflowRunId: runId,
      failedRuns: [{ id: heartbeatRunId, status: "failed", errorCode: null }],
    });
    return { read, emitTerminal };
  }

  it("self-cancels a non-correctable target, records typed alternatives, and emits no terminal card", async () => {
    const result = await fixture(false);
    const before = await result.read();
    expect(before.mission.status).toBe("cancelled");
    expect(before.events).toHaveLength(1);
    expect(before.events[0]).toMatchObject({ decision: "self_cancel", reasonCode: "collect_target_not_found" });
    expect(before.cards).toHaveLength(0);
    expect(before.failedStep.status).toBe("failed");
    await expect(result.emitTerminal()).resolves.toMatchObject({ emitted: false, reason: "collect_target_not_found_self_cancelled" });
    expect((await result.read()).cards).toHaveLength(0);
  });

  it("keeps a user-correctable target actionable and emits one card carrying field plus alternatives", async () => {
    const result = await fixture(true);
    const before = await result.read();
    expect(before.mission.status).toBe("active");
    expect(before.events).toHaveLength(1);
    expect(before.events[0]).toMatchObject({ decision: "user_correctable", reasonCode: "collect_target_not_found" });
    expect(before.cards).toHaveLength(0);
    const emitted = await result.emitTerminal();
    expect(emitted).toMatchObject({ emitted: true, card: { ensured: true } });
    const after = await result.read();
    expect(after.cards).toHaveLength(1);
    const cardJson = JSON.stringify(after.cards[0]!.definition);
    expect(cardJson).toContain("inputField=url");
    expect(cardJson).toContain("alternate_host:https://mirror.example/a");
  });
});
