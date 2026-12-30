// Stage 26 Wave 3: human_wait decision card creator.
// Bridges WorkflowHumanWaitDecisionTemplate into a structured operator_decisions card — template
// fields map 1:1 into title/description/option labels/facts, authority stays in
// operator_decisions.result (rule 8: preset metadata, never execution authority).
// [APPROVAL-GATE-1224] 카드는 항상 humanReview 패킷을 싣고(구조화 데이터만 조립), run 행이 살아 있으면
// targetSnapshot 에 run 결속을 붙인다(끝난 run 카드는 sweep 회수·resolve 409). 기존 카드는 엔진 카드
// 규칙/5b 되살리기(human-wait-engine-card.ts)로 정산한다.
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { companies, issueWorkProducts, issues, operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns } from "@paperwork/db";
import type { CreateOperatorDecisionInput, OperatorDecisionDefinition } from "@paperwork/shared/types/operator-decision";
import type { HumanReviewPacketInput } from "@paperwork/shared";
import type { WorkflowHumanWaitDecisionTemplate } from "@paperwork/shared/validators/workflow";
import { loadCompanySystemLanguage, type SystemLanguage } from "../missions/system-language.js";
import { validateAndHashOperatorDecisionCreate } from "../operator-decision-result.js";
import { assertOperatorDecisionMissionsOpen, lockOperatorDecisionMissionFences } from "../missions/operator-decision-mission-scope.js";
import {
  buildHumanWaitRequestKey, parseHumanWaitStepKeyFromRequestKey, readHumanWaitStepDefinition,
  readHumanWaitTimeoutMinutes, readHumanWaitTemplateFact, settleExistingHumanWaitCard,
  settlePreexistingHumanWaitCard, HUMAN_WAIT_SOURCE_TYPE, type HumanWaitRequestKeyParams,
} from "./human-wait-engine-card.js";
export { HUMAN_WAIT_SOURCE_TYPE, buildHumanWaitRequestKey, type HumanWaitRequestKeyParams } from "./human-wait-engine-card.js";

const APPROVE_OPTION_ID = "approve";
const REJECT_OPTION_ID = "reject";
const SUBMIT_ACTION_ID = "submit";
const DEFAULT_APPROVAL_LABEL = "Approve";
const DEFAULT_REJECT_LABEL = "Reject";
const DEFAULT_ISSUE_PREFIX = "PAP";
const HTTP_URL = /^https?:\/\//;
const clip = (value: string, max: number): string => value.length > max ? value.slice(0, max) : value;

/** 제출 액션 문구는 선택지 라벨과 무관하게 회사 시스템 언어만 따른다(ko 외에는 영어). */
function submitActionLabel(language: SystemLanguage): string {
  return language === "ko" ? "제출" : "Submit";
}

export interface HumanWaitDecisionCardParams extends HumanWaitRequestKeyParams {
  missionId: string | null;
  issueId: string | null;
  stepName: string;
  decisionTemplate: WorkflowHumanWaitDecisionTemplate | null;
}

/** CreateOperatorDecisionInput plus the owning company for scoped inserts. */
export type HumanWaitDecisionCardInput = CreateOperatorDecisionInput & { companyId: string };

/** 카드 확정 결과. 기존 카드는 사전 정산(settlePreexistingHumanWaitCard)이 run 상태 확인 전에 그대로 반환하며, card=null 대기 분기는 생성 경로(기존 카드 없음)에서만 run 행이 살아 있는데 running 이 아닐 때 든다. */
export type HumanWaitDecisionCardResult = { card: typeof operatorDecisions.$inferSelect; created: boolean } | { card: null; created: false; requestKey: string };

/** Preset template metadata becomes structured option facts (known status), never prose choices. */
function templateFacts(template: WorkflowHumanWaitDecisionTemplate): OperatorDecisionDefinition["options"][number]["facts"] {
  const facts: OperatorDecisionDefinition["options"][number]["facts"] = [];
  if (template.requiredRole != null && template.requiredRole !== "") {
    facts.push({ label: "Required role", value: template.requiredRole, status: "known" });
  }
  if (template.timeoutMinutes != null) {
    facts.push({ label: "Timeout", value: `${template.timeoutMinutes} minutes`, status: "known" });
  }
  return facts;
}

