import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPaperclipRuntimeBrief } from "@paperwork/adapter-utils";
import { buildPaperclipEnv } from "@paperwork/adapter-utils/paperclip-env";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperwork/db";
import { buildWorkflowApiCloseoutLines } from "../services/workflow/dag-contract-description.js";
import { submitWorkflowVerdict } from "../services/workflow/agent-api.js";
import { executeStepCloseoutTool } from "../services/workflow/step-closeout-tool.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// [S6-2a verdict closeout guidance] QA 스텝이 공식 판정(verdict)을 step-closeout 로 대신하지
//   않도록 runtime brief / DAG 지침 / QA cap 계약이 정확히 하나의 주소 형태
//   ($PAPERCLIP_API_BASE_URL/issues/<id>/workflow/verdict, base 는 항상 /api 로 끝남)를
//   알려주는지 검증한다. 카드에 verdict 가 필수가 아니면 기존 문장은 바이트 그대로 유지되어야 한다.

const BASE_CLOSEOUT_LINE =
  "Atomic closeout: call the step-closeout tool once with {issueId, status, comment, artifactPaths}; do not use separate artifact/comment/completion curl calls.";

const QA_VERDICT_CARD = {
  requiredOutputs: {
    verdict: {
      required: true,
      ledger: "workflow_validation_verdict",
      allowed: ["PASS", "REQUEST_CHANGES", "INSUFFICIENT_EVIDENCE"],
    },
  },
  workflow: { stepId: "qa-validate", runId: "run-1", dependencyStepIds: [] },
};

const PRODUCER_CARD = {
  requiredOutputs: {
    workProduct: { required: true, outputDir: "/runs/out/report" },
    verdict: { required: false, ledger: null, allowed: [] },
  },
  workflow: { stepId: "produce", runId: "run-1", dependencyStepIds: [] },
};

const STEP_CLOSEOUT_TOOL_CONTRACT = {
  workflowRunId: "run-1",
  workflowId: "wf-1",
  stepId: "qa-validate",
  stepName: "Validate and close out",
  toolNames: ["step-closeout"],
  toolArgs: { issueId: "issue-qa-1", status: "done", comment: "QA complete", artifactPaths: [] },
  tools: [{ name: "step-closeout", inputSchema: { type: "object", properties: {} } }],
};

const RUN_TOOL_CONTRACT_WITH_STEP_CLOSEOUT = {
  version: 1,
  sourceKind: "workflow_step",
  issueId: "issue-qa-1",
  workflowRunId: "run-1",
  workflowId: "wf-1",
  stepId: "qa-validate",
  stepName: "Validate and close out",
  toolNames: ["step-closeout"],
  toolArgs: { issueId: "issue-qa-1", status: "done", comment: "QA complete", artifactPaths: [] },
  tools: [{ name: "step-closeout", inputSchema: { type: "object", properties: {} } }],
};

// 레거시(구) 툴 컨트랙트 형태 — issueId 필드가 없다.
const LEGACY_TOOL_CONTRACT_WITHOUT_ISSUE_ID = {
  workflowRunId: "run-1",
  workflowId: "wf-1",
  stepId: "qa-validate",
  stepName: "Validate and close out",
  toolNames: ["step-closeout"],
  toolArgs: { status: "done", comment: "QA complete", artifactPaths: [] },
  tools: [{ name: "step-closeout", inputSchema: { type: "object", properties: {} } }],
};

function buildVerdictRequiredBrief() {
  return buildPaperclipRuntimeBrief({
    paperclipStepInputManifest: {
      version: 1,
      taskKey: "issue:issue-qa-1",
      issueId: "issue-qa-1",
      projectId: null,
      allowedContextKeys: ["paperclipRunToolContract"],
      guardrails: { broadScanAllowed: false },
      inputs: {},
    },
    issueId: "issue-qa-1",
    paperclipIssueExecutionCard: QA_VERDICT_CARD,
    paperclipRunToolContract: RUN_TOOL_CONTRACT_WITH_STEP_CLOSEOUT,
  });
}

