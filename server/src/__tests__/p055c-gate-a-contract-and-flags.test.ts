import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createOperatorDecisionSchema } from "@paperclipai/shared/validators/operator-decision";
import { humanReviewPacketSchema } from "@paperclipai/shared/validators/human-review";
import { buildCheckpointEvidenceEnvelope } from "../services/workflow/checkpoint-evidence.js";
import {
  getDecisionGateAMode,
  getEffectiveDecisionGateAMode,
  isDecisionGateAExecuteUnlocked,
} from "../services/workflow/checkpoint-model-flag.js";
import {
  buildGateAEscalationCardInput,
  normalizeProposedOptions,
  UNIVERSAL_GATE_A_CARD_ACTIONS,
} from "../services/workflow/decision-gate-a-options.js";
import { evaluateDecisionGate } from "../services/workflow/decision-gate-plugin.js";
import { createHttpDecisionGateProvider } from "../services/workflow/decision-gate-provider.js";

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const mkEvidence = (errorCode: string | null = "COLLECT_TIMEOUT") => {
  const companyId = randomUUID(), missionId = randomUUID(), workflowRunId = randomUUID(), workflowStepRunId = randomUUID();
  return {
    attempt: { companyId, missionId, workflowRunId, stepRunId: workflowStepRunId, executionGeneration: 1, iterationIndex: 0, retryCount: 1 },
    evidence: buildCheckpointEvidenceEnvelope({
      toolResult: { data: { checks: [{ id: "connectivity", ok: false }] } },
      error: { code: errorCode, message: null, category: "network" },
      state: { companyId, missionId, workflowRunId, workflowStepRunId, stepId: "fetch_data", runStatus: "running", stepStatus: "failed", executionGeneration: 1 },
      attempts: { retryCount: 1 },
    }),
  };
};

const okChatResponse = (verdict: Record<string, unknown>) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) }, finish_reason: "stop" }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

