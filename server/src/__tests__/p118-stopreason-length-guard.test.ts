import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  companies,
  companySecrets,
  companySecretVersions,
  companySkills,
  costEvents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperwork/db";
import { execute as executePiLocal } from "@paperwork/adapter-pi-local/server";
import { resetPiModelsCacheForTests } from "../../../packages/adapters/pi-local/src/server/models.js";
import { evaluateRunAutoCompleteEligibility } from "../services/heartbeat-auto-complete-guard.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const adapterMode = vi.hoisted(() => ({
  handler: null as null | ((ctx: Parameters<typeof executePiLocal>[0]) => ReturnType<typeof executePiLocal>),
}));

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({
    supportsLocalAgentJwt: false,
    execute: (ctx: Parameters<typeof executePiLocal>[0]) =>
      adapterMode.handler ? adapterMode.handler(ctx) : executePiLocal(ctx),
  })),
  runningProcesses: new Map(),
}));

import { heartbeatService } from "../services/heartbeat.js";

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedSupport.supported ? describe : describe.skip;

async function writeTruncatedPiCommand(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
if (process.argv.includes("--list-models")) {
  process.stdout.write("provider  model\\nopenai    gpt-4.1-mini\\n");
  process.exit(0);
}
let buf = "", started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const nl = buf.indexOf("\\n");
  if (started || nl < 0) return;
  started = true;
  const prompt = JSON.parse(buf.slice(0, nl));
  process.stdout.write(JSON.stringify({ type: "response", id: prompt.id, command: "prompt", success: true }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "turn_end",
    message: {
      role: "assistant",
      stopReason: "length",
      content: [{ type: "thinking", thinking: "pondering" }, { type: "text", text: "-" }],
      usage: { input: 12187, output: 16384, cacheRead: 0, cost: { total: 0.05 } },
    },
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_end", willRetry: false }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
});
process.stdin.on("end", () => process.exit(0));
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

async function waitForRunTerminal(heartbeat: ReturnType<typeof heartbeatService>, runId: string) {
  for (let i = 0; i < 60; i += 1) {
    const run = await heartbeat.getRun(runId);
    if (run && ["succeeded", "failed", "timed_out", "cancelled"].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for heartbeat run ${runId}`);
}

async function waitForIssueSettled(
  db: ReturnType<typeof createDb>,
  issueId: string,
  agentId: string,
) {
  for (let i = 0; i < 80; i += 1) {
    const [issue, agent] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null),
      db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null),
    ]);
    if (issue && issue.executionRunId === null && issue.checkoutRunId === null && agent && agent.status !== "running") {
      return { issue, agent };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for issue ${issueId} and agent ${agentId} to settle`);
}

describe("evaluateRunAutoCompleteEligibility", () => {
  it("blocks truncated and empty no-op runs while allowing legitimate or legacy runs", () => {
    expect(evaluateRunAutoCompleteEligibility({ status: "succeeded", resultJson: { stopReason: "length" } }))
      .toEqual({ allowed: false, reason: "truncated_output_length" });
    expect(evaluateRunAutoCompleteEligibility({ status: "succeeded", resultJson: { stop_reason: "max_tokens" } }))
      .toEqual({ allowed: false, reason: "truncated_output_length" });
    expect(evaluateRunAutoCompleteEligibility({ status: "succeeded", resultJson: { stopReason: "", stop_reason: "max_tokens" } }))
      .toEqual({ allowed: false, reason: "truncated_output_length" });
    expect(evaluateRunAutoCompleteEligibility({ status: "succeeded", resultJson: { truncated: true } }))
      .toEqual({ allowed: false, reason: "truncated_output_length" });
    expect(evaluateRunAutoCompleteEligibility({ status: "succeeded", errorCode: "output_length_exceeded" }))
      .toEqual({ allowed: false, reason: "truncated_output_length" });
    expect(evaluateRunAutoCompleteEligibility({ status: "succeeded", resultJson: { toolCallCount: 0, summary: "-" } }))
      .toEqual({ allowed: false, reason: "empty_noop_run" });
    expect(evaluateRunAutoCompleteEligibility({
      status: "succeeded",
      resultJson: { toolCallCount: 0, summary: "Reviewed and confirmed no code change needed" },
    })).toEqual({ allowed: true });
    expect(evaluateRunAutoCompleteEligibility({ status: "succeeded", resultJson: null }))
      .toEqual({ allowed: true });
    expect(evaluateRunAutoCompleteEligibility({ status: "succeeded", resultJson: { stopReason: "stop", toolCallCount: 3 } }))
      .toEqual({ allowed: true });
  });
});

describeEmbedded("P1-18 stopReason=length runtime auto-complete guard", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let pendingSettlement: { issueId: string; agentId: string } | null = null;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p118-guard-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    if (pendingSettlement) {
      const target = pendingSettlement;
      pendingSettlement = null;
      await waitForIssueSettled(db, target.issueId, target.agentId).catch(() => undefined);
    }
    adapterMode.handler = null;
    resetPiModelsCacheForTests();
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    await db.delete(costEvents);
    await db.delete(activityLog);
    await db.delete(agentTaskSessions);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(companySkills);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCheckedOutIssue(adapterConfig: Record<string, unknown>) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Paperclip P1-18", issuePrefix: `P${companyId.slice(0, 5)}`, requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Pi Worker", role: "coder", status: "active",
      adapterType: "pi_local", adapterConfig, runtimeConfig: {}, permissions: {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, identifier: "P118-1", title: "Guard truncated runs",
      status: "in_progress", assigneeAgentId: agentId, originKind: "manual",
    });
    return { companyId, agentId, issueId };
  }

  it("fails real pi_local stopReason=length runs with output_length_exceeded, preserves usage/cost, and avoids done", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "p118-pi-length-"));
    tempDirs.push(root);
    const cwd = path.join(root, "ws"), home = path.join(root, "home"), command = path.join(root, "pi");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await writeTruncatedPiCommand(command);

    const { agentId, issueId } = await seedCheckedOutIssue({
      command, cwd, model: "openai/gpt-4.1-mini", env: { HOME: home },
    });
    adapterMode.handler = async (ctx) => {
      await db.update(issues).set({ checkoutRunId: ctx.runId, executionRunId: ctx.runId }).where(eq(issues.id, issueId));
      return executePiLocal(ctx);
    };

    const heartbeat = heartbeatService(db);
    pendingSettlement = { issueId, agentId };
    const run = await heartbeat.invoke(agentId, "on_demand", { taskKey: `issue:${issueId}`, issueId }, "manual", { actorType: "system", actorId: "test" });
    const finalized = await waitForRunTerminal(heartbeat, run!.id);
    const { issue } = await waitForIssueSettled(db, issueId, agentId);
    pendingSettlement = null;

    expect(finalized.status).toBe("failed");
    expect(finalized.errorCode).toBe("output_length_exceeded");
    expect(finalized.usageJson).toMatchObject({ inputTokens: 12187, outputTokens: 16384 });

    const costs = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, run!.id));
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({ inputTokens: 12187, outputTokens: 16384, costCents: 5 });

    expect(issue.status).not.toBe("done");
    expect(issue.executionRunId).toBeNull();

    const activities = await db.select().from(activityLog).where(eq(activityLog.runId, run!.id));
    expect(activities.some((a) => a.action === "issue.run_succeeded_auto_completed")).toBe(false);
  });

  it("blocks auto-complete defense-in-depth when a succeeded run carries truncated metadata and releases locks", async () => {
    const { agentId, issueId } = await seedCheckedOutIssue({});
    adapterMode.handler = async (ctx) => {
      await db.update(issues).set({ checkoutRunId: ctx.runId, executionRunId: ctx.runId }).where(eq(issues.id, issueId));
      return {
        exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 },
        provider: "openai", model: "openai/gpt-4.1-mini",
        resultJson: { truncated: true, stopReason: "length", toolCallCount: 0 },
      };
    };

    const heartbeat = heartbeatService(db);
    pendingSettlement = { issueId, agentId };
    const run = await heartbeat.invoke(agentId, "on_demand", { taskKey: `issue:${issueId}`, issueId }, "manual", { actorType: "system", actorId: "test" });
    const finalized = await waitForRunTerminal(heartbeat, run!.id);
    const { issue } = await waitForIssueSettled(db, issueId, agentId);
    pendingSettlement = null;
    expect(finalized.status).toBe("succeeded");

    expect(issue.status).toBe("in_progress");
    expect(issue.executionRunId).toBeNull();
    expect(issue.checkoutRunId).toBeNull();

    const activities = await db.select().from(activityLog).where(eq(activityLog.runId, run!.id));
    expect(activities.some((a) => a.action === "issue.run_succeeded_auto_completed")).toBe(false);
    expect(activities).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "issue.auto_complete_blocked_incomplete_run",
        entityId: issueId,
        details: expect.objectContaining({ reason: "truncated_output_length", previousStatus: "in_progress", nextStatus: "in_progress" }),
      }),
    ]));
  });
});
