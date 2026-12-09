import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents, companies, createDb, issues, missions, operatorDecisions, recoveryAnalyses,
  workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
} from "@paperwork/db";
import type { OperatorDecisionDefinition } from "@paperwork/shared/types/operator-decision";
import type { RecoveryOption, RecoveryRiskClass } from "@paperwork/shared/validators/recovery-option";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { loadOperatorDecisionProjection } from "../services/operator-decision-view.js";
import {
  buildRecoveryFailureFingerprint, RECOVERY_ANALYST_PROMPT_VERSION,
} from "../services/recovery/recovery-analyst-collect.js";
import { buildRecoveryAnalystPrompt, runRecoveryAnalysis } from "../services/recovery/recovery-analyst-run.js";
import {
  loadRecoveryCardOverlayFacts, overlayRecoveryAnalysisView, type RecoveryCardOverlayFacts,
} from "../services/recovery/recovery-card-overlay.js";
import { isStrippedSymptomText } from "../services/recovery/recovery-card-overlay-text.js";
import { TERMINAL_RECOVERY_ACTION_OPTIONS } from "../services/missions/terminal-recovery-card-options.js";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "../services/missions/mission-owner-human-input-card.js";

type OverlayRow = Parameters<typeof overlayRecoveryAnalysisView>[0];
type AnalystInput = Parameters<typeof buildRecoveryAnalystPrompt>[0];

const JARGON_SYMPTOM = "원천 RES-13806이 종결된 오너 언블록 앵커 3개 이후에도 막혀 있습니다";
const CANCEL_BOILERPLATE = "추가 복구를 중단하고 미션 또는 해당 복구 요청을 종료하도록 오너에게 지시합니다.";

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("card2-recovery-quality-");
  db = createDb(temp.connectionString);
}, 180_000);
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

