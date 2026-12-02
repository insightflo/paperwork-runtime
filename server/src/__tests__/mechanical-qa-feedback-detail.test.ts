import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  createDb,
  issues,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import type { PredFacts } from "../services/workflow/control-flow/edge-condition.js";
import { applyBackEdgeReworkPass } from "../services/workflow/control-flow/loop-driver.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skip mechanical QA feedback detail tests: ${support.reason ?? "unsupported host"}`);
}

type Steps = Parameters<typeof applyBackEdgeReworkPass>[0]["steps"];

function mechanicalSteps(agentId: string): Steps {
  return [
    {
      id: "produce",
      name: "Produce service report",
      type: "agent",
      agentId,
      dependencies: [],
      conditionalDependencies: [
        { stepId: "qa-mech", when: "qa_request_changes" as const, isBackEdge: true, maxIterations: 2 },
      ],
    },
    {
      id: "qa-mech",
      name: "Mechanical QA gate",
      type: "tool",
      qaType: "action",
      agentId: "",
      toolNames: ["qa-content-gate"],
      dependencies: ["produce"],
    },
  ] as Steps;
}

function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

describeDb("mechanical QA feedback check details", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p045-feedback-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function renderFeedback(options: {
    errorSummary: string;
    toolData?: unknown;
  }): Promise<string> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const workflowId = randomUUID();
    const now = Date.now();
    const producerCompletedAt = new Date(now - 10 * 60_000);
    const qaCompletedAt = new Date(now - 5 * 60_000);
    const prefix = `P${companyId.replace(/-/g, "").slice(0, 7).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: `P045-${companyId.slice(0, 8)}`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const producerIssueId = (await db.insert(issues).values({
      companyId,
      title: "produce-service-report",
      description: "Produce the service onboarding report.",
      status: "done",
      completedAt: producerCompletedAt,
    }).returning({ id: issues.id }))[0]!.id;
    const steps = mechanicalSteps(agentId);
    await db.insert(workflowDefinitions).values({
      id: workflowId,
      companyId,
      name: "p045-mech-qa",
      stepsJson: steps,
    });
    await db.insert(workflowRuns).values({
      id: runId,
      companyId,
      workflowId,
      missionId: null,
      status: "running",
      triggeredBy: "test",
    });

    const requestId = `req-${randomUUID()}`;
    await db.insert(workflowStepRuns).values([
      {
        workflowRunId: runId,
        stepId: "produce",
        issueId: producerIssueId,
        status: "completed",
        iterationIndex: 0,
        completedAt: producerCompletedAt,
      },
      {
        workflowRunId: runId,
        stepId: "qa-mech",
        issueId: null,
        status: "failed",
        startedAt: producerCompletedAt,
        completedAt: qaCompletedAt,
        lastDispatchAttemptAt: producerCompletedAt,
        lastDispatchErrorAt: qaCompletedAt,
        lastDispatchErrorSummary: options.errorSummary,
        lastDispatchRequestId: requestId,
        metadata: {
          toolInvocation: {
            requestId,
            toolName: "qa-content-gate",
            args: {},
            dispatchedAt: producerCompletedAt.toISOString(),
            dispatchError: options.errorSummary,
          },
          toolResult: {
            requestId,
            success: false,
            error: options.errorSummary,
            ...(options.toolData === undefined ? {} : { data: options.toolData }),
          },
        },
      },
    ]);

    const stepRuns = await db.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.workflowRunId, runId));
    const predsByStepId = new Map<string, PredFacts>([
      ["produce", { status: "completed", isQaGate: false, verdict: null }],
      ["qa-mech", { status: "failed", isQaGate: true, verdict: "request_changes" }],
    ]);
    const result = await applyBackEdgeReworkPass({
      db,
      run: { id: runId, companyId, status: "running", missionId: null },
      steps,
      stepRuns,
      predsByStepId,
    });
    expect(result.reworkedCount).toBe(1);

    const producer = result.stepRuns.find((row) => row.stepId === "produce");
    const contract = readRecord(readRecord(producer?.metadata).workflowReworkContract);
    const feedbacks = contract.qaFeedbacks;
    expect(Array.isArray(feedbacks)).toBe(true);
    const feedback = (feedbacks as Array<{ feedback?: unknown }>)[0]?.feedback;
    expect(typeof feedback).toBe("string");
    return feedback as string;
  }

  function failingChecksLine(feedback: string): string {
    const line = feedback.split("\n").find((candidate) => candidate.startsWith("Failing checks: "));
    expect(line).toBeDefined();
    return line!;
  }

  it("renders only failing checks as id: detail without the old 200-char clamp", async () => {
    const feedback = await renderFeedback({
      errorSummary: "qa_artifact_verdict_failed",
      toolData: {
        checks: [
          { id: "alpha-spacing", ok: false, detail: `  first line\n${"alpha detail ".repeat(14)}` },
          { id: "passing-rule", ok: true, detail: "passing detail must not appear" },
          { id: "beta-links", ok: false, message: `beta message ${"b".repeat(130)}` },
          { id: "gamma-reason", ok: false, reason: "gamma reason" },
        ],
      },
    });

    expect(feedback).toContain("alpha-spacing: first line alpha detail");
    expect(feedback).toContain("beta-links: beta message");
    expect(feedback).toContain("gamma-reason: gamma reason");
    expect(feedback).not.toContain("passing-rule");
    expect(feedback).not.toContain("passing detail must not appear");
    expect(failingChecksLine(feedback).length).toBeGreaterThan(200);
  });

  it("falls back to tool checks failed when checks are missing, empty, malformed, or all passing", async () => {
    for (const toolData of [
      undefined,
      { checks: [] },
      { checks: "not-an-array" },
      { checks: [{ id: "passing-rule", ok: true, detail: "passes" }] },
    ]) {
      const feedback = await renderFeedback({
        errorSummary: "qa_artifact_verdict_failed",
        toolData,
      });
      expect(feedback).toContain("Failing checks: tool checks failed");
    }
  });

  it("preserves runtime check failure details from the whitelisted summary", async () => {
    const feedback = await renderFeedback({
      errorSummary: "qa_artifact_runtime_checks_failed:https-links insecure links: http://example.com/insecure",
    });
    expect(feedback).toContain(
      "Failing checks: https-links insecure links: http://example.com/insecure",
    );
  });

  it("caps at twelve checks and reports the omitted count", async () => {
    const feedback = await renderFeedback({
      errorSummary: "qa_artifact_verdict_failed",
      toolData: {
        checks: Array.from({ length: 14 }, (_, index) => ({
          id: `check-${index + 1}`,
          ok: false,
          detail: `detail-${index + 1}`,
        })),
      },
    });
    const line = failingChecksLine(feedback);
    expect(line).toContain("check-12: detail-12");
    expect(line).not.toContain("check-13: detail-13");
    expect(line).toContain("... (+2 more)");
  });

  it("caps very long details within the total character budget", async () => {
    const feedback = await renderFeedback({
      errorSummary: "qa_artifact_verdict_failed",
      toolData: {
        checks: [{ id: "long-detail", ok: false, detail: "x".repeat(1800) }],
      },
    });
    const rendered = failingChecksLine(feedback).slice("Failing checks: ".length);
    expect(rendered.length).toBeLessThanOrEqual(1500);
    expect(rendered.endsWith(" ...")).toBe(true);
  });
});