/** human_wait 템플릿을 엄격한 operator_decisions create 페이로드로 1:1 매핑한다(검증·해싱은 삽입 시). */
export function buildHumanWaitDecisionInput(
  params: HumanWaitDecisionCardParams,
  language: SystemLanguage = "en",
): HumanWaitDecisionCardInput {
  const template = params.decisionTemplate ?? {};
  const allowReject = template.allowReject !== false;
  const approvalLabel = template.approvalLabel ?? DEFAULT_APPROVAL_LABEL;
  const rejectLabel = template.rejectLabel ?? DEFAULT_REJECT_LABEL;
  const facts = templateFacts(template);
  const options = [
    { id: APPROVE_OPTION_ID, label: approvalLabel, description: null, facts, evidenceRefs: [] },
    ...(allowReject ? [{ id: REJECT_OPTION_ID, label: rejectLabel, description: null, facts, evidenceRefs: [] }] : []),
  ];
  const definition: OperatorDecisionDefinition = {
    options,
    actions: [{
      id: SUBMIT_ACTION_ID, label: clip(submitActionLabel(language), 80),
      outcome: "submit", tone: "primary", requiresSelection: true,
    }],
    selection: { min: 1, max: 1 },
    // Enabled comment mode requires a non-null label and positive max length (commentSchema).
    comment: { mode: "optional", label: "Comment", placeholder: null, maxLength: 2_000 },
    approvedScope: [],
    forbiddenScope: [],
    humanReview: null,
  };
  return {
    companyId: params.companyId,
    schemaVersion: 1,
    requestKey: buildHumanWaitRequestKey(params),
    priority: "high",
    interactionType: "single_select",
    title: clip(template.title ?? `Human approval: ${params.stepName}`, 200),
    description: clip(
      template.prompt ?? `Step "${params.stepName}" is waiting for a human decision before the workflow can continue.`,
      4_000,
    ),
    sourceType: HUMAN_WAIT_SOURCE_TYPE,
    sourceId: clip(`${params.workflowRunId}:${params.stepKey}`, 200),
    sourceContext: {
      missionId: params.missionId,
      workflowId: null,
      workflowRunId: params.workflowRunId,
      artifactRefs: [],
      // generation rides the schema-validated currentness snapshot, not free-form metadata.
      targetSnapshot: { executionGeneration: params.generation },
    },
    definition,
    issueId: params.issueId,
    continuationMode: params.issueId ? "issue_current_assignee" : "none",
  };
}

