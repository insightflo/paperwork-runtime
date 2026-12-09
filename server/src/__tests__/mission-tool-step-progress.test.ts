import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperwork/db";
import {
  extractMissionStepToolProgress,
  inferMissionWorkflowStepType,
  mapMissionWorkflowRunSteps,
} from "../services/missions/tool-step-progress.js";
import { missionService } from "../services/missions.js";
const loadDefinitionsMock = vi.hoisted(() => vi.fn());
vi.mock("../services/missions/workflow-run-definitions.js", () => ({
  loadMissionWorkflowRunDefinitions: loadDefinitionsMock,
}));
const bytes = (value: string | null | undefined) => Buffer.byteLength(value ?? "", "utf8");
function makeStepRun(input: {
  id?: string;
  stepId?: string;
  status?: string;
  retryCount?: number;
  completedAt?: string | null;
  metadata?: Record<string, unknown> | null;
} = {}) {
  return {
    id: input.id ?? "step-run-1",
    stepId: input.stepId ?? "step-1",
    issueId: null,
    status: input.status ?? "running",
    retryCount: input.retryCount ?? 0,
    metadata: input.metadata ?? null,
    startedAt: null,
    completedAt: input.completedAt ?? null,
    iterationIndex: 0,
  };
}
function project(metadata: Record<string, unknown> | null, input: {
  status?: string;
  retryCount?: number;
  toolNames?: string[];
} = {}) {
  const status = input.status ?? "running";
  return extractMissionStepToolProgress({
    stepType: "tool",
    status: status as never,
    toolNames: input.toolNames ?? ["fallback.tool"],
    stepRun: makeStepRun({ status, retryCount: input.retryCount, metadata }),
  });
}
function validJwt() {
  return [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ sub: "12345678901234567890" })).toString("base64url"),
    "signature12345678901234567890",
  ].join(".");
}
function mapSteps(definitionSteps: unknown[], stepRuns: unknown[] = []) {
  return mapMissionWorkflowRunSteps({
    definitionSteps: definitionSteps as never,
    stepRuns: stepRuns as never,
    stepIssueMap: new Map(),
    stepWorkProductsMap: new Map(),
    agentIdByName: new Map(),
  }).steps;
}
function deferredQuery() {
  let resolve!: (rows: unknown[]) => void;
  const promise = new Promise<unknown[]>((done) => { resolve = done; });
  const chain: Record<string, unknown> = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
  };
  return { chain, resolve };
}
async function flushQueries() {
  for (let index = 0; index < 8; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}
describe("mission tool step progress projection", () => {
  beforeEach(() => {
    loadDefinitionsMock.mockReset();
  });

  it("redacts nested authorization headers before serializing args", () => {
    const secret = "nested-secret-token";
    const result = project({ toolInvocation: { toolName: "http", args: {
      url: "https://example.test", headers: { Authorization: `Bearer ${secret}` },
    } } });
    expect(result?.argsPreview).not.toContain(secret);
    expect(result?.argsPreview?.toLowerCase()).toContain("redacted");
  });

  it("redacts genuine JWTs inside argument arrays", () => {
    const jwt = validJwt();
    const result = project({ toolInvocation: { toolName: "http", args: { args: [jwt, "keep-me"] } } });
    expect(result?.argsPreview).not.toContain(jwt);
    expect(result?.argsPreview).toContain("keep-me");
  });

  it("redacts a secret crossing the truncation boundary before capping bytes", () => {
    const secret = "boundary-token-123456";
    const args = `${"x".repeat(2030)} Bearer ${secret}`;
    const result = project({ toolInvocation: { toolName: "shell", args } });
    expect(result?.argsPreview).not.toContain(secret);
    expect(bytes(result?.argsPreview)).toBeLessThanOrEqual(2048);
  });

  it("caps large base64 output and keeps UTF-8 truncation valid", () => {
    const blob = Buffer.alloc(6000, 1).toString("base64");
    const base64Result = project({ toolResult: { success: true, data: { blob } } });
    expect(bytes(base64Result?.outputPreview)).toBeLessThanOrEqual(4096);
    expect(base64Result?.outputPreview).toContain("...[truncated]");
    const unicodeResult = project({ toolResult: { success: true, data: "🙂".repeat(1500) } });
    expect(bytes(unicodeResult?.outputPreview)).toBeLessThanOrEqual(4096);
    expect(unicodeResult?.outputPreview).not.toContain("�");
  });

  it("redacts object and string tool errors through the same pipeline", () => {
    const objectSecret = "object-error-secret";
    const objectResult = project({ toolResult: { success: false, error: {
      message: "failed", authorization: objectSecret,
    } } });
    expect(objectResult?.error).not.toContain(objectSecret);
    expect(objectResult?.error?.toLowerCase()).toContain("redacted");
    const stringResult = project({ toolResult: { success: false, error: "Authorization: Bearer string-error-secret" } });
    expect(stringResult?.error).not.toContain("string-error-secret");
  });

  it("redacts the current user's home directory in artifact paths", () => {
    const home = os.homedir();
    const result = project({ toolResult: { success: true, artifactPath: `${home}/out/report.md` } });
    expect(result?.artifactPath).not.toContain(home);
    expect(result?.artifactPath).toContain("/out/report.md");
    expect(bytes(result?.artifactPath)).toBeLessThanOrEqual(512);
  });

  it("handles null and partial metadata while preserving retry count precedence", () => {
    const empty = project(null, { status: "pending" });
    expect(empty).toMatchObject({
      toolName: "fallback.tool", phase: "pending", queueStatus: null, retryCount: 0,
      success: null, argsPreview: null, outputPreview: null, error: null, artifactPath: null,
    });
    const partial = project({ toolInvocation: { toolName: "partial.tool" } });
    expect(partial).toMatchObject({ toolName: "partial.tool", phase: "running", queueStatus: null });
    const retried = project({ toolQueue: { status: "claimed", retryCount: 9 } }, { retryCount: 4 });
    expect(retried?.retryCount).toBe(4);
  });

  it("extracts queue, invocation, result, and timestamp fields", () => {
    const result = project({
      toolInvocation: { toolName: "invoke.tool", requestId: "req-1", args: { ok: true } },
      toolQueue: {
        status: "settled", queuedAt: "2026-01-01T00:00:00.000Z", claimedAt: "2026-01-01T00:00:01.000Z",
        settledAt: "2026-01-01T00:00:02.000Z", heartbeatRunId: "heartbeat-1",
      },
      toolResult: { success: true, completedAt: "2026-01-01T00:00:03.000Z", data: { answer: 1 } },
    });
    expect(result).toMatchObject({
      toolName: "invoke.tool", phase: "completed", queueStatus: "settled", requestId: "req-1",
      queuedAt: "2026-01-01T00:00:00.000Z", claimedAt: "2026-01-01T00:00:01.000Z",
      settledAt: "2026-01-01T00:00:02.000Z", completedAt: "2026-01-01T00:00:03.000Z",
      heartbeatRunId: "heartbeat-1", success: true,
    });
  });

  it("applies the documented phase precedence matrix", () => {
    const cases: Array<[string, boolean | undefined, string | undefined, string]> = [
      ["completed", false, "queued", "completed"],
      ["failed", true, "claimed", "failed"],
      ["skipped", true, "claimed", "skipped"],
      ["running", true, "queued", "completed"],
      ["running", false, "claimed", "failed"],
      ["running", undefined, "claimed", "claimed"],
      ["running", undefined, "queued", "queued"],
      ["running", undefined, undefined, "running"],
      ["pending", undefined, undefined, "pending"],
    ];
    for (const [status, success, queueStatus, expected] of cases) {
      const metadata: Record<string, unknown> = {};
      if (success !== undefined) metadata.toolResult = { success };
      if (queueStatus) metadata.toolQueue = { status: queueStatus };
      expect(project(metadata, { status })?.phase, `${status}/${success}/${queueStatus}`).toBe(expected);
    }
  });

  it("returns undefined for non-tool steps", () => {
    expect(extractMissionStepToolProgress({
      stepType: "agent", status: "running", toolNames: ["fallback.tool"],
      stepRun: makeStepRun({ metadata: { toolInvocation: { toolName: "x" } } }),
    })).toBeUndefined();
  });

  it("matches the engine issue-less tool-step predicate, including agentName and explicit type", () => {
    expect(inferMissionWorkflowStepType({ agentId: "", agentName: "Missing Agent", toolNames: ["lookup"] })).toBe("agent");
    expect(inferMissionWorkflowStepType({ agentId: "", toolNames: ["lookup"] })).toBe("tool");
    expect(inferMissionWorkflowStepType({ type: "agent", agentId: "", toolNames: ["lookup"] })).toBe("agent");
    expect(inferMissionWorkflowStepType({ type: "tool", agentId: "agent-1", agentName: "Named", toolNames: [] })).toBe("tool");
  });

  it("maps inferred definition steps and orphan step-run types", () => {
    const definitionSteps = [
      { id: "named", name: "Named", agentId: "", agentName: "Missing Agent", dependencies: [], toolNames: ["lookup"] },
      { id: "plain-tool", name: "Plain tool", agentId: "", dependencies: [], toolNames: ["lookup"] },
    ];
    const mapped = mapSteps(definitionSteps);
    expect(mapped.map((step) => step.type)).toEqual(["agent", "tool"]);
    const orphans = mapSteps([], [
      makeStepRun({ id: "orphan-tool", stepId: "orphan-tool", metadata: { toolInvocation: { toolName: "orphan.tool" } } }),
      makeStepRun({ id: "orphan-agent", stepId: "orphan-agent", metadata: null }),
    ]);
    const orphanTool = orphans.find((step) => step.stepId === "orphan-tool");
    const orphanAgent = orphans.find((step) => step.stepId === "orphan-agent");
    expect(orphanTool).toMatchObject({ type: "tool", toolProgress: expect.objectContaining({ toolName: "orphan.tool" }) });
    expect(orphanAgent?.type).toBe("agent");
    expect(orphanAgent?.toolProgress).toBeUndefined();
  });

  it("keeps plugin-backed explicit tool steps free of toolProgress when no step metadata exists", async () => {
    const companyId = "00000000-0000-4000-8000-000000000101";
    const missionId = "00000000-0000-4000-8000-000000000102";
    const queries: Array<ReturnType<typeof deferredQuery>> = [];
    const db = { select: vi.fn(() => {
      const query = deferredQuery();
      queries.push(query);
      return query.chain;
    }) } as unknown as Db;
    loadDefinitionsMock.mockResolvedValue([]);
    const pending = missionService(db).listWorkflowRuns(missionId);
    queries[0]?.resolve([{ id: missionId, companyId }]);
    await flushQueries();
    queries[1]?.resolve([]);
    queries[2]?.resolve([{
      id: "plugin-run-1", status: "running", createdAt: new Date("2026-01-01T00:00:00Z"),
      data: { companyId, missionId, workflowId: "plugin-workflow-1", status: "running", triggerSource: "plugin" },
    }]);
    await flushQueries();
    queries[3]?.resolve([{
      id: "plugin-workflow-1",
      data: { name: "Plugin workflow", steps: [{ id: "tool", name: "Plugin tool", type: "tool", dependencies: [], toolNames: ["echo"] }] },
    }]);
    queries[4]?.resolve([]);
    const result = await pending;
    expect(result[0]?.steps[0]).toMatchObject({ stepId: "tool", type: "tool" });
    expect(result[0]?.steps[0]?.toolProgress).toBeUndefined();
  });
});