describe("P0-55c Stage 1: Gate A provider schema, options contract, and flags", () => {
  it("emits strict JSON schema with proposedOptions, gate-specific max_tokens, and keeps Gate C backward compat", async () => {
    const cfg = {
      baseUrl: "https://llm.example.test/v1",
      apiKey: "gate-a-unit-secret",
      model: "model-a",
      timeoutMs: 5_000,
      providerId: "openai-compat:model-a",
    };
    const capturedBodies: Array<Record<string, unknown>> = [];
    const { evidence } = mkEvidence();

    const provider = createHttpDecisionGateProvider(cfg, {
      fetchImpl: vi.fn(async (_u, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedBodies.push(body);
        if (capturedBodies.length === 1) {
          return okChatResponse({
            action: "escalate",
            reason: "needs operator review",
            confidence: 0.85,
            backoffMinutes: null,
            proposedActionSummary: null,
            proposedOptions: [
              {
                action: "resume_run",
                label: "현재 실행 재개",
                description: "실패한 단계부터 다시 실행합니다.",
                outcomeSummary: "기존 산출물을 유지하고 실패 단계만 재개합니다.",
                recommended: true,
                recommendationReason: "일시적 타임아웃으로 보입니다.",
              },
              {
                action: "cancel_mission",
                label: "미션 취소",
                description: null,
                outcomeSummary: "진행 중인 미션을 즉시 종료합니다.",
                recommended: false,
                recommendationReason: null,
              },
            ],
          });
        }
        // Gate C legacy mock omitting proposedOptions entirely
        return okChatResponse({
          action: "rerun_step",
          reason: "retry transient failure",
          confidence: 0.9,
          backoffMinutes: null,
          proposedActionSummary: null,
        });
      }),
    });

    const gateAResult = await evaluateDecisionGate({ gate: "A", evidence, provider, maxAttempts: 5, mode: "shadow" });
    expect(gateAResult.action).toBe("escalate");
    expect(gateAResult.proposedOptions).toHaveLength(2);
    expect(gateAResult.proposedOptions?.[0]?.action).toBe("resume_run");

    const gateCResult = await evaluateDecisionGate({ gate: "C", evidence, provider, maxAttempts: 5, mode: "shadow" });
    expect(gateCResult.action).toBe("rerun_step");
    expect(gateCResult.proposedOptions).toBeUndefined();

    expect(capturedBodies[0]?.max_tokens).toBe(640);
    expect(capturedBodies[1]?.max_tokens).toBe(256);

    const js = (capturedBodies[0] as {
      response_format?: { json_schema?: { strict?: boolean; schema?: { required?: string[]; properties?: Record<string, Record<string, unknown>> } } };
    })?.response_format?.json_schema;
    expect(js?.strict).toBe(true);
    const propKeys = Object.keys(js?.schema?.properties ?? {});
    expect(propKeys).toContain("proposedOptions");
    expect(js?.schema?.required).toEqual(expect.arrayContaining(propKeys));
    expect(js?.schema?.required).toHaveLength(propKeys.length);
    for (const k of ["reason", "confidence", "backoffMinutes", "proposedActionSummary"]) {
      expect(Object.keys(js?.schema?.properties?.[k] ?? {})).toEqual(["type"]);
    }
  });

  it("normalizes proposedOptions, strips non-universal actions, and redacts secrets", () => {
    const normalized = normalizeProposedOptions([
      { action: "custom_publish_action", label: "Custom action", outcomeSummary: "Should be rejected", recommended: false },
      { action: "delete_all", label: "Danger", outcomeSummary: "Should be rejected", recommended: false },
      {
        action: "resume_run", label: "재개 (token=abc123secret)", description: "Bearer supersecrettokenvalue",
        outcomeSummary: "api_key=mysecretkey99 복구 진행", recommended: true, recommendationReason: "sk-proj1234567890abcd 안전 재개",
      },
    ]);

    expect(normalized).toHaveLength(1);
    expect(normalized?.[0]?.action).toBe("resume_run");
    expect(normalized?.[0]?.label).not.toContain("abc123secret");
    expect(normalized?.[0]?.description).not.toContain("supersecrettokenvalue");
    expect(normalized?.[0]?.outcomeSummary).not.toContain("mysecretkey99");
    expect(normalized?.[0]?.recommendationReason).not.toContain("sk-proj1234567890abcd");
    expect(UNIVERSAL_GATE_A_CARD_ACTIONS).toEqual([
      "resume_run",
      "restart_from_start",
      "revise_input_retry",
      "replan_mission",
      "reassign_owner",
      "cancel_mission",
    ]);
  });

  it("builds strict P0-61 escalation card input and falls back deterministically on invalid or non-restartable Tier-2 options", () => {
    const { attempt, evidence } = mkEvidence("COLLECT_HTTP_404");
    const validCard = buildGateAEscalationCardInput({
      attempt,
      workflowId: randomUUID(),
      issueId: randomUUID(),
      evidence,
      verdictReason: "Source returned HTTP 404",
      proposedOptions: [
        {
          action: "revise_input_retry",
          label: "입력 수정 후 재시도",
          outcomeSummary: "새 URL을 입력받아 다시 실행합니다.",
          recommended: true,
          recommendationReason: "404 대상 수정 필요",
        },
        {
          action: "cancel_mission",
          label: "미션 취소",
          outcomeSummary: "미션을 종결합니다.",
          recommended: false,
        },
      ],
    });
    expect(createOperatorDecisionSchema.safeParse(validCard).success).toBe(true);
    expect(humanReviewPacketSchema.safeParse(validCard.definition.humanReview).success).toBe(true);
    expect(validCard.definition.options[0]?.facts[0]?.label).toBe("선택 시 결과");

    // Tier-2 proposes restart_from_start on COLLECT_HTTP_404 -> P0-61 rejects -> deterministic fallback
    const fallbackCard = buildGateAEscalationCardInput({
      attempt,
      workflowId: randomUUID(),
      issueId: null,
      evidence,
      verdictReason: "Tier-2 proposed invalid restart",
      proposedOptions: [
        {
          action: "restart_from_start",
          label: "처음부터 재시작",
          outcomeSummary: "새 실행을 시작합니다.",
          recommended: true,
        },
        {
          action: "cancel_mission",
          label: "미션 취소",
          outcomeSummary: "미션을 종결합니다.",
          recommended: false,
        },
      ],
    });
    expect(createOperatorDecisionSchema.safeParse(fallbackCard).success).toBe(true);
    expect(fallbackCard.definition.options.map((o) => o.id)).not.toContain("restart-workflow-from-start");
    expect(fallbackCard.definition.options.length).toBeGreaterThanOrEqual(2);
    expect(fallbackCard.continuationMode).toBe("none");
  });

  it("enforces Gate A flag matrix: default off, sharp anti-spam clamp, and double-lock shadow -> on", () => {
    const missionId = randomUUID();
    expect(getDecisionGateAMode(missionId)).toBe("off");
    expect(getEffectiveDecisionGateAMode(missionId)).toBe("off");
    expect(isDecisionGateAExecuteUnlocked()).toBe(false);

    // Master OFF forces off even if Gate A + sharp + execute are all set
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_MODE", "on");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_EXECUTE_ENABLED", "1");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "on");
    expect(getEffectiveDecisionGateAMode(missionId)).toBe("off");

    // Master ON, Sharp OFF -> fails closed to off (anti-spam)
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_ENABLED", "1");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "off");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_MODE", "shadow");
    expect(getEffectiveDecisionGateAMode(missionId)).toBe("off");

    // Sharp shadow + Gate A on WITHOUT EXECUTE_ENABLED -> clamped to shadow
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "shadow");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_MODE", "on");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_EXECUTE_ENABLED", "0");
    expect(getEffectiveDecisionGateAMode(missionId)).toBe("shadow");

    // Double-lock satisfied -> on
    vi.stubEnv("PAPERCLIP_DECISION_GATE_A_EXECUTE_ENABLED", "1");
    expect(getEffectiveDecisionGateAMode(missionId)).toBe("on");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "on");
    expect(getEffectiveDecisionGateAMode(missionId)).toBe("on");
  });
});
