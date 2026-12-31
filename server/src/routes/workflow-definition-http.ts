// server/src/routes/workflow-definition-http.ts
//
// [파일 목적] routes/workflows.ts 와 정의 이력 라우트(workflow-definition-history.ts)가 함께 쓰는
//   HTTP 표현 헬퍼(S7-1 전체 계획 결정 9: routes/workflows.ts 는 자라지 않는다 — stage C2 에서
//   workflows.ts 에서 옮겼다). 직렬화(serializeValue·serializeDefinition), 접근 판정(canAccessRecord),
//   도메인 오류 번역(workflowDomainCall), 정의 저장 경고 헬퍼(logDefinitionStepWarnings·
//   emitConfigHygieneWarnings). 본문은 이동만으로 동작 변경이 없다.
// [계약] 이 파일은 routes/workflows.ts 를 import 하지 않는다(순환 방지, 계획 r2 검토 질문 3).

import type { Request, Response } from "express";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { agents as agentsTable } from "@paperwork/db";
import { readPaperclipSkillSyncPreference } from "@paperwork/adapter-utils/server-utils";
import { mergeAgentConfig } from "../services/agents.js";
import {
  setConfigHygieneWarningsHeader,
  collectWorkflowAuthoringWarnings,
  collectMissingRequiredSkillWarnings,
  type ConfigHygieneWarning,
} from "../services/config-hygiene-warnings.js";
import { type WorkflowDefinitionStepWarning } from "../services/workflow/definition-step-validation.js";
import { WorkflowRunInputValidationError } from "../services/workflow/run-input-normalization.js";
import type { WorkflowDefinition } from "../services/workflow/types.js";
import { badRequest, conflict, notFound, unauthorized, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";

export function serializeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(serializeValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, serializeValue(entry)]),
    );
  }
  return value;
}

export const serializeDefinition = (definition: WorkflowDefinition) => serializeValue(definition) as Record<string, unknown>;

/** [산출물 소비 하드닝 1단계] 이번 쓰기에 저장된 steps의 규칙 없는 타-단계 참조 경고(warn-only).
 * 감사는 activity log details.definitionWarnings 요약 + logger.warn 전체 문구. */
export function logDefinitionStepWarnings(scope: { workflowId: string; companyId: string }, warnings: readonly WorkflowDefinitionStepWarning[]): void {
  if (!warnings.length) return;
  logger.warn({
    workflowId: scope.workflowId, companyId: scope.companyId,
    definitionWarnings: warnings.map(({ kind, stepId, referencedStepId, message }) => ({ kind, stepId, referencedStepId, message })),
  }, "workflow definition saved with selector-less work product references");
}

/** [config hygiene] 저장 시점의 비차단 advisory 경고 — warn 로그 + JSON header.
 * body 계약은 건드리지 않아 기존 응답 assertion/UI가 그대로 동작한다. */
export function emitConfigHygieneWarnings(res: Response, scope: Record<string, unknown>, warnings: readonly ConfigHygieneWarning[]): void {
  if (!warnings.length) return;
  logger.warn({ ...scope, configHygieneWarnings: warnings }, "config hygiene advisory warnings");
  setConfigHygieneWarningsHeader(res, warnings);
}

export function canAccessRecord(req: Request, companyId: string): boolean {
  if (req.actor.type === "none") {
    throw unauthorized();
  }
  if (req.actor.type === "agent") {
    return req.actor.companyId === companyId;
  }
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
    return true;
  }
  return (req.actor.companyIds ?? []).includes(companyId);
}

function translateWorkflowDomainError(error: unknown): never {
  // [typed run-input error] 엔진 정규화 실패는 구조화 details를 그대로 400으로 번역한다.
  // 기존 문자열 기반 매핑(정의 없음 → 404, DAG/runInputs → 422 등)은 그대로 유지된다.
  if (error instanceof WorkflowRunInputValidationError) {
    throw badRequest(error.message, error.details);
  }
  if (!(error instanceof Error)) {
    throw error;
  }

  if (error.message.startsWith("Invalid workflow DAG:")) {
    throw unprocessable(error.message);
  }
  if (error.message.startsWith("Invalid workflow runInputs:")) {
    throw unprocessable(error.message);
  }
  if (error.message.startsWith("Workflow definition not found:") || error.message.startsWith("Workflow run not found:")) {
    throw notFound(error.message);
  }
  if (error.message.startsWith("Workflow does not belong to company:")) {
    throw notFound("Workflow definition not found");
  }
  if (error.message.startsWith("Cannot create workflow mission:")) {
    throw conflict(error.message);
  }
  if (error.message.startsWith("Workflow tools are unavailable:")) {
    throw conflict(error.message);
  }
  if (error.message.startsWith("Workflow already has scheduled workflow run for")) {
    throw conflict(error.message);
  }

  throw error;
}

export async function workflowDomainCall<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    translateWorkflowDomainError(error);
  }
}

/** Unique non-empty agentIds from steps that also carry a non-empty requiredCompanySkills array. */
function agentIdsWithRequiredSkills(steps: unknown[]): string[] {
  if (!Array.isArray(steps)) return [];
  const ids = new Set<string>();
  for (const step of steps) {
    if (typeof step !== "object" || step === null || Array.isArray(step)) continue;
    const record = step as Record<string, unknown>;
    const agentId = typeof record.agentId === "string" ? record.agentId.trim() : "";
    if (!agentId || !Array.isArray(record.requiredCompanySkills)) continue;
    const hasRequiredSkill = record.requiredCompanySkills.some(
      (entry) => typeof entry === "string" && entry.trim().length > 0,
    );
    if (hasRequiredSkill) ids.add(agentId);
  }
  return [...ids];
}

/** [S6-2b] Authoring warnings + missing requiredCompanySkills advisory (single batched,
 * read-only agents SELECT, only when a qualifying step exists). Fail-open: on any loader
 * error the base warnings are returned so the save itself is never rejected. */
export async function collectWorkflowAuthoringWarningsWithSkills(
  db: Db,
  companyId: string,
  steps: unknown[],
): Promise<ConfigHygieneWarning[]> {
  const baseWarnings = collectWorkflowAuthoringWarnings(steps);
  const agentIds = agentIdsWithRequiredSkills(steps);
  // Zero-query short-circuit: definitions without requiredCompanySkills never touch db.
  if (agentIds.length === 0) return baseWarnings;
  try {
    const agentRows = await db
      .select({ id: agentsTable.id, adapterConfig: agentsTable.adapterConfig, agentConfig: agentsTable.agentConfig })
      .from(agentsTable)
      .where(and(eq(agentsTable.companyId, companyId), inArray(agentsTable.id, agentIds)));
    const attachedByAgentId = new Map<string, ReadonlySet<string>>();
    for (const row of agentRows) {
      const desiredSkills = readPaperclipSkillSyncPreference(mergeAgentConfig(row)).desiredSkills;
      const attached = new Set<string>();
      for (const key of desiredSkills) {
        const normalized = key.trim().toLowerCase();
        if (!normalized) continue;
        attached.add(normalized);
        const lastSegment = normalized.split("/").pop() ?? normalized;
        if (lastSegment) attached.add(lastSegment);
      }
      attachedByAgentId.set(row.id, attached);
    }
    return [...baseWarnings, ...collectMissingRequiredSkillWarnings(steps, attachedByAgentId)];
  } catch (error) {
    logger.warn(
      { companyId, agentIds, error: error instanceof Error ? error.message : String(error) },
      "config hygiene advisory skipped: required-company-skill agent lookup failed (fail-open)",
    );
    return baseWarnings;
  }
}
