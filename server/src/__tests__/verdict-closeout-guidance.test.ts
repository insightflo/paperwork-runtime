import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildPaperclipRuntimeBrief } from "@paperwork/adapter-utils";
import { buildPaperclipEnv } from "@paperwork/adapter-utils/paperclip-env";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issueExecutionCards,
  issues,
  toolDefinitions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperwork/db";

// [S6-2a rework] 판정 지시가 "매 실행 준비마다 재계산되는 run tool contract" 로 전달되는지 검증한다.
//   a43e487ce 는 같은 컨텍스트의 실행 카드에서만 판정 필수 여부를 읽었고, resume/retry/comment
//   wake 컨텍스트에는 카드가 없어 지시가 사라졌다(fk_f638fbf1f0a1). 이제 heartbeat 가 저장 카드의
//   최신 행(완료 게이트와 동일 리더)에서 verdictRequired 를 계약에 실어주고, brief 는 계약 필드만 읽는다.
//   판정이 필수가 아니면 기존 Atomic closeout 문장은 바이트 그대로 유지되어야 한다.

const executeSpy = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));

import { resolveWorkflowStepToolContext } from "../services/heartbeat-workflow-tool-context.js";
import { submitWorkflowVerdict } from "../services/workflow/agent-api.js";
import { buildWorkflowApiCloseoutLines } from "../services/workflow/dag-contract-description.js";
import { upsertWorkflowIssueExecutionCard } from "../services/issue-execution-cards/workflow-upsert.js";
import { wakeIssueBackedRetryAndMarkDispatching } from "../services/workflow/retry-launch-dispatch.js";
import { buildWorkflowRetryMetadata } from "../services/workflow/retry-metadata.js";
import { executeStepCloseoutTool } from "../services/workflow/step-closeout-tool.js";
import { createWorkflowStepIssue } from "../services/workflow/workflow-step-issue.js";
import { wakeExistingWorkflowStepIssue } from "../services/workflow/workflow-step-wake.js";
import { issueRoutes } from "../routes/issues.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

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
    paperclipRunToolContract: { ...RUN_TOOL_CONTRACT_WITH_STEP_CLOSEOUT, verdictRequired: true },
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