/** 서버가 직접 쓰는 패킷 문구 — 회사 언어(ko)일 때만 한국어(구조화 값만 대입, 파싱 없음). */
function buildPacketTexts(language: SystemLanguage, input: {
  stepName: string; workflowName: string; runId: string; dependencyCount: number; timeoutMinutes: number | null;
}) {
  const ko = language === "ko";
  const depClause = input.dependencyCount > 0
    ? (ko ? ` (의존 산출물 ${input.dependencyCount}건)` : ` (dependency work products: ${input.dependencyCount})`)
    : (ko ? " (기록된 의존 산출물 없음)" : " (no dependency work products recorded)");
  const timeoutClause = input.timeoutMinutes != null ? (ko
    ? ` 설정된 제한시간 ${input.timeoutMinutes}분은 표시용입니다.`
    : ` The configured ${input.timeoutMinutes}-minute timeout is display-only.`) : "";
  return {
    symptom: ko ? `워크플로 "${input.workflowName}" 실행이 "${input.stepName}" 단계에서 사람 결정을 기다립니다.`
      : `Workflow "${input.workflowName}" run is waiting for a human decision at step "${input.stepName}".`,
    interpretation: ko
      ? `워크플로 "${input.workflowName}" 실행 ${input.runId}가 "${input.stepName}" 단계에 도달해 진행을 위한 사람 승인을 기다립니다${depClause}.${timeoutClause}`
      : `Workflow "${input.workflowName}" run ${input.runId} reached step "${input.stepName}" and is waiting for human approval before continuing${depClause}.${timeoutClause}`,
    ifApproved: ko ? `"${input.stepName}" 단계가 완료되고 실행이 다음 단계를 이어갑니다.`
      : `Step "${input.stepName}" completes and the run continues with its next steps.`,
    ifRejected: ko ? `"${input.stepName}" 단계가 실패하고 실행이 실패로 종료됩니다.`
      : `Step "${input.stepName}" fails and the run ends as failed.`,
    ifWrong: ko ? "의도하지 않은 실행 경로가 확정되어 이후 작업에 영향을 줄 수 있습니다."
      : "An unintended execution path may be committed and affect downstream work.",
    nextStep: ko ? "증거와 실행 화면을 확인한 뒤 승인 또는 거절을 제출하세요." : "Review the evidence and the run screen, then submit approve or reject.",    reviewer: ko ? "회사 관리자(보드)" : "Company admin (board)",
    runLinkLabel: ko ? "워크플로 실행 화면" : "Workflow run screen",
    runLinkLocation: ko ? `워크플로 실행 ${input.runId}` : `workflow run ${input.runId}`,
    runLinkDescription: ko ? "이 실행의 단계 상태를 확인합니다." : "Inspect this run's step states.",
    productLocation: (stepId: string, issue: string) => ko ? `워크플로 단계 ${stepId} / 이슈 ${issue}` : `workflow step ${stepId} / issue ${issue}`,
    productDescription: (type: string) => ko ? `산출물(${type})` : `work product (${type})`,
  };
}

interface HumanWaitCardEnrichment {
  packet: HumanReviewPacketInput;
  /** run 행이 이 회사에 존재할 때만 결속한다(없으면 무결속 스냅샷 유지). status 는 같은 쿼리에서 읽은 실제 상태. */
  boundRun: { id: string; status: string } | null;
  /** 패킷 문구와 제출 액션 라벨이 함께 쓰는 단일 회사 언어 조회 결과. */
  language: SystemLanguage;
}

/**
 * [패킷 1] 구조화 데이터만으로 humanReviewPacketSchema 패킷을 만든다(템플릿 제목/프롬프트는 카드
 * title/description·팩트에 반영됨). evidence 는 항상 실행 화면 링크 1건을 포함하고, run/회사 행이
 * 없으면 기본값으로 동작한다(테스트 무작위 run id — 산출물 부재는 카드 생성을 깨지 않는다).
 */
