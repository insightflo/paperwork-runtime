import { and, asc, desc, eq, inArray, like, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import {
  operatorDecisions, recoveryAnalyses, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import type { OperatorDecisionDefinition, OperatorDecisionOption } from "@paperwork/shared/types/operator-decision";
import type { RecoveryOption } from "@paperwork/shared/validators/recovery-option";
import { contextualizeEscalationFailure } from "../missions/escalation-card-context.js";
import { MISSION_OWNER_DECISION_SOURCE } from "../missions/mission-owner-decision-contract.js";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "../missions/mission-owner-human-input-card.js";
import { OWNER_HUMAN_SOURCE } from "../missions/owner-human-request-contract.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_ID } from "../missions/workflow-restart-option.js";
import { RECOVERY_ANALYST_PROMPT_VERSION } from "./recovery-analyst-collect.js";
import { revalidateRecoveryOptionRisk } from "./recovery-risk-table.js";
import {
  applyRecoveryAnalysisTextOverlay, isStrippedSymptomText, matchAdmittedOptionId,
} from "./recovery-card-overlay-text.js";

type OperatorDecisionRow = typeof operatorDecisions.$inferSelect;
type RecoveryAnalysisSlice = Pick<typeof recoveryAnalyses.$inferSelect, "companyId" | "missionId" | "workflowRunId" | "options">;

export type RecoveryCardOverlayFacts = {
  analysis: RecoveryAnalysisSlice | null; transitionDecision: string | null; transitionReason: string | null;
  transitionNextAction: string | null; transitionEvidence: string | null; failedStepSummaries: string[];
};
export type RecoveryCardOverlayResult = { title: string; description: string | null; definition: OperatorDecisionDefinition };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESTART_ID = WORKFLOW_RESTART_FROM_START_OPTION_ID;
const NON_DESCRIPTIVE_EVENT_REASONS = new Set([MISSION_OWNER_DECISION_SOURCE, OWNER_HUMAN_SOURCE, "owner_human_request"]);
const ESCALATION_OPTION_IDS = new Set(["resume-this-run", "retry-revised-input", "reassign-owner", "replan-mission", "cancel-mission", "replay-publish-intent", RESTART_ID]);
const asUuid = (v: unknown): string | null =>
  typeof v === "string" && UUID_RE.test(v.trim()) ? v.trim() : null;
const nonEmpty = (v: unknown): string | null =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
const clip = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…` : s;

function normalizeDecisionKind(value: unknown): string | null {
  const raw = nonEmpty(value)?.toLowerCase() ?? null;
  if (!raw) return null;
  return raw.startsWith("decision:") ? raw.slice("decision:".length) : raw;
}

function readSourceMeta(row: OperatorDecisionRow) {
  const ctx = row.sourceContext && typeof row.sourceContext === "object" && !Array.isArray(row.sourceContext)
    ? (row.sourceContext as unknown as Record<string, unknown>) : null;
  const rawRunId = nonEmpty(ctx?.workflowRunId);
  return {
    missionId: asUuid(ctx?.missionId),
    workflowRunId: asUuid(rawRunId),
    hasWorkflowRunId: rawRunId !== null,
    decisionKind: normalizeDecisionKind(ctx?.decisionKind),
  };
}

function isEscalationTargetCard(
  row: OperatorDecisionRow, facts: RecoveryCardOverlayFacts,
  options: readonly OperatorDecisionOption[], symptomText: string | null | undefined,
): boolean {
  const kind = readSourceMeta(row).decisionKind;
  if (kind === "request_input" || kind === "choice") return false;
  if (kind === "escalate") return true;
  const transitionKind = normalizeDecisionKind(facts.transitionDecision);
  if (transitionKind === "request_input" || transitionKind === "choice") return false;
  if (transitionKind === "escalate") return true;
  // Unknown kind fails closed unless the card both carries escalation options and stripped fallback copy.
  return options.some((o) => ESCALATION_OPTION_IDS.has(o.id))
    && (isStrippedSymptomText(row.description) || isStrippedSymptomText(symptomText));
}

function extractStepSummary(row: {
  stepId: string; lastDispatchErrorSummary: string | null; metadata: Record<string, unknown>;
}): string | null {
  const meta = row.metadata ?? {};
  const err = nonEmpty(row.lastDispatchErrorSummary) ?? nonEmpty(meta.error)
    ?? nonEmpty(meta.failureReason) ?? nonEmpty(meta.reason);
  return err ? `${row.stepId}: ${err}` : null;
}

/** Batch-load completed live recovery_analyses + legacy transition/step context for pending owner cards (zero N+1). */
export async function loadRecoveryCardOverlayFacts(
  db: Db, rows: readonly OperatorDecisionRow[],
): Promise<Map<string, RecoveryCardOverlayFacts>> {
  const out = new Map<string, RecoveryCardOverlayFacts>();
  const candidates = rows.filter(
    (r) => r.status === "pending" && r.sourceType === MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE,
  );
  if (candidates.length === 0) return out;

  const metaById = new Map(candidates.map((r) => [r.id, readSourceMeta(r)]));
  const companyIds = [...new Set(candidates.map((r) => r.companyId).filter((v) => UUID_RE.test(v)))];
  const missionIds = [...new Set(candidates.map((r) => metaById.get(r.id)?.missionId).filter((v): v is string => Boolean(v)))];
  const runIds = [...new Set(candidates.map((r) => metaById.get(r.id)?.workflowRunId).filter((v): v is string => Boolean(v)))];
  const eventIds = [...new Set(candidates.map((r) => asUuid(r.sourceId)).filter((v): v is string => Boolean(v)))];
  if (companyIds.length === 0) return out;

  const [analysisRows, eventRows, failedSteps] = await Promise.all([
    missionIds.length > 0 ? db.select({
      companyId: recoveryAnalyses.companyId, missionId: recoveryAnalyses.missionId,
      workflowRunId: recoveryAnalyses.workflowRunId, options: recoveryAnalyses.options,
    }).from(recoveryAnalyses).where(and(
      inArray(recoveryAnalyses.companyId, companyIds), inArray(recoveryAnalyses.missionId, missionIds),
      eq(recoveryAnalyses.status, "completed"), eq(recoveryAnalyses.shadow, false),
      like(recoveryAnalyses.fingerprint, `%|${RECOVERY_ANALYST_PROMPT_VERSION}`),
    )).orderBy(desc(recoveryAnalyses.createdAt), desc(recoveryAnalyses.id)) : Promise.resolve([]),
    eventIds.length > 0 ? db.select({
      id: workflowTransitionEvents.id, companyId: workflowTransitionEvents.companyId,
      decision: workflowTransitionEvents.decision, reason: workflowTransitionEvents.reason, payload: workflowTransitionEvents.payload,
    }).from(workflowTransitionEvents).where(and(
      inArray(workflowTransitionEvents.companyId, companyIds), inArray(workflowTransitionEvents.id, eventIds),
    )) : Promise.resolve([]),
    runIds.length > 0 ? db.select({
      companyId: workflowRuns.companyId, workflowRunId: workflowStepRuns.workflowRunId,
      stepId: workflowStepRuns.stepId, lastDispatchErrorSummary: workflowStepRuns.lastDispatchErrorSummary, metadata: workflowStepRuns.metadata,
    }).from(workflowStepRuns).innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
      .where(and(inArray(workflowRuns.companyId, companyIds), inArray(workflowStepRuns.workflowRunId, runIds), eq(workflowStepRuns.status, "failed")))
      .orderBy(sql`${workflowStepRuns.lastDispatchErrorAt} DESC NULLS LAST`, asc(workflowStepRuns.stepId)) : Promise.resolve([]),
  ]);

  // Single O(1) index: run-scoped rows keyed by runId, mission-only rows keyed by "" (zero cross-run bleed).
  const analysisByKey = new Map<string, RecoveryAnalysisSlice>();
  for (const a of analysisRows) {
    if (!Array.isArray(a.options) || a.options.length === 0) continue;
    const key = `${a.companyId}|${a.missionId}|${a.workflowRunId ?? ""}`;
    if (!analysisByKey.has(key)) analysisByKey.set(key, a);
  }
  const eventByKey = new Map(eventRows.map((e) => [`${e.companyId}|${e.id}`, e]));
  const stepSummariesByKey = new Map<string, string[]>();
  for (const step of failedSteps) {
    const summary = extractStepSummary(step);
    if (!summary) continue;
    const key = `${step.companyId}|${step.workflowRunId}`;
    const list = stepSummariesByKey.get(key) ?? [];
    if (list.length < 4) list.push(summary);
    stepSummariesByKey.set(key, list);
  }

  for (const row of candidates) {
    const meta = metaById.get(row.id) ?? { missionId: null, workflowRunId: null, hasWorkflowRunId: false, decisionKind: null };
    const matchedAnalysis = meta.missionId && !(meta.hasWorkflowRunId && meta.workflowRunId === null)
      ? analysisByKey.get(`${row.companyId}|${meta.missionId}|${meta.workflowRunId ?? ""}`) ?? null : null;
    const sourceEventId = asUuid(row.sourceId);
    const event = sourceEventId ? eventByKey.get(`${row.companyId}|${sourceEventId}`) ?? null : null;
    const payload = event?.payload && typeof event.payload === "object" ? event.payload : null;
    const rawEventReason = nonEmpty(event?.reason);
    const descriptiveEventReason = rawEventReason && !NON_DESCRIPTIVE_EVENT_REASONS.has(rawEventReason) ? rawEventReason : null;
    const summaries = meta.workflowRunId ? stepSummariesByKey.get(`${row.companyId}|${meta.workflowRunId}`) ?? [] : [];
    if (matchedAnalysis || event || summaries.length > 0) {
      out.set(row.id, {
        analysis: matchedAnalysis,
        transitionDecision: nonEmpty(event?.decision) ?? nonEmpty(payload?.decision),
        transitionReason: nonEmpty(payload?.reason) ?? descriptiveEventReason,
        transitionNextAction: nonEmpty(payload?.nextAction),
        transitionEvidence: nonEmpty(payload?.evidence),
        failedStepSummaries: summaries,
      });
    }
  }
  return out;
}

function promoteExclusiveRecommended(
  options: readonly OperatorDecisionOption[], targetId: string, reason: string, expectedOutcome?: string,
): OperatorDecisionOption[] {
  if (targetId === RESTART_ID || !options.some((o) => o.id === targetId)) return [...options];
  const clippedReason = clip(reason.trim(), 1000);
  return options.map((opt) => {
    const { recommended: _r, recommendationReason: _rr, ...clean } = opt;
    if (opt.id !== targetId) return clean;
    return {
      ...clean, recommended: true,
      ...(clippedReason ? { recommendationReason: clippedReason } : {}),
      ...(!clean.description && expectedOutcome ? { description: clip(expectedOutcome.trim(), 240) } : {}),
    };
  });
}

function pickValidatedOverlayOption(
  validOptions: readonly RecoveryOption[], admittedOptions: readonly OperatorDecisionOption[],
): { opt: RecoveryOption; targetId: string } | null {
  // Auto-recommend low-risk validated options only; high-risk actions (e.g. cancel_mission) stay operator-initiated.
  for (const option of validOptions) {
    if (option.risk !== "low" || option.action.type === RESTART_ID) continue;
    const targetId = matchAdmittedOptionId(option, admittedOptions);
    if (targetId) return { opt: option, targetId };
  }
  return null;
}

/** Pure read-time overlay for pending escalation cards (zero DB mutation, max-1 recommended invariant). */
export function overlayRecoveryAnalysisView(
  row: OperatorDecisionRow, facts: RecoveryCardOverlayFacts,
): RecoveryCardOverlayResult | null {
  if (row.status !== "pending" || row.sourceType !== MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE) return null;
  const baseDef = (row.definition && typeof row.definition === "object" ? row.definition : {}) as OperatorDecisionDefinition;
  const baseOptions = Array.isArray(baseDef.options) ? baseDef.options : [];
  if (!isEscalationTargetCard(row, facts, baseOptions, baseDef.humanReview?.symptom)) return null;

  let title = row.title;
  let description: string | null = row.description;
  let options = baseOptions;
  let humanReview = baseDef.humanReview && typeof baseDef.humanReview === "object" ? { ...baseDef.humanReview } : undefined;
  let changed = false;

  const validOptions = (Array.isArray(facts.analysis?.options) ? facts.analysis.options : [])
    .map((item) => revalidateRecoveryOptionRisk(item))
    .filter((checked): checked is Extract<typeof checked, { status: "valid" }> => checked.status === "valid")
    .map((checked) => checked.option);
  const picked = pickValidatedOverlayOption(validOptions, options);
  if (validOptions.length > 0) {
    const overlaid = applyRecoveryAnalysisTextOverlay({
      validOptions, pickedLowRiskOption: picked?.opt ?? null, description, humanReview, options,
    });
    if (overlaid.changed) {
      description = overlaid.description;
      humanReview = overlaid.humanReview;
      options = overlaid.options;
      changed = true;
    }
  }
  if (picked) {
    options = promoteExclusiveRecommended(
      options, picked.targetId, picked.opt.whyThisResolvesCause, picked.opt.expectedOutcome,
    );
    changed = true;
  }

  const needsSymptomBackfill = isStrippedSymptomText(humanReview?.symptom) || isStrippedSymptomText(description);
  const needsRecommendation = !options.some((o) => o.recommended === true && o.id !== RESTART_ID);
  if (needsSymptomBackfill || needsRecommendation) {
    const evidenceText = [facts.transitionEvidence, ...facts.failedStepSummaries].filter(Boolean).join("\n") || null;
    const ctx = contextualizeEscalationFailure({
      decision: "escalate", reason: facts.transitionReason, evidence: evidenceText,
      issueTitle: row.title, nextAction: facts.transitionNextAction,
    });
    if (ctx) {
      if (needsSymptomBackfill) {
        if (!title.includes(ctx.titleSuffix)) title = clip(`${title} — ${ctx.titleSuffix}`, 160);
        if (isStrippedSymptomText(description)) description = clip(ctx.symptomKo, 2000);
        if (humanReview && isStrippedSymptomText(humanReview.symptom)) humanReview.symptom = clip(ctx.symptomKo, 240);
        if (humanReview && isStrippedSymptomText(humanReview.recommendedNextStep)) {
          humanReview.recommendedNextStep = clip(ctx.nextActionKo, 300);
        }
        changed = true;
      }
      if (needsRecommendation) {
        const targetId = ctx.preferredOptionIds.find(
          (id) => id !== RESTART_ID && id !== "approve" && options.some((o) => o.id === id),
        );
        if (targetId) {
          options = promoteExclusiveRecommended(options, targetId, ctx.recommendationReason);
          changed = true;
        }
      }
    }
  }

  if (!changed) return null;
  return { title, description, definition: { ...baseDef, options, ...(humanReview ? { humanReview } : {}) } };
}