describe("verdict closeout guidance (S6-2a rework)", () => {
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

  it("takes the requirement from the run tool contract, not from the execution card in the context", () => {
    // 계약에 verdictRequired 필드가 없으면(구 저장 계약) 카드가 판정을 요구해도 새 텍스트가 뜨지 않는다.
    const cardOnlyBrief = buildPaperclipRuntimeBrief({
      issueId: "issue-qa-1",
      paperclipIssueExecutionCard: QA_VERDICT_CARD,
      paperclipRunToolContract: RUN_TOOL_CONTRACT_WITH_STEP_CLOSEOUT,
    });
    expect(cardOnlyBrief).toContain(BASE_CLOSEOUT_LINE);
    expect(cardOnlyBrief.split("\n").filter((line) => line.startsWith("Atomic closeout:"))).toEqual([BASE_CLOSEOUT_LINE]);
    expect(cardOnlyBrief).not.toContain("Official verdict first");

    // 필드가 true일 때만 판정 지시가 뜬다(주소·문장은 위 테스트와 동일).
    const contractDrivenBrief = buildPaperclipRuntimeBrief({
      issueId: "issue-qa-1",
      paperclipRunToolContract: { ...RUN_TOOL_CONTRACT_WITH_STEP_CLOSEOUT, verdictRequired: true },
    });
    expect(contractDrivenBrief).toContain("Official verdict first: POST $PAPERCLIP_API_BASE_URL/issues/issue-qa-1/workflow/verdict");
    expect(contractDrivenBrief).toContain(BASE_CLOSEOUT_LINE);

    // 필드는 brief 어디에도 추가 텍스트로 나타나지 않는다.
    expect(contractDrivenBrief).not.toContain("verdictRequired");
  });

  it("falls back to the context issue id and then the {issueId} token for the verdict address", () => {
    const withContextIssueId = buildPaperclipRuntimeBrief({
      issueId: "issue-from-context",
      paperclipWorkflowStepToolContract: { ...LEGACY_TOOL_CONTRACT_WITHOUT_ISSUE_ID, verdictRequired: true },
    });
    expect(withContextIssueId).toContain("$PAPERCLIP_API_BASE_URL/issues/issue-from-context/workflow/verdict");

    const withoutIssueId = buildPaperclipRuntimeBrief({
      paperclipWorkflowStepToolContract: { ...LEGACY_TOOL_CONTRACT_WITHOUT_ISSUE_ID, verdictRequired: true },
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
        verdictRequired: true,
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

  it("joins the generated verdict address with exactly one /api for every PAPERCLIP_API_URL form", () => {
    const brief = buildVerdictRequiredBrief();
    const briefPath = brief.match(/\$PAPERCLIP_API_BASE_URL(\/issues\/[^\s`)]+)/)?.[1];
    expect(briefPath).toBe("/issues/issue-qa-1/workflow/verdict");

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

    // step-closeout 툴이 붙어도 실행 카드/판정 계약이 없으면 새 텍스트가 뜨지 않는다.
    const withToolsBrief = buildPaperclipRuntimeBrief({
      ...planQaContext,
      paperclipWorkflowStepToolContract: STEP_CLOSEOUT_TOOL_CONTRACT,
    });
    expect(withToolsBrief).toContain(BASE_CLOSEOUT_LINE);
    expect(withToolsBrief).not.toContain("Official verdict first");
  });
});

// [S1-35 verdict address wording] 이슈 지침의 판정 줄(dag-contract-description)과 QA cap 섹션이
//   /api/issues/... 상대 주소만 줄 때, $PAPERCLIP_API_BASE_URL (항상 /api 로 끝남)과 붙이면
//   /api/api/... 이 되어 404 로 판정이 누락했다. 두 텍스트가 전체 주소와 결합 규칙을 함께
//   알려주는지, 모든 PAPERCLIP_API_URL 형태에서 /api 가 정확히 하나 나오는지, 판정 미필요
//   closeout 은 base 그대로인지 검증한다. a43e487ce 초안의 해당 테스트를 현재 파일에 맞췄다.
describe("verdict address wording (S1-35)", () => {
  it("keeps the verdict POST token, names the full address, and keeps the no-verdict closeout byte for byte", () => {
    const verdictCloseout = buildWorkflowApiCloseoutLines({ requiresWorkProduct: false, requiresVerdict: true }).join("\n");
    // A: 상대 주소 토큰은 그대로 유지된다.
    expect(verdictCloseout).toContain("POST /api/issues/{issueId}/workflow/verdict");
    // A: 전체 주소 + base 안내 — base 의 주소 형태로 조합하면 /api 가 정확히 하나다.
    expect(verdictCloseout).toContain("$PAPERCLIP_API_BASE_URL/issues/{issueId}/workflow/verdict");
    expect(verdictCloseout).toContain("the base already ends in `/api`");
    // A: 판정이 필수가 아니면 closeout 은 base(origin/main) 바이트 그대로다.
    expect(buildWorkflowApiCloseoutLines({ requiresWorkProduct: false, requiresVerdict: false }).join("\n")).toBe([
      "Workflow API closeout:",
      "- Use `paperclip` skill for API examples/env vars.",
      "- `POST /api/issues/{issueId}/workflow/complete` after required records exist.",
      "- Normal status/comment updates only if Workflow API unavailable or issue blocked.",
    ].join("\n"));
    expect(buildWorkflowApiCloseoutLines({ requiresWorkProduct: true, requiresVerdict: false }).join("\n")).toBe([
      "Workflow API closeout:",
      "- Use `paperclip` skill for API examples/env vars.",
      "- Register artifacts via the WorkProduct registration contract below.",
      "- `POST /api/issues/{issueId}/workflow/complete` after required records exist.",
      "- Normal status/comment updates only if Workflow API unavailable or issue blocked.",
    ].join("\n"));
  });

  it("joins the dag full address with exactly one /api for every PAPERCLIP_API_URL form", () => {
    const dagLines = buildWorkflowApiCloseoutLines({ requiresWorkProduct: false, requiresVerdict: true });
    const dagLine = dagLines.find((line) => line.includes("$PAPERCLIP_API_BASE_URL"));
    expect(dagLine).toBeDefined();
    const dagPath = dagLine?.match(/\$PAPERCLIP_API_BASE_URL(\/issues\/[^\s`)]+)/)?.[1];
    expect(dagPath).toBe("/issues/{issueId}/workflow/verdict");

    for (const apiUrl of API_URL_FORMS) {
      const env = buildPaperclipEnv({ id: "agent-1", companyId: "company-1" }, { apiUrl });
      // C: 모든 PAPERCLIP_API_URL 형태에서 buildPaperclipEnv 의 BASE_URL 로 조합하면 /api 는 정확히 하나.
      expect(env.PAPERCLIP_API_URL).toBe(apiUrl);
      expect(countApiSegments(env.PAPERCLIP_API_BASE_URL)).toBe(1);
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

    // B: 값 유지 + 서버 루트 상대 규칙 + BASE_URL 결합 규칙.
    expect(brief).toContain(`- Official verdict endpoint: ${endpoint}`);
    expect(brief).toContain("relative to the server root");
    expect(brief).toContain("$PAPERCLIP_API_BASE_URL");
    expect(brief).toContain("drop the leading /api");

    for (const apiUrl of API_URL_FORMS) {
      const env = buildPaperclipEnv({ id: "agent-1", companyId: "company-1" }, { apiUrl });
      // B/C: 규칙대로 앞의 /api 만 떼고 BASE_URL 로 조합하면 /api 는 정확히 하나.
      const joined = env.PAPERCLIP_API_BASE_URL + endpoint.replace(/^\/api/, "");
      expect(countApiSegments(joined)).toBe(1);
      expect(joined).toBe(`${env.PAPERCLIP_API_BASE_URL}/issues/qa-issue-1/workflow/verdict`);
    }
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

// ── 실제 디스패치 준비(first dispatch / resume / retry / comment wake) ──────────────
//   heartbeat-context-budget-preflight.test.ts 와 같은 fake-adapter 패턴으로 실제 런을 돌리고,
//   어댑터가 받은 컨텍스트(=서버가 실제로 준비한 컨텍스트)에서 brief 를 만들어 판정 지시를 검증한다.

function successfulAdapterResult() {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    usage: null,
    provider: "test",
    model: "test-model",
    resultJson: null,
    runtimeServices: [],
  };
}

type DispatchStep = {
  id: string;
  name: string;
  type: string;
  agentId: string;
  dependencies: string[];
  toolNames: string[];
};

type DispatchFixture = {
  companyId: string;
  agentId: string;
  workflowId: string;
  runId: string;
  issueId: string;
  stepRunId: string;
  step: DispatchStep;
  definitionRow: typeof workflowDefinitions.$inferSelect;
  runRow: typeof workflowRuns.$inferSelect;
};

describeEmbeddedPostgres("verdict closeout guidance dispatch preparation (S6-2a rework)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs: string[] = [];
  const originalPaperclipHome = process.env.PAPERCLIP_HOME;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-verdict-resume-");
    db = createDb(tempDb.connectionString);
    const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "verdict-resume-home-"));
    tempDirs.push(home);
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "verdict-resume-test";
    await db.insert(instanceSettings).values({
      singletonKey: "default",
      experimental: { enableHeartbeatFinalizationV1: true },
    }).onConflictDoNothing();
  }, 60_000);

  afterEach(async () => {
    executeSpy.mockReset();
  });

  afterAll(async () => {
    if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = originalPaperclipHome;
    delete process.env.PAPERCLIP_INSTANCE_ID;
    await Promise.all(tempDirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })));
    await tempDb?.cleanup();
  });

  /** 어댑터가 받은 런 컨텍스트를 캡처한다(실제 executeRun 이 준비한 컨텍스트). 지정 이슈의
   *    마지막 컨텍스트만 돌려준다(사후 wake·sync 로 인한 추가 런이 있어도 같은 이슈면 문제없다). */
  function capturePreparedContext() {
    const captured: Record<string, unknown>[] = [];
    executeSpy.mockImplementation(async ({ context }) => {
      const record = context as Record<string, unknown> | null | undefined;
      if (record) captured.push(structuredClone(record));
      return successfulAdapterResult();
    });
    return (issueId: string) => {
      const forIssue = captured.filter((record) => record.issueId === issueId);
      return forIssue[forIssue.length - 1];
    };
  }

  async function waitForRunTerminalByIssue(issueId: string) {
    const deadline = Date.now() + 15_000;
    let latest: typeof heartbeatRuns.$inferSelect | null = null;
    while (Date.now() < deadline) {
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, issueId));
      latest = rows[0] ?? null;
      if (latest && latest.status !== "queued" && latest.status !== "running") return latest;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for a terminal heartbeat run for issue ${issueId}; latest=${latest?.status ?? "none"}`);
  }

  async function seedDispatchWorld(opts: {
    stepType?: "qa" | "action";
    issueStatus?: string;
    stepRunStatus?: string;
    bindIssue?: boolean;
    withCard?: boolean;
  }): Promise<DispatchFixture> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const workflowId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const stepRunId = randomUUID();
    const prefix = `VR${companyId.replaceAll("-", "").slice(0, 7).toUpperCase()}`;
    const stepType = opts.stepType ?? "qa";
    const step: DispatchStep = {
      id: "qa-validate",
      name: stepType === "qa" ? "[QA] Validate output" : "Produce report",
      type: stepType,
      agentId,
      dependencies: [],
      toolNames: ["step-closeout"],
    };
    await db.insert(companies).values({
      id: companyId,
      name: `Verdict Resume Co ${prefix}`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "QA Agent",
      role: stepType === "qa" ? "validator" : "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: { promptTemplate: "Use the workflow tool contract." },
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(toolDefinitions).values({
      id: randomUUID(),
      companyId,
      name: "step-closeout",
      description: "Close out a workflow step atomically",
      inputSchema: { type: "object", properties: {} },
      adapterType: "builtin",
      adapterConfig: {},
      enabled: true,
    });
    await db.insert(workflowDefinitions).values({
      id: workflowId,
      companyId,
      name: "verdict-resume-flow",
      stepsJson: [step],
    });
    await db.insert(workflowRuns).values({
      id: runId,
      workflowId,
      companyId,
      triggeredBy: "test",
      status: "running",
      startedAt: new Date(),
    });
    // 첫 발주(bindIssue: false) 사례에서는 이슈·카드를 미리 만들지 않는다 — createWorkflowStepIssue
    //   가 실제 경로 그대로 이슈와 실행 카드를 만든다(미리 만들면 식별자 중복이 난다).
    if (opts.bindIssue === false) {
      await db.insert(workflowStepRuns).values({
        id: stepRunId,
        workflowRunId: runId,
        stepId: step.id,
        issueId: null,
        status: opts.stepRunStatus ?? "pending",
        retryCount: 0,
        executionGeneration: 1,
        iterationIndex: 0,
        metadata: {},
      });
      const [definitionRow] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, workflowId));
      const [runRow] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
      return { companyId, agentId, workflowId, runId, issueId: "", stepRunId, step, definitionRow, runRow };
    }
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: `${prefix}-1`,
      title: step.name,
      status: opts.issueStatus ?? "todo",
      originKind: "workflow_execution",
      originRunId: runId,
      assigneeAgentId: agentId,
    });
    await db.insert(workflowStepRuns).values({
      id: stepRunId,
      workflowRunId: runId,
      stepId: step.id,
      issueId: opts.bindIssue === false ? null : issueId,
      status: opts.stepRunStatus ?? "pending",
      retryCount: 0,
      executionGeneration: 1,
      iterationIndex: 0,
      metadata: {},
    });
    if (opts.withCard !== false) {
      await upsertWorkflowIssueExecutionCard({
        db,
        companyId,
        issueId,
        title: step.name,
        description: "Step description for the execution card",
        assigneeAgentId: agentId,
        projectId: null,
        missionId: null,
        workflowDefinitionId: workflowId,
        workflowRunId: runId,
        step,
        stepOutputDir: null,
        qaRubricPath: null,
        evidenceRefs: [],
      });
    }
    const [definitionRow] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, workflowId));
    const [runRow] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
    return { companyId, agentId, workflowId, runId, issueId, stepRunId, step, definitionRow, runRow };
  }

  function expectVerdictInstructionBeforeCloseout(context: Record<string, unknown>, issueId: string) {
    const brief = buildPaperclipRuntimeBrief(context);
    expect(brief).toContain(`Official verdict first: POST $PAPERCLIP_API_BASE_URL/issues/${issueId}/workflow/verdict`);
    expect(brief).toContain(BASE_CLOSEOUT_LINE);
    expect(brief.indexOf("Official verdict first:")).toBeGreaterThanOrEqual(0);
    expect(brief.indexOf("Official verdict first:")).toBeLessThan(brief.indexOf(BASE_CLOSEOUT_LINE));
    return brief;
  }

  it("first dispatch (createWorkflowStepIssue): the prepared context brief has the verdict instruction before step-closeout", async () => {
    const world = await seedDispatchWorld({ bindIssue: false, stepRunStatus: "pending" });
    const getPreparedContext = capturePreparedContext();

    // 실제 첫 발주 경로: 이슈+카드 생성 → step 연결 commit → wake(컨텍스트에 실행 카드 포함).
    // captureDeferredSideEffects 를 넘기면 bound 경로가 연결 commit 후 wake를 직접 적용한다.
    await createWorkflowStepIssue({
      db,
      run: world.runRow,
      definition: world.definitionRow,
      step: world.step,
      steps: [world.step],
      captureDeferredSideEffects: () => { /* bound 경로 내부에서 wake가 적용된다 */ },
    });

    const [boundStepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, world.stepRunId));
    expect(boundStepRun.issueId).toBeTruthy();
    const issueId = boundStepRun.issueId!;
    await waitForRunTerminalByIssue(issueId);
    const context = getPreparedContext(issueId);
    expect(context).toBeTruthy();
    expectVerdictInstructionBeforeCloseout(context!, issueId);
  }, 30_000);

  it("resume (wakeExistingWorkflowStepIssue): the prepared context brief has the verdict instruction before step-closeout", async () => {
    const world = await seedDispatchWorld({ bindIssue: true, issueStatus: "todo", stepRunStatus: "pending" });
    const getPreparedContext = capturePreparedContext();

    // resume wake 의 컨텍스트에는 실행 카드가 없다(fk_f638fbf1f0a1 재현 경로) — a43e487ce 에서 red.
    const woken = await wakeExistingWorkflowStepIssue({
      db,
      run: world.runRow,
      definition: world.definitionRow,
      step: world.step,
      stepRunId: world.stepRunId,
      stepRunMetadata: {},
      issueId: world.issueId,
    });
    expect(woken).toBe(true);

    await waitForRunTerminalByIssue(world.issueId);
    const context = getPreparedContext(world.issueId);
    expect(context).toBeTruthy();
    // 판정 지시 검증을 먼저 한다(이것이 이 rework 의 대상 red).
    expectVerdictInstructionBeforeCloseout(context!, world.issueId);
    // resume 컨텍스트에는 카드가 없어도, 재계산된 run tool contract 가 판정 필수를 실어준다.
    expect(context!.paperclipIssueExecutionCard).toBeUndefined();
    const runToolContract = context!.paperclipRunToolContract as Record<string, unknown>;
    expect(runToolContract.verdictRequired).toBe(true);
    // 레거시 툴 컨트랙트 값에는 새 필드가 없어야 한다(기존 정확-객체 비교 계약 보존).
    const legacyToolContract = context!.paperclipWorkflowStepToolContract as Record<string, unknown>;
    expect(legacyToolContract).not.toHaveProperty("verdictRequired");
  }, 30_000);

  it("retry dispatch (wakeIssueBackedRetryAndMarkDispatching): the prepared context brief has the verdict instruction", async () => {
    const retryMetadata = buildWorkflowRetryMetadata({
      retryNumber: 1,
      maxRetries: 2,
      delaySeconds: 0,
      now: new Date(),
      sourceRequestId: null,
      sourceCompletedAt: null,
      lastErrorSummary: "previous run failed",
    });
    const world = await seedDispatchWorld({ bindIssue: true, issueStatus: "todo", stepRunStatus: "pending" });
    await db.update(workflowStepRuns)
      .set({ retryCount: 1, metadata: { workflowRetry: retryMetadata } })
      .where(eq(workflowStepRuns.id, world.stepRunId));
    const getPreparedContext = capturePreparedContext();

    // 실패한 런의 스텝 재시도 발주 — resume 과 같은 wake 컨텍스트(카드 없음), 고유 idempotencyKey.
    await wakeIssueBackedRetryAndMarkDispatching({
      db,
      companyId: world.companyId,
      workflowRunId: world.runId,
      definition: world.definitionRow,
      run: world.runRow,
      step: world.step,
      stepRunId: world.stepRunId,
      stepRunMetadata: { workflowRetry: retryMetadata },
      issueId: world.issueId,
      observedRetryCount: 1,
      resumeExistingIssue: true,
      wakeExistingWorkflowStepIssue,
    });

    await waitForRunTerminalByIssue(world.issueId);
    const context = getPreparedContext(world.issueId);
    expect(context).toBeTruthy();
    expect(context!.paperclipIssueExecutionCard).toBeUndefined();
    expectVerdictInstructionBeforeCloseout(context!, world.issueId);
  }, 30_000);

  it("comment wake of the same QA issue: the prepared context brief has the verdict instruction", async () => {
    const world = await seedDispatchWorld({ bindIssue: true, issueStatus: "todo", stepRunStatus: "pending" });
    const getPreparedContext = capturePreparedContext();

    // 실제 코멘트 라우트(POST /api/issues/:id/comments) — board actor, assignee comment wake.
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "local-board",
        companyIds: [world.companyId],
        source: "local_implicit",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as unknown as StorageService));
    const res = await request(app)
      .post(`/api/issues/${world.issueId}/comments`)
      .send({ body: "please submit the official verdict and close out" });
    expect(res.status).toBe(201);

    await waitForRunTerminalByIssue(world.issueId);
    const context = getPreparedContext(world.issueId);
    expect(context).toBeTruthy();
    expect(context!.paperclipIssueExecutionCard).toBeUndefined();
    expectVerdictInstructionBeforeCloseout(context!, world.issueId);
  }, 30_000);

  it("producer dispatch without a required verdict keeps the origin/main closeout text", async () => {
    const world = await seedDispatchWorld({ stepType: "action", bindIssue: true, issueStatus: "todo", stepRunStatus: "pending" });
    const getPreparedContext = capturePreparedContext();

    await wakeExistingWorkflowStepIssue({
      db,
      run: world.runRow,
      definition: world.definitionRow,
      step: world.step,
      stepRunId: world.stepRunId,
      stepRunMetadata: {},
      issueId: world.issueId,
    });

    await waitForRunTerminalByIssue(world.issueId);
    const context = getPreparedContext(world.issueId);
    expect(context).toBeTruthy();
    const runToolContract = context!.paperclipRunToolContract as Record<string, unknown>;
    expect(runToolContract.verdictRequired).toBeUndefined();
    const brief = buildPaperclipRuntimeBrief(context!);
    expect(brief).toContain(BASE_CLOSEOUT_LINE);
    expect(brief.split("\n").filter((line) => line.startsWith("Atomic closeout:"))).toEqual([BASE_CLOSEOUT_LINE]);
    expect(brief).not.toContain("Official verdict first");
  }, 30_000);

  // ── 저장 카드 판독(reader) 검증: 완료 게이트와 동일 리더, 회사 스코프, 최신 행 ────────

  it("resolves verdictRequired from the stored card (no card and malformed card give false without error)", async () => {
    const world = await seedDispatchWorld({ bindIssue: true, withCard: false });

    const withoutCard = await resolveWorkflowStepToolContext({ db, companyId: world.companyId, issueId: world.issueId });
    expect(withoutCard).not.toBeNull();
    expect(withoutCard!.verdictRequired).toBe(false);

    // 비정형 카드 — reader 는 null(=필수 아님)을 반환하고 에러 없이 통과해야 한다.
    await db.insert(issueExecutionCards).values({
      id: randomUUID(),
      companyId: world.companyId,
      issueId: world.issueId,
      contentHash: "malformed-card-test",
      cardJson: { hello: "not a card" } as never,
    });
    const malformed = await resolveWorkflowStepToolContext({ db, companyId: world.companyId, issueId: world.issueId });
    expect(malformed).not.toBeNull();
    expect(malformed!.verdictRequired).toBe(false);
  });

  it("the latest stored card wins (one row per company+issue; the upsert refresh decides)", async () => {
    // issue_execution_cards_company_issue_uq (companyId, issueId) 유니크 인덱스때문에
    // 한 이슈에 두 카드 행을 만들 수 없다 — 테이블이 허용하는 범위에서 "최신"을 검증한다:
    // 같은 행의 재기록(upsert)이 요구사항을 바꾸면 reader 가 최신 값을 따라가야 한다.
    const world = await seedDispatchWorld({ bindIssue: true, stepType: "action" });
    const asProducer = await resolveWorkflowStepToolContext({ db, companyId: world.companyId, issueId: world.issueId });
    expect(asProducer!.verdictRequired).toBe(false);

    // 같은 이슈의 카드를 QA 스텝으로 재기록 — 최신 카드만이 의미를 갖는다.
    const qaStepVariant = { ...world.step, type: "qa", name: "[QA] Validate output" };
    await upsertWorkflowIssueExecutionCard({
      db,
      companyId: world.companyId,
      issueId: world.issueId,
      title: qaStepVariant.name,
      description: "Rewritten as a QA step",
      assigneeAgentId: world.agentId,
      projectId: null,
      missionId: null,
      workflowDefinitionId: world.workflowId,
      workflowRunId: world.runId,
      step: qaStepVariant,
      stepOutputDir: null,
      qaRubricPath: null,
      evidenceRefs: [],
    });
    const asQa = await resolveWorkflowStepToolContext({ db, companyId: world.companyId, issueId: world.issueId });
    expect(asQa!.verdictRequired).toBe(true);
  });

  it("a card of another company is not used", async () => {
    const world = await seedDispatchWorld({ bindIssue: true, stepType: "action" });
    // 다른 회사가 같은 issueId 로 true 카드를 남겼어도(테이블이 허용하는 유일한 교차 행 형태),
    // 이 회사의 판독은 자기 회사 스코프의 카드만 본다.
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId,
      name: "Other Co",
      issuePrefix: `OC${otherCompanyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const qaStepVariant = { ...world.step, type: "qa", name: "[QA] Validate output" };
    await upsertWorkflowIssueExecutionCard({
      db,
      companyId: otherCompanyId,
      issueId: world.issueId,
      title: qaStepVariant.name,
      description: "Another company's card for this issue",
      assigneeAgentId: null,
      projectId: null,
      missionId: null,
      workflowDefinitionId: world.workflowId,
      workflowRunId: world.runId,
      step: qaStepVariant,
      stepOutputDir: null,
      qaRubricPath: null,
      evidenceRefs: [],
    });

    const resolved = await resolveWorkflowStepToolContext({ db, companyId: world.companyId, issueId: world.issueId });
    expect(resolved).not.toBeNull();
    expect(resolved!.verdictRequired).toBe(false);
  });
});