async function buildHumanWaitCardEnrichment(
  db: Db,
  companyId: string,
  create: CreateOperatorDecisionInput,
): Promise<HumanWaitCardEnrichment> {
  const language = await loadCompanySystemLanguage(db, companyId);
  const [company] = await db.select({ issuePrefix: companies.issuePrefix }).from(companies)
    .where(eq(companies.id, companyId)).limit(1);
  const issuePrefix = company?.issuePrefix ?? DEFAULT_ISSUE_PREFIX;
  const runId = create.sourceContext.workflowRunId ?? null;
  const generation = create.sourceContext.targetSnapshot?.executionGeneration ?? null;
  const stepKey = runId != null && generation != null
    ? parseHumanWaitStepKeyFromRequestKey(create.requestKey, companyId, runId, generation)
    : null;
  let workflowName: string | null = null;
  let stepDefinition: { name: string | null; dependencies: string[] } | null = null;
  let boundRun: { id: string; status: string } | null = null;
  if (runId != null) {
    // run 행은 정의 FK 로 항상 정의와 함께 존재한다 — 1회 조인으로 회사 스코프와 run 상태까지 함께 읽는다.
    const [runJoin] = await db.select({ companyId: workflowRuns.companyId, name: workflowDefinitions.name, stepsJson: workflowDefinitions.stepsJson, status: workflowRuns.status })
      .from(workflowRuns)
      .innerJoin(workflowDefinitions, and(eq(workflowDefinitions.id, workflowRuns.workflowId), eq(workflowDefinitions.companyId, companyId)))
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.companyId, companyId))).limit(1);
    if (runJoin != null) {
      boundRun = { id: runId, status: runJoin.status };
      workflowName = runJoin.name ?? null;
      if (stepKey != null) stepDefinition = readHumanWaitStepDefinition(runJoin.stepsJson, stepKey);
    }
  }
  // 의존 단계의 이슈 산출물만 증거로 모은다(패킷은 표시용 — 권위는 카드 result 행에만 있다).
  const depStepRuns = runId != null && stepDefinition && stepDefinition.dependencies.length > 0
    ? await db.select({ stepId: workflowStepRuns.stepId, issueId: workflowStepRuns.issueId })
      .from(workflowStepRuns)
      .where(and(eq(workflowStepRuns.workflowRunId, runId), inArray(workflowStepRuns.stepId, stepDefinition.dependencies)))
    : [];
  const issueIds = [...new Set(depStepRuns.flatMap((row) => (row.issueId ? [row.issueId] : [])))];
  const products = issueIds.length > 0
    ? await db.select({ issueId: issueWorkProducts.issueId, title: issueWorkProducts.title, url: issueWorkProducts.url, type: issueWorkProducts.type })
      .from(issueWorkProducts)
      .where(and(eq(issueWorkProducts.companyId, companyId), inArray(issueWorkProducts.issueId, issueIds), eq(issueWorkProducts.status, "active")))
      .limit(19)
    : [];
  const identifierByIssueId = new Map(issueIds.length > 0
    ? (await db.select({ id: issues.id, identifier: issues.identifier }).from(issues)
      .where(inArray(issues.id, issueIds))).map((row) => [row.id, row.identifier ?? row.id] as const)
    : []);
  const stepIdByIssueId = new Map(depStepRuns.flatMap((row) => (row.issueId ? [[row.issueId, row.stepId] as const] : [])));
  const parsedTimeout = readHumanWaitTimeoutMinutes(create);
  const requiredRole = readHumanWaitTemplateFact(create, "Required role");
  const texts = buildPacketTexts(language, {
    stepName: stepDefinition?.name ?? stepKey ?? (language === "ko" ? "대기 중인 단계" : "the waiting step"),
    workflowName: workflowName ?? (language === "ko" ? "알 수 없는 워크플로" : "Unknown workflow"),
    runId: runId ?? "",
    dependencyCount: products.length,
    timeoutMinutes: parsedTimeout,
  });
  const evidence: HumanReviewPacketInput["evidence"] = [
    { label: clip(texts.runLinkLabel, 160), href: `/${issuePrefix}/workflows`,
      location: clip(texts.runLinkLocation, 300), description: clip(texts.runLinkDescription, 1_000) },
    ...products.map((product) => ({
      // 빈 제목 산출물도 스키마(label min 1)를 통과해야 카드 생성이 깨지지 않는다 — 유형 문구로 대체.
      label: clip(product.title.trim(), 160) || clip(texts.productDescription(product.type), 160),
      href: product.url != null && (product.url.startsWith("/") || HTTP_URL.test(product.url))
        ? clip(product.url, 2_000) : `/issues/${product.issueId}`,
      location: clip(texts.productLocation(stepIdByIssueId.get(product.issueId) ?? stepKey ?? "-",
        identifierByIssueId.get(product.issueId) ?? product.issueId), 300),
      description: clip(texts.productDescription(product.type), 1_000),
    })),
  ];
  return {
    boundRun,
    language,
    packet: {
      schemaVersion: "human-review-v1",
      symptom: clip(texts.symptom, 240),
      decisionSubject: clip(create.title, 300),
      evidence,
      interpretation: clip(texts.interpretation, 4_000),
      impact: { ifApproved: clip(texts.ifApproved, 2_000), ifRejected: clip(texts.ifRejected, 2_000), ifWrong: clip(texts.ifWrong, 2_000) },
      unresolvedFacts: [],
      questions: [],
      recommendedNextStep: clip(texts.nextStep, 2_000),
      requiredReviewer: clip(requiredRole ?? texts.reviewer, 200),
    },
  };
}

