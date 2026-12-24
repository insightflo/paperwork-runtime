import { describe, expect, it } from "vitest";
import { buildPaperclipRuntimeBrief } from "@paperwork/adapter-utils";
import { buildWorkflowApiCloseoutLines } from "../services/workflow/dag-contract-description.js";
import {
  buildArtifactOutputDirectoryLines,
  buildWorkProductRegistrationContractLines,
} from "../services/work-products/artifact-registration-instructions.js";

const bytes = (value: string) => Buffer.byteLength(value, "utf8");
const text = (lines: readonly string[]) => lines.join("\n");

describe("prompt contract byte budget", () => {
  it("keeps producer closeout + workProduct registration compact without losing contract tokens", () => {
    const closeout = text(buildWorkflowApiCloseoutLines({ requiresWorkProduct: true, requiresVerdict: false }));
    const registration = text(buildWorkProductRegistrationContractLines());
    const combined = `${closeout}\n${registration}`.trim();

    expect(bytes(combined)).toBeLessThanOrEqual(2_000);
    for (const required of [
      "POST /api/issues/{issueId}/workflow/artifacts",
      "POST /api/issues/{issueId}/workflow/complete",
      "Content-Type: application/json",
      "--data-raw",
      "Authorization: Bearer $PAPERCLIP_API_KEY",
      "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID",
      "omit the `title` field",
      "`type` must be exactly `artifact` or `document`",
      "`image` and `file` are invalid",
      "`type: \"preview_url\"` and `url`",
      "do not repeat the same payload or cycle `image`/`document`",
      "stop and report the exact error instead of retrying",
      "Do NOT build the JSON payload with Python",
      "a shell heredoc",
      "auto-denies after ~60s",
      "Do not use the generic workProduct route",
      "or an `[ARTIFACT]` marker to register",
      "only the Workflow API registers a work product",
    ]) {
      expect(combined).toContain(required);
    }
  });

  it("keeps verdict closeout compact while preserving verdict, findings, and remediation contracts", () => {
    const closeout = text(buildWorkflowApiCloseoutLines({ requiresWorkProduct: false, requiresVerdict: true }));

    // [S6-2a] 1,220 → 1,353 (+133): 판정 전체 주소 줄($PAPERCLIP_API_BASE_URL/... — base 는
    //   항상 /api 로 끝남) 추가. /api/api/... 404 로 판정을 누락한 QA 실행 방지가 목적.
    //   실측 1,349 + 4바이트 여유(base 스타일 유지).
    expect(bytes(closeout)).toBeLessThanOrEqual(1_353);
    for (const required of [
      "`verdict`: `pass`/`request_changes`/`insufficient_evidence`",
      "`PASS`/`REQUEST_CHANGES`/`INSUFFICIENT_EVIDENCE`",
      "POST /api/issues/{issueId}/workflow/verdict",
      "one entry per blocking defect with `id`, `summary`, `layer`",
      "`artifact`=deliverable",
      "`source_data`=upstream data",
      "Keep `reason` concise",
      "same finding id",
      "source_data routing",
      "`REQUEST_CHANGES` may attach `remediations` only when every defect is a purely mechanical string replacement",
      "`items`",
      '{op:"string_replace", file, find, replace}',
      "max 20",
      "`find` must occur exactly once in the file",
      "non-mechanical defects",
      "POST /api/issues/{issueId}/workflow/complete",
    ]) {
      expect(closeout).toContain(required);
    }
  });

  it("keeps the assembled producer static contract under the tighter ceiling", () => {
    const outputDir = "/var/lib/paperwork/projects/acme/produced_work/missions/m1/runs/r1/steps/s1";
    const assembled = [
      text(buildArtifactOutputDirectoryLines({ outputDir })),
      text(buildWorkflowApiCloseoutLines({ requiresWorkProduct: true, requiresVerdict: false })),
      text(buildWorkProductRegistrationContractLines()),
    ].join("\n\n");

    expect(bytes(assembled)).toBeLessThanOrEqual(3_500);
    for (const required of [
      "Deliverable output (use exactly this directory):",
      outputDir,
      "source content -> observation -> interpretation -> conclusion",
      "## Execution efficiency (Turn Budget)",
      "Batch exploration",
      "Single-pass drafting",
      "not piecemeal micro-edits",
      "<= 20 tool calls per step",
      "POST /api/issues/{issueId}/workflow/artifacts",
      "POST /api/issues/{issueId}/workflow/complete",
    ]) {
      expect(assembled).toContain(required);
    }
  });

  it("keeps the workflow tool-call brief compact while preserving invocation and closeout fields", () => {
    const brief = buildPaperclipRuntimeBrief({
      paperclipStepInputManifest: {
        version: 1,
        taskKey: "issue:1",
        issueId: "issue-1",
        projectId: null,
        allowedContextKeys: ["paperclipWorkflowStepToolContract"],
        guardrails: { broadScanAllowed: false },
        inputs: {},
      },
      paperclipWorkflowStepToolContract: {
        workflowRunId: "run-1",
        workflowId: "wf-1",
        stepId: "s1",
        stepName: "Close out",
        toolNames: ["step-closeout"],
        toolArgs: { issueId: "issue-1", status: "done", comment: "done", artifactPaths: [] },
        tools: [{ name: "step-closeout", inputSchema: { type: "object", properties: {} } }],
      },
    });

    expect(bytes(brief)).toBeLessThanOrEqual(1_450);
    for (const required of [
      "Workflow tool-call contract:",
      "Allowed workflow tools: step-closeout",
      "{issueId, status, comment, artifactPaths}",
      "Workflow step args:",
      "Effective HTTP parameters:",
      "POST $PAPERCLIP_API_BASE_URL/plugins/tools/execute",
      "Authorization: Bearer $PAPERCLIP_API_KEY",
      '"tool":"step-closeout"',
      '"runContext":{"agentId":"$PAPERCLIP_AGENT_ID","runId":"$PAPERCLIP_RUN_ID","companyId":"$PAPERCLIP_COMPANY_ID"}',
    ]) {
      expect(brief).toContain(required);
    }
  });
});