function makeRecoveryOption(
  actionType: string, risk: RecoveryRiskClass, summary: string, expectedOutcome: string, why: string,
): RecoveryOption {
  return {
    optionId: `opt-${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    cause: { summary, fingerprint: "fp-card2", evidenceRefs: ["step:generate-image"] },
    previousAttempts: [], action: { type: actionType, args: {} }, preconditions: [],
    expectedOutcome, risk, executor: "system", needsHuman: risk === "high",
    whyThisResolvesCause: why, cost: { runs: 1, tokens: 100, externalCalls: 1 },
  };
}

function makeDefinition(symptom: string): OperatorDecisionDefinition {
  return {
    options: [
      { id: "resume-this-run", label: "실패 단계부터 재개", description: null, facts: [], evidenceRefs: [] },
      { id: "retry-revised-input", label: "입력 보완 후 재시도", description: null, facts: [], evidenceRefs: [] },
      { id: "cancel-mission", label: "미션 취소", description: CANCEL_BOILERPLATE, facts: [], evidenceRefs: [] },
    ],
    actions: [{ id: "choose", label: "선택", outcome: "submit", tone: "primary", requiresSelection: true }],
    selection: { min: 1, max: 1 },
    comment: { mode: "optional", label: "메모", placeholder: null, maxLength: 500 },
    approvedScope: ["mission-owner"], forbiddenScope: [],
    humanReview: {
      schemaVersion: "human-review-v1", decisionSubject: "미션 복구 방향 결정", symptom,
      evidence: [], interpretation: "자동 복구 한도에 도달했습니다.",
      impact: { ifApproved: "선택안 실행", ifRejected: "중단 유지", ifWrong: "추가 비용 발생" },
      unresolvedFacts: [], questions: [], recommendedNextStep: "상세 근거를 확인해 주세요.", requiredReviewer: "운영자",
    },
  };
}

function makeRow(definition: OperatorDecisionDefinition, description: string): OverlayRow {
  return {
    status: "pending", sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE,
    title: "미션 확인 필요", description,
    sourceContext: { missionId: randomUUID(), workflowRunId: randomUUID(), decisionKind: "escalate" },
    definition,
  } as unknown as OverlayRow;
}

function makeFacts(options: RecoveryOption[]): RecoveryCardOverlayFacts {
  return {
    analysis: { companyId: randomUUID(), missionId: randomUUID(), workflowRunId: randomUUID(), options },
    transitionDecision: null, transitionReason: null, transitionNextAction: null,
    transitionEvidence: null, failedStepSummaries: [],
  };
}

async function seedVersionedOverlayWorld() {
  const [company] = await db.insert(companies).values({
    name: `CARD2B ${randomUUID()}`, issuePrefix: `C2${randomUUID().replaceAll("-", "").slice(0, 7).toUpperCase()}`,
  }).returning();
  const [agent] = await db.insert(agents).values({ companyId: company!.id, name: "owner", status: "idle" }).returning();
  const [mission] = await db.insert(missions).values({
    companyId: company!.id, ownerAgentId: agent!.id, title: "Versioned overlay", status: "active",
  }).returning();
  const [workflow] = await db.insert(workflowDefinitions).values({
    companyId: company!.id, missionId: mission!.id, name: "Versioned WF", stepsJson: [{ id: "collect", type: "tool" }],
  }).returning();
  const [run] = await db.insert(workflowRuns).values({
    workflowId: workflow!.id, companyId: company!.id, missionId: mission!.id, status: "failed", triggeredBy: "test",
  }).returning();
  const [issue] = await db.insert(issues).values({
    companyId: company!.id, missionId: mission!.id, title: "Collect source", status: "blocked", assigneeAgentId: agent!.id,
  }).returning();
  const [stepRun] = await db.insert(workflowStepRuns).values({
    workflowRunId: run!.id, stepId: "collect", issueId: issue!.id, status: "failed",
  }).returning();
  return { company: company!, agent: agent!, mission: mission!, run: run!, issue: issue!, stepRun: stepRun! };
}

describe("CARD-2 Gate 3 recovery content quality", () => {
  it("requires plain Korean evidence-first analyst output and forbids internal jargon", () => {
    const input = { failure: { fingerprint: "fp-card2" } } as unknown as AnalystInput;
    const prompt = buildRecoveryAnalystPrompt(input);
    expect(prompt.systemPrompt).toContain("human operators");
    expect(prompt.systemPrompt).not.toContain("in shadow mode");
    expect(prompt.systemPrompt).toContain("cause.summary");
    expect(prompt.systemPrompt).toContain("expectedOutcome");
    expect(prompt.systemPrompt).toContain("whyThisResolvesCause");
    expect(prompt.systemPrompt).toContain("plain Korean");
    expect(prompt.systemPrompt).toContain("HTTP status");
    for (const jargon of ["오너 언블록 앵커", "원천 RES-", "오너에게 지시합니다"]) {
      expect(prompt.systemPrompt).toContain(jargon);
    }
  });

  it("appends the ko-v1 prompt version to recovery failure fingerprints", () => {
    const fingerprint = buildRecoveryFailureFingerprint({ stepId: "collect", errorCode: "http-502", resourceRef: "res-1" });
    expect(fingerprint).toBe(`collect|http-502|res-1|${RECOVERY_ANALYST_PROMPT_VERSION}`);
    expect(fingerprint.length).toBeLessThanOrEqual(500);
  });

  it("strips internal jargon without treating the mission-owner decision heading as a symptom", () => {
    expect(isStrippedSymptomText(JARGON_SYMPTOM)).toBe(true);
    expect(isStrippedSymptomText("자동으로 계속할 수 없습니다. 사람 확인이 필요합니다.")).toBe(true);
    expect(isStrippedSymptomText("미션 오너의 사람 결정 요청")).toBe(false);
  });

  it("overlays high-risk-only cause summaries and option context without recommending high risk", () => {
    const cause = "generate-image 어댑터가 adapterConfig 필드 누락으로 HTTP 422를 반환했습니다.";
    const high = makeRecoveryOption(
      "cancel_mission", "high", cause,
      "추가 실행을 중단하고 미션을 안전하게 종료합니다.",
      "동일한 422가 반복되어 자동 재시도는 원인을 해소하지 못합니다.",
    );
    const result = overlayRecoveryAnalysisView(makeRow(makeDefinition(JARGON_SYMPTOM), JARGON_SYMPTOM), makeFacts([high]));
    expect(result).not.toBeNull();
    expect(result!.description).toContain("HTTP 422");
    expect(result!.description).not.toContain("원천 RES-");
    expect(result!.description).not.toContain("오너 언블록 앵커");
    expect(result!.definition.humanReview?.symptom).toContain("HTTP 422");
    expect(result!.definition.humanReview?.interpretation).toContain("HTTP 422");
    const cancel = result!.definition.options.find((opt) => opt.id === "cancel-mission");
    expect(cancel?.description).toContain("추가 실행을 중단");
    expect(cancel?.description).toContain("422");
    expect(cancel?.description).not.toContain("오너에게 지시합니다");
    expect(result!.definition.options.some((opt) => opt.recommended === true)).toBe(false);
  });

  it("keeps low-risk recommendation and overlays Korean cause plus option context", () => {
    const cause = "generate-image 외부 이미지 API가 HTTP 502로 일시 실패했습니다.";
    const low = makeRecoveryOption(
      "retry_source_issue", "low", cause,
      "완료된 단계를 보존하고 실패 단계만 재실행합니다.",
      "일시적인 502 응답이므로 동일 입력 재시도가 원인을 해소합니다.",
    );
    const result = overlayRecoveryAnalysisView(makeRow(makeDefinition(JARGON_SYMPTOM), JARGON_SYMPTOM), makeFacts([low]));
    expect(result).not.toBeNull();
    expect(result!.description).toContain("HTTP 502");
    expect(result!.definition.humanReview?.interpretation).toContain("HTTP 502");
    const recommended = result!.definition.options.filter((opt) => opt.recommended === true);
    expect(recommended).toHaveLength(1);
    expect(recommended[0]?.id).toBe("resume-this-run");
    expect(recommended[0]?.recommendationReason).toContain("동일 입력 재시도");
    expect(recommended[0]?.description).toContain("완료된 단계를 보존");
    expect(recommended[0]?.description).toContain("502");
  });

  it("ignores unversioned legacy overlay rows and coexists with a fresh ko-v1 analysis", async () => {
    const w = await seedVersionedOverlayWorld();
    const target = {
      companyId: w.company.id, missionId: w.mission.id, workflowRunId: w.run.id, stepRunId: w.stepRun.id,
      stepId: "collect", errorCode: "http-502", resourceRef: w.issue.id,
    };
    const legacyFingerprint = `collect|http-502|${w.issue.id}`;
    const versionedFingerprint = buildRecoveryFailureFingerprint(target);
    expect(versionedFingerprint).toBe(`${legacyFingerprint}|ko-v1`);
    const legacyOption = makeRecoveryOption(
      "retry_source_issue", "low", "Legacy English collect failure",
      "Retry the failed step.", "Legacy English rationale.",
    );
    await db.insert(recoveryAnalyses).values({
      companyId: w.company.id, missionId: w.mission.id, workflowRunId: w.run.id,
      fingerprint: legacyFingerprint, options: [legacyOption], model: "legacy-english", durationMs: 1,
      status: "completed", shadow: false,
    });
    const [card] = await db.insert(operatorDecisions).values({
      companyId: w.company.id, requestKey: `moi1:${randomUUID()}`, requestHash: "hash-versioned-overlay",
      status: "pending", priority: "high", interactionType: "single_select",
      title: "미션 확인 필요", description: JARGON_SYMPTOM,
      sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: randomUUID(),
      sourceContext: { missionId: w.mission.id, workflowRunId: w.run.id, decisionKind: "escalate" },
      definition: makeDefinition(JARGON_SYMPTOM), issueId: w.issue.id, requestedByAgentId: w.agent.id,
    }).returning();

    const legacyFacts = await loadRecoveryCardOverlayFacts(db, [card!]);
    expect(legacyFacts.has(card!.id)).toBe(false);
    const legacyProjection = await loadOperatorDecisionProjection(db, card!);
    expect(legacyProjection.view.description).toBe(JARGON_SYMPTOM);
    expect(legacyProjection.view.definition.options.some((opt) => opt.recommended)).toBe(false);

    const koOption = makeRecoveryOption(
      "retry_source_issue", "low", "collect 외부 API가 HTTP 502로 일시 실패했습니다.",
      "완료된 단계를 보존하고 실패 단계만 재실행합니다.",
      "일시적인 502 응답이므로 동일 입력 재시도가 원인을 해소합니다.",
    );
    koOption.cause.fingerprint = versionedFingerprint;
    let calls = 0;
    const result = await runRecoveryAnalysis(db, target, {
      shadow: false,
      modelConfig: { baseUrl: "https://llm.example", apiKey: "test-key", model: "test-model" },
      callModel: async () => {
        calls += 1;
        return {
          parsedJson: { options: [koOption] }, rawText: "{}", model: "test-model", usage: null, latencyMs: 1, attempts: 1,
        };
      },
    });
    expect(result).toMatchObject({ status: "completed", deduplicated: false, fingerprint: versionedFingerprint });
    expect(calls).toBe(1);
    const rows = await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, w.mission.id));
    expect(rows.map((row) => row.fingerprint).sort()).toEqual([legacyFingerprint, versionedFingerprint].sort());

    const facts = await loadRecoveryCardOverlayFacts(db, [card!]);
    expect(facts.get(card!.id)?.analysis?.workflowRunId).toBe(w.run.id);
    const projection = await loadOperatorDecisionProjection(db, card!);
    expect(projection.view.description).toContain("HTTP 502");
    expect(projection.view.description).not.toContain("Legacy English");
    const recommended = projection.view.definition.options.filter((opt) => opt.recommended === true);
    expect(recommended).toHaveLength(1);
    expect(recommended[0]?.id).toBe("resume-this-run");
  });

  it("removes mechanical owner-ordering copy from terminal recovery options", () => {
    expect(JSON.stringify(TERMINAL_RECOVERY_ACTION_OPTIONS)).not.toContain("오너에게 지시합니다");
  });
});