// 지원되는 모든 PAPERCLIP_API_URL 설정 형태 (끝 /api 유무·슬래시 유무).
const API_URL_FORMS = [
  "http://localhost:4100",
  "http://localhost:4100/",
  "http://localhost:4100/api",
  "http://localhost:4100/api/",
] as const;

function countApiSegments(value: string): number {
  return value.split("/api").length - 1;
}

describe("verdict closeout guidance (S6-2a)", () => {
  it("tells a verdict-required QA step to post the official verdict before step-closeout", () => {
    const brief = buildVerdictRequiredBrief();

    // A: 판정 먼저 — 전체 주소(실제 이슈 id) + base 는 이미 /api 로 끝남.
    expect(brief).toContain("Official verdict first: POST $PAPERCLIP_API_BASE_URL/issues/issue-qa-1/workflow/verdict");
    expect(brief).toContain("the base already ends in /api");
    expect(brief).toContain("do not add another /api");
    // A: step-closeout 코멘트/마지막 답변 줄은 공식 판정이 아니다.
    expect(brief).toContain(
      "A verdict in a step-closeout comment or in the last line of your answer is not an official verdict, even if another instruction of this step says so.",
    );
    // A: 404 는 주소 조합 오류 — 단 한 번 교정, 판정 주소에만 적용.
    expect(brief).toContain("A 404 on this verdict address means the address was built wrongly — correct it once");
    expect(brief).toContain("this applies to the verdict address only");
    // 바인딩 추가: 교정 후에도 실패하면 step-closeout 금지, blocked 보고.
    expect(brief).toContain(
      "If the corrected address still fails, do not close this step with step-closeout; report the step as blocked with the exact error.",
    );
    // A: 그다음 step-closeout 은 오늘의 문장 그대로.
    expect(brief).toContain(BASE_CLOSEOUT_LINE);
    // A: 순서 — 판정 지시가 step-closeout 지시보다 앞선다.
    expect(brief.indexOf("Official verdict first:")).toBeGreaterThanOrEqual(0);
    expect(brief.indexOf("Official verdict first:")).toBeLessThan(brief.indexOf(BASE_CLOSEOUT_LINE));
  });

  it("falls back to the context issue id and then the {issueId} token for the verdict address", () => {
    const withContextIssueId = buildPaperclipRuntimeBrief({
      issueId: "issue-from-context",
      paperclipIssueExecutionCard: QA_VERDICT_CARD,
      paperclipWorkflowStepToolContract: LEGACY_TOOL_CONTRACT_WITHOUT_ISSUE_ID,
    });
    expect(withContextIssueId).toContain("$PAPERCLIP_API_BASE_URL/issues/issue-from-context/workflow/verdict");

    const withoutIssueId = buildPaperclipRuntimeBrief({
      paperclipIssueExecutionCard: QA_VERDICT_CARD,
      paperclipWorkflowStepToolContract: LEGACY_TOOL_CONTRACT_WITHOUT_ISSUE_ID,
    });
    expect(withoutIssueId).toContain("$PAPERCLIP_API_BASE_URL/issues/{issueId}/workflow/verdict");
    expect(withoutIssueId).not.toContain("/issues/null/");
    expect(withoutIssueId).not.toContain("/issues/undefined/");
  });

  it("keeps the closeout text byte for byte when no verdict is required or no card exists", () => {
    // B: base 의 tool-call contract 섹션 전체(바이트 단위) — verdict 미필요/카드 없음 때 그대로.
    // joinPromptSections 는 각 줄을 trim 하고 "\n" 로 결합한다.
    const expectedToolContractSection = [
      "Workflow tool-call contract:",
      "Step: Validate and close out",
      "Allowed workflow tools: step-closeout",
      "- Tool: step-closeout",
      'Parameter schema: {"type":"object","properties":{}}',
      BASE_CLOSEOUT_LINE,
      'Workflow step args: {"issueId":"issue-qa-1","status":"done","comment":"QA complete","artifactPaths":[]}',
      'Effective HTTP parameters: {"issueId":"issue-qa-1","status":"done","comment":"QA complete","artifactPaths":[]}',
      "Use these as HTTP `parameters` unless the assigned issue explicitly overrides them.",
      'Agent HTTP invocation: POST $PAPERCLIP_API_BASE_URL/plugins/tools/execute; Authorization: Bearer $PAPERCLIP_API_KEY; JSON {"tool":"step-closeout","parameters":{"issueId":"issue-qa-1","status":"done","comment":"QA complete","artifactPaths":[]},"runContext":{"agentId":"$PAPERCLIP_AGENT_ID","runId":"$PAPERCLIP_RUN_ID","companyId":"$PAPERCLIP_COMPANY_ID"}}.',
    ].join("\n");

    const producerBrief = buildPaperclipRuntimeBrief({
      issueId: "issue-producer-1",
      paperclipIssueExecutionCard: PRODUCER_CARD,
      paperclipWorkflowStepToolContract: STEP_CLOSEOUT_TOOL_CONTRACT,
    });
    expect(producerBrief).toContain(expectedToolContractSection);
    expect(producerBrief.split("\n").filter((line) => line.startsWith("Atomic closeout:"))).toEqual([BASE_CLOSEOUT_LINE]);
    expect(producerBrief).not.toContain("Official verdict first");

    const noCardBrief = buildPaperclipRuntimeBrief({
      issueId: "issue-producer-1",
      paperclipWorkflowStepToolContract: STEP_CLOSEOUT_TOOL_CONTRACT,
    });
    expect(noCardBrief).toContain(expectedToolContractSection);
    expect(noCardBrief.split("\n").filter((line) => line.startsWith("Atomic closeout:"))).toEqual([BASE_CLOSEOUT_LINE]);
    expect(noCardBrief).not.toContain("Official verdict first");
  });

  it("does not mention step-closeout when the verdict-required step has no step-closeout tool", () => {
    const brief = buildPaperclipRuntimeBrief({
      issueId: "issue-qa-1",
      paperclipIssueExecutionCard: QA_VERDICT_CARD,
      paperclipRunToolContract: {
        version: 1,
        sourceKind: "workflow_step",
        issueId: "issue-qa-1",
        stepId: "qa-validate",
        stepName: "Validate output",
        toolNames: ["generic-cli-executor"],
        tools: [{ name: "generic-cli-executor", inputSchema: { type: "object", properties: {} } }],
      },
    });

    expect(brief).toContain("Workflow tool-call contract:");
    expect(brief).toContain("Verdict: required=true");
    expect(brief).not.toContain("step-closeout");
    expect(brief).not.toContain("Official verdict first");
  });

  it("joins the generated verdict addresses with exactly one /api for every PAPERCLIP_API_URL form", () => {
    const brief = buildVerdictRequiredBrief();
    const briefPath = brief.match(/\$PAPERCLIP_API_BASE_URL(\/issues\/[^\s`)]+)/)?.[1];
    expect(briefPath).toBe("/issues/issue-qa-1/workflow/verdict");

    const dagLines = buildWorkflowApiCloseoutLines({ requiresWorkProduct: false, requiresVerdict: true });
    const dagLine = dagLines.find((line) => line.includes("$PAPERCLIP_API_BASE_URL"));
    expect(dagLine).toBeDefined();
    const dagPath = dagLine?.match(/\$PAPERCLIP_API_BASE_URL(\/issues\/[^\s`)]+)/)?.[1];
    expect(dagPath).toBe("/issues/{issueId}/workflow/verdict");
    // 토큰 유지: 상대 주소 형태도 그대로 존재.
    expect(dagLines.join("\n")).toContain("POST /api/issues/{issueId}/workflow/verdict");

    for (const apiUrl of API_URL_FORMS) {
      const env = buildPaperclipEnv({ id: "agent-1", companyId: "company-1" }, { apiUrl });
      // buildPaperclipEnv 은 PAPERCLIP_API_URL 을 설정 그대로 보존한다(/api 유무 무관).
      // 그래서 brief 는 항상 /api 로 정확히 끝나는 PAPERCLIP_API_BASE_URL 을 써야 한다.
      expect(env.PAPERCLIP_API_URL).toBe(apiUrl);
      expect(env.PAPERCLIP_API_BASE_URL.endsWith("/api")).toBe(true);
      expect(countApiSegments(env.PAPERCLIP_API_BASE_URL)).toBe(1);

      const briefJoined = env.PAPERCLIP_API_BASE_URL + briefPath;
      expect(countApiSegments(briefJoined)).toBe(1);
      expect(briefJoined).toBe(`${env.PAPERCLIP_API_BASE_URL}/issues/issue-qa-1/workflow/verdict`);

      const dagJoined = env.PAPERCLIP_API_BASE_URL + dagPath!.replace("{issueId}", "issue-qa-1");
      expect(countApiSegments(dagJoined)).toBe(1);
      expect(dagJoined).toBe(`${env.PAPERCLIP_API_BASE_URL}/issues/issue-qa-1/workflow/verdict`);
    }
  });

  it("keeps the qa-cap verdict endpoint value and states the server-root joining rule", () => {
    const endpoint = "/api/issues/qa-issue-1/workflow/verdict";
    const brief = buildPaperclipRuntimeBrief({
      issueId: "qa-issue-1",
      paperclipQaCapAcceptanceContract: {
        kind: "workflow_qa_cap_acceptance",
        qaStepId: "inspection",
        producerStepId: "materialize-html-report",
        currentIteration: 2,
        maxIterations: 2,
        verdictEndpoint: endpoint,
      },
    });

    // 값 유지 + 상대 주소 규칙 + BASE_URL 결합 규칙.
    expect(brief).toContain(`- Official verdict endpoint: ${endpoint}`);
    expect(brief).toContain("relative to the server root");
    expect(brief).toContain("$PAPERCLIP_API_BASE_URL");
    expect(brief).toContain("drop the leading /api");

    for (const apiUrl of API_URL_FORMS) {
      const env = buildPaperclipEnv({ id: "agent-1", companyId: "company-1" }, { apiUrl });
      const joined = env.PAPERCLIP_API_BASE_URL + endpoint.replace(/^\/api/, "");
      expect(countApiSegments(joined)).toBe(1);
      expect(joined).toBe(`${env.PAPERCLIP_API_BASE_URL}/issues/qa-issue-1/workflow/verdict`);
    }
  });

  it("does not add the verdict-closeout text to a mission plan QA context (no execution card)", () => {
    const planQaContext = {
      issueId: "plan-qa-issue-1",
      missionId: "mission-1",
      source: "mission_plan_qa",
      originKind: "mission_plan_qa",
      planningIssueId: "plan-issue-1",
    };

    const plainBrief = buildPaperclipRuntimeBrief(planQaContext);
    expect(plainBrief).not.toContain("Official verdict first");
    expect(plainBrief).not.toContain("step-closeout");

    // step-closeout 툴이 붙어도 실행 카드가 없으면 새 텍스트가 뜨지 않는다.
    const withToolsBrief = buildPaperclipRuntimeBrief({
      ...planQaContext,
      paperclipWorkflowStepToolContract: STEP_CLOSEOUT_TOOL_CONTRACT,
    });
    expect(withToolsBrief).toContain(BASE_CLOSEOUT_LINE);
    expect(withToolsBrief).not.toContain("Official verdict first");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping verdict closeout guidance server order tests: ${embeddedPostgresSupport.reason ?? "unsupported host"}`,
  );
}

describeEmbeddedPostgres("verdict closeout guidance server order (S6-2a)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-verdict-guide-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("completes a QA step that posts its official verdict and then closes with the step-closeout tool", async () => {
    const ids = Object.fromEntries(["company", "agent", "workflow", "run", "issue", "stepRun", "heartbeat"]
      .map((key) => [key, randomUUID()])) as Record<string, string>;
    const prefix = `VG${ids.company.replaceAll("-", "").slice(0, 7).toUpperCase()}`;
    await db.insert(companies).values({
      id: ids.company,
      name: "Verdict Guide Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: ids.agent,
      companyId: ids.company,
      name: "QA Agent",
      role: "validator",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(workflowDefinitions).values({
      id: ids.workflow,
      companyId: ids.company,
      name: "verdict-guide-flow",
      stepsJson: [{ id: "qa-validate", name: "Validate output", type: "qa", agentId: ids.agent, dependencies: [] }],
    });
    await db.insert(workflowRuns).values({
      id: ids.run,
      workflowId: ids.workflow,
      companyId: ids.company,
      triggeredBy: "test",
      status: "running",
    });
    await db.insert(issues).values({
      id: ids.issue,
      companyId: ids.company,
      identifier: `${prefix}-1`,
      title: "[QA] Validate output",
      status: "in_progress",
      originKind: "workflow_execution",
      originRunId: ids.run,
      assigneeAgentId: ids.agent,
      startedAt: new Date("2026-11-01T00:00:00.000Z"),
    });
    await db.insert(workflowStepRuns).values({
      id: ids.stepRun,
      workflowRunId: ids.run,
      stepId: "qa-validate",
      issueId: ids.issue,
      status: "running",
      startedAt: new Date("2026-11-01T00:00:01.000Z"),
    });
    await db.insert(heartbeatRuns).values({
      id: ids.heartbeat,
      companyId: ids.company,
      agentId: ids.agent,
      issueId: ids.issue,
      status: "running",
      workflowStepRunId: ids.stepRun,
      startedAt: new Date("2026-11-01T00:00:02.000Z"),
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, ids.issue));

    // 1) QA 가 공식 판정을 판정 라우트의 서비스(POST /api/issues/:id/workflow/verdict)로 제출.
    const verdict = await submitWorkflowVerdict({
      db,
      issue,
      actor: { actorType: "agent", actorId: ids.agent, agentId: ids.agent, runId: ids.heartbeat },
      data: { verdict: "pass", reason: "All acceptance criteria are satisfied." },
    });
    expect(verdict).toMatchObject({ satisfied: true, verdict: "pass", workflowRunId: ids.run, workflowStepRunId: ids.stepRun });

    // 2) 그다음 step-closeout 툴로 스텝 종료 — 둘 다 성공해야 한다.
    const closeout = await executeStepCloseoutTool({
      db,
      companyId: ids.company,
      agentId: ids.agent,
      heartbeatRunId: ids.heartbeat,
      issueId: ids.issue,
      toolName: "step-closeout",
      parameters: { issueId: ids.issue, status: "done", comment: "QA complete" },
    });
    expect(closeout.status).toBe(200);
    expect(closeout.body.data).toMatchObject({
      issueId: ids.issue,
      status: "done",
      completedStepRunIds: [ids.stepRun],
    });

    // 3) 판정은 공식 원장 기록으로 남고, 이슈와 스텝은 완료 상태다.
    const officialEvents = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, ids.company),
      eq(workflowTransitionEvents.issueId, ids.issue),
      eq(workflowTransitionEvents.eventType, "workflow_validation_verdict"),
      eq(workflowTransitionEvents.reason, "workflow_api"),
    ));
    expect(officialEvents).toHaveLength(1);
    expect(officialEvents[0]).toMatchObject({
      verdict: "pass",
      workflowRunId: ids.run,
      workflowStepRunId: ids.stepRun,
      heartbeatRunId: ids.heartbeat,
    });

    const [issueAfter] = await db.select().from(issues).where(eq(issues.id, ids.issue));
    expect(issueAfter.status).toBe("done");
    expect(issueAfter.completedAt).toBeTruthy();
    const [stepRunAfter] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, ids.stepRun));
    expect(stepRunAfter.status).toBe("completed");
    expect(stepRunAfter.completedAt).toBeTruthy();
  });
});
