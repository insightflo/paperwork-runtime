import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { missions, operatorDecisions, recoveryAnalyses, workflowRuns, type Db } from "@paperclipai/db";
import type { RecoveryOption } from "@paperclipai/shared/validators/recovery-option";
import { notFound } from "../../errors.js";

type SourceContext = { missionId?: string; workflowRunId?: string };
type DecisionDefinition = { options?: Array<{ id?: unknown; label?: unknown; description?: unknown }> };
type DecisionResult = { selectedOptionIds?: unknown };

function sourceContext(value: unknown): SourceContext {
  return value !== null && typeof value === "object" ? value as SourceContext : {};
}

function selectedOptionIds(value: unknown): string[] {
  const result = value !== null && typeof value === "object" ? value as DecisionResult : {};
  return Array.isArray(result.selectedOptionIds)
    ? result.selectedOptionIds.filter((id): id is string => typeof id === "string")
    : [];
}

function cardOptions(value: unknown) {
  const definition = value !== null && typeof value === "object" ? value as DecisionDefinition : {};
  return Array.isArray(definition.options)
    ? definition.options.flatMap((option) => typeof option.id === "string" ? [{
        id: option.id,
        label: typeof option.label === "string" ? option.label : option.id,
        ...(typeof option.description === "string" ? { description: option.description } : {}),
      }] : [])
    : [];
}

function serializeAnalysis(row: typeof recoveryAnalyses.$inferSelect) {
  return {
    id: row.id,
    workflowRunId: row.workflowRunId,
    fingerprint: row.fingerprint,
    options: row.options,
    model: row.model,
    durationMs: row.durationMs,
    status: row.status,
    shadow: row.shadow,
    error: row.error,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function serializeCard(row: typeof operatorDecisions.$inferSelect) {
  const context = sourceContext(row.sourceContext);
  return {
    id: row.id,
    status: row.status,
    title: row.title,
    interactionType: row.interactionType,
    sourceType: row.sourceType,
    missionId: context.missionId ?? null,
    workflowRunId: context.workflowRunId ?? null,
    options: cardOptions(row.definition),
    selectedOptionIds: selectedOptionIds(row.result),
    resolvedAt: row.resolvedAt,
    createdAt: row.createdAt,
  };
}

async function cardsForCompany(db: Db, companyId: string, missionId?: string) {
  const clauses = [
    eq(operatorDecisions.companyId, companyId),
    eq(operatorDecisions.sourceType, "mission_owner_human_input"),
    sql`${operatorDecisions.sourceContext}->>'missionId' is not null`,
  ];
  if (missionId) clauses.push(sql`${operatorDecisions.sourceContext}->>'missionId' = ${missionId}`);
  return db.select().from(operatorDecisions).where(and(...clauses)).orderBy(desc(operatorDecisions.createdAt)).limit(200);
}

export async function getMissionRecoveryAnalysis(db: Db, missionId: string) {
  const [mission] = await db.select().from(missions).where(eq(missions.id, missionId)).limit(1);
  if (!mission) throw notFound("Mission not found");
  const analysisRows = await db.select().from(recoveryAnalyses)
    .where(and(eq(recoveryAnalyses.companyId, mission.companyId), eq(recoveryAnalyses.missionId, missionId)))
    .orderBy(desc(recoveryAnalyses.createdAt)).limit(50);
  const cardRows = await cardsForCompany(db, mission.companyId, missionId);
  const comparison = await getRecoveryShadowComparison(db, mission.companyId, missionId);
  return {
    missionId,
    companyId: mission.companyId,
    analyses: analysisRows.map(serializeAnalysis),
    cards: cardRows.map(serializeCard),
    comparison,
  };
}

function latestAnalysisForCard(
  analyses: Array<typeof recoveryAnalyses.$inferSelect>,
  context: SourceContext,
) {
  const completed = analyses.filter((row) => row.missionId === context.missionId && row.status === "completed");
  return completed.find((row) => context.workflowRunId && row.workflowRunId === context.workflowRunId) ?? completed[0] ?? null;
}

export async function getRecoveryShadowComparison(db: Db, companyId: string, missionId?: string) {
  const missionClauses = missionId
    ? and(eq(missions.companyId, companyId), eq(missions.id, missionId))
    : eq(missions.companyId, companyId);
  const missionRows = await db.select().from(missions).where(missionClauses).limit(500);
  const missionById = new Map(missionRows.map((row) => [row.id, row]));
  const missionIds = missionRows.map((row) => row.id);
  const analysisRows = missionIds.length > 0
    ? await db.select().from(recoveryAnalyses).where(and(
        eq(recoveryAnalyses.companyId, companyId),
        inArray(recoveryAnalyses.missionId, missionIds),
      )).orderBy(desc(recoveryAnalyses.createdAt)).limit(500)
    : [];
  const workflowRunRows = missionIds.length > 0
    ? await db.select().from(workflowRuns).where(and(
        eq(workflowRuns.companyId, companyId),
        inArray(workflowRuns.missionId, missionIds),
      )).limit(1_000)
    : [];
  const cardRows = (await cardsForCompany(db, companyId, missionId))
    .filter((row) => missionById.has(sourceContext(row.sourceContext).missionId ?? ""));

  const rows = cardRows.map((card) => {
    const context = sourceContext(card.sourceContext);
    const analysis = latestAnalysisForCard(analysisRows, context);
    const selected = selectedOptionIds(card.result)[0] ?? null;
    const top = analysis?.options?.[0] as RecoveryOption | undefined;
    return {
      missionId: context.missionId ?? null,
      decisionId: card.id,
      workflowRunId: context.workflowRunId ?? null,
      cardStatus: card.status,
      cardChoice: selected,
      resolvedAt: card.resolvedAt,
      analysisId: analysis?.id ?? null,
      analystTopOptionId: top?.optionId ?? null,
      analystTopActionType: top?.action.type ?? null,
      choiceMatchesAnalystTop: Boolean(selected && top && selected === top.action.type),
    };
  });

  const missionIdsWithCards = new Set(rows.map((row) => row.missionId).filter(Boolean));
  const activeMissionCount = missionRows.filter((row) => row.status === "active").length;
  const cardsOnActiveMissions = rows.filter((row) => missionById.get(row.missionId ?? "")?.status === "active").length;
  const restartRows = rows.filter((row) => row.cardChoice === "restart-workflow-from-start");
  const restartSolvedCount = restartRows.filter((row) => {
    if (missionById.get(row.missionId ?? "")?.status === "completed") return true;
    return workflowRunRows.some((run) => run.missionId === row.missionId
      && run.status === "completed"
      && (!row.resolvedAt || run.createdAt >= row.resolvedAt));
  }).length;
  const needsHumanOptionCount = analysisRows.flatMap((row) => row.options ?? []).filter((option) => option.needsHuman).length;
  const fingerprintKeys = analysisRows.map((row) => `${row.missionId}:${row.fingerprint}`);
  const duplicateFingerprintReissueCount = fingerprintKeys.length - new Set(fingerprintKeys).size;

  return {
    metrics: {
      activeMissionCount,
      missionCount: missionRows.length,
      totalCards: rows.length,
      cardsPerActiveMission: activeMissionCount > 0 ? cardsOnActiveMissions / activeMissionCount : 0,
      missionsWithCards: missionIdsWithCards.size,
      analysisCount: analysisRows.length,
      needsHumanOptionCount,
      restartSelectedCount: restartRows.length,
      restartSolvedCount,
      restartSolveRate: restartRows.length > 0 ? restartSolvedCount / restartRows.length : null,
      duplicateFingerprintReissueCount,
    },
    rows,
  };
}