/** 패킷을 definition 에 싣고, run 결속이 확인될 때만 targetSnapshot 에 run 식별을 더한다. */
function withHumanWaitEnrichment(
  create: CreateOperatorDecisionInput,
  enrichment: HumanWaitCardEnrichment,
): CreateOperatorDecisionInput {
  const snapshot = create.sourceContext.targetSnapshot ?? undefined;
  return {
    ...create,
    sourceContext: {
      ...create.sourceContext,
      ...(snapshot != null ? {
        targetSnapshot: enrichment.boundRun != null
          ? { ...snapshot, workflowRunId: enrichment.boundRun.id, workflowRunStatus: enrichment.boundRun.status }
          : snapshot,
      } : {}),
    },
    definition: { ...create.definition, humanReview: enrichment.packet },
  };
}

/** 제출 액션 라벨만 회사 언어로 맞춘다. 선택지 id/라벨·액션 id·outcome·선택 규칙은 그대로 둔다. */
function withHumanWaitSubmitLabel(
  create: CreateOperatorDecisionInput,
  language: SystemLanguage,
): CreateOperatorDecisionInput {
  const label = clip(submitActionLabel(language), 80);
  return {
    ...create,
    definition: {
      ...create.definition,
      actions: create.definition.actions.map((action) =>
        action.id === SUBMIT_ACTION_ID ? { ...action, label } : action),
    },
  };
}

/**
 * Idempotent insert-or-return-existing keyed by (companyId, requestKey) — concurrent
 * inserters lose the ON CONFLICT race atomically and read back the winner's row.
 * Existing cards settle through the shared engine-card rule via the early settle
 * (S3-3 2, no content queries) and return before the run-status check, so the card=null
 * pause (S3-3 3) applies only on the create path (no preexisting card) when the bound
 * run is not running. Request key of a newly created card is unchanged. 제출 액션 라벨만 회사 언어로 새로 만들 카드에 반영한다(기존 카드는 앞선 정산에서 그대로 반환된다).
 */
export async function ensureHumanWaitDecisionCard(
  db: Db,
  input: HumanWaitDecisionCardInput,
): Promise<HumanWaitDecisionCardResult> {
  const { companyId, ...create } = input;
  const settled = await settlePreexistingHumanWaitCard(db, companyId, create);
  if (settled != null) return settled;
  const enrichment = await buildHumanWaitCardEnrichment(db, companyId, create);
  // [S3-3 3] run 행이 살아 있는데 running 이 아니면 카드 없이 대기한다(스텝 기록 없음).
  if (enrichment.boundRun != null && enrichment.boundRun.status !== "running") return { card: null, created: false, requestKey: create.requestKey };
  const localized = withHumanWaitSubmitLabel(create, enrichment.language);
  const enriched = withHumanWaitEnrichment(localized, enrichment);
  const { requestHash } = validateAndHashOperatorDecisionCreate(enriched);
  return db.transaction(async (tx) => {
    const fenceMissionIds = await lockOperatorDecisionMissionFences(tx, companyId, enriched);
    const existingBefore = await tx.select().from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, companyId),
      eq(operatorDecisions.requestKey, enriched.requestKey),
    ));
    if (existingBefore[0]) return { card: await settleExistingHumanWaitCard(tx, existingBefore[0]), created: false };
    await assertOperatorDecisionMissionsOpen(tx, companyId, fenceMissionIds);
    // enriched 는 검증된 CreateOperatorDecisionInput 과 열 구성이 1:1 이다 — 얕은 확산으로 삽입한다.
    const [inserted] = await tx.insert(operatorDecisions).values({
      companyId, ...enriched, requestHash,
    }).onConflictDoNothing({
      target: [operatorDecisions.companyId, operatorDecisions.requestKey],
    }).returning();
    if (inserted) return { card: inserted, created: true };
    const [existing] = await tx.select().from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, companyId),
      eq(operatorDecisions.requestKey, enriched.requestKey),
    ));
    if (!existing) throw new Error(`human wait decision card missing after conflict: ${enriched.requestKey}`);
    return { card: await settleExistingHumanWaitCard(tx, existing), created: false };
  });
}
