import { redactSensitiveText } from "@paperwork/adapter-utils";
import { sanitizeRecord } from "../../redaction.js";
import { redactCurrentUserText } from "../../log-redaction.js";
import { truncateUtf8Safe } from "../../lib/observability/redact.js";
import type { WorkflowStep } from "../workflow/dag-engine.js";
import { isIssueLessToolStep } from "../workflow/issue-less-tool-shape.js";
import { normalizeConditionalEdges, readCapBoostAmount } from "../workflow/control-flow/types.js";
import {
  normalizeMissionWorkflowStepStatus,
  normalizeMissionWorkflowStepType,
  type MissionWorkflowRunStep,
  type MissionWorkflowStepIssue,
  type MissionWorkflowStepToolProgress,
  type MissionWorkflowStepWorkProduct,
} from "./workflow-progress.js";

type StepRunProgressInput = {
  status?: string | null;
  retryCount?: number | null;
  completedAt?: Date | string | null;
  metadata?: Record<string, unknown> | null;
};

type MissionStepRunLike = {
  id: string;
  stepId: string;
  issueId: string | null;
  status: string;
  retryCount: number;
  metadata: Record<string, unknown> | null;
  startedAt: Date | null;
  completedAt: Date | null;
  iterationIndex?: number | null;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function record(value: unknown): Record<string, unknown> | null { return isPlainObject(value) ? value : null; }

function text(value: unknown): string | null { return typeof value === "string" && value.trim().length > 0 ? value.trim() : null; }

function timestamp(value: unknown): string | null {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? value.toISOString() : null;
  }
  return text(value);
}

function nonNegativeInteger(value: unknown): number | null { return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null; }

function hasOwn(value: Record<string, unknown>, key: string): boolean { return Object.prototype.hasOwnProperty.call(value, key); }

function serializeRedacted(value: unknown, maxBytes: number): string | null {
  if (value === undefined || value === null) return null;
  const sanitized = sanitizeRecord({ value }).value;
  const serialized = typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized);
  if (typeof serialized !== "string") return null;
  return truncateUtf8Safe(redactCurrentUserText(redactSensitiveText(serialized)), maxBytes);
}

export function extractMissionStepToolProgress(input: {
  stepType: "agent" | "tool";
  status: MissionWorkflowRunStep["status"];
  toolNames: string[];
  stepRun?: StepRunProgressInput | null;
}): MissionWorkflowStepToolProgress | undefined {
  if (input.stepType !== "tool") return undefined;
  const metadata = record(input.stepRun?.metadata ?? null);
  const invocation = record(metadata?.toolInvocation);
  const result = record(metadata?.toolResult);
  const queue = record(metadata?.toolQueue);
  const stepStatus = input.stepRun?.status ?? input.status;
  const success = typeof result?.success === "boolean" ? result.success : null;
  const queueStatus = text(queue?.status);
  const phase = stepStatus === "completed" || stepStatus === "failed" || stepStatus === "skipped"
    ? stepStatus
    : success === true
      ? "completed"
      : success === false
        ? "failed"
        : queueStatus === "claimed" || queueStatus === "queued"
          ? queueStatus
          : stepStatus === "running"
            ? "running"
            : "pending";
  return {
    toolName: text(invocation?.toolName) ?? text(result?.toolName) ?? input.toolNames[0] ?? null,
    phase,
    queueStatus,
    requestId: text(invocation?.requestId) ?? text(result?.requestId) ?? text(queue?.requestId),
    queuedAt: timestamp(queue?.queuedAt) ?? timestamp(invocation?.queuedAt),
    claimedAt: timestamp(queue?.claimedAt),
    settledAt: timestamp(queue?.settledAt),
    completedAt: timestamp(result?.completedAt) ?? timestamp(input.stepRun?.completedAt ?? null),
    heartbeatRunId: text(queue?.heartbeatRunId) ?? text(invocation?.heartbeatRunId),
    retryCount: nonNegativeInteger(input.stepRun?.retryCount) ?? nonNegativeInteger(queue?.retryCount) ?? 0,
    success,
    argsPreview: invocation && hasOwn(invocation, "args") ? serializeRedacted(invocation.args, 2048) : null,
    outputPreview: result && hasOwn(result, "data") ? serializeRedacted(result.data, 4096) : null,
    error: result && hasOwn(result, "error") ? serializeRedacted(result.error, 2048) : null,
    artifactPath: result && hasOwn(result, "artifactPath") ? serializeRedacted(result.artifactPath, 512) : null,
  };
}

export function inferMissionWorkflowStepType(step: {
  type?: unknown;
  agentId?: unknown;
  agentName?: unknown;
  toolNames?: unknown;
}): MissionWorkflowRunStep["type"] {
  if (typeof step.type === "string" && step.type.trim().length > 0) {
    return normalizeMissionWorkflowStepType(step.type);
  }
  return isIssueLessToolStep(step as WorkflowStep) ? "tool" : "agent";
}

function qaReworkCapForStep(step: { conditionalDependencies?: unknown }): number | null {
  const edges = normalizeConditionalEdges(step.conditionalDependencies) ?? [];
  const caps = edges
    .filter((edge) => edge.isBackEdge === true && typeof edge.maxIterations === "number")
    .map((edge) => edge.maxIterations as number);
  return caps.length > 0 ? Math.max(...caps) : null;
}

function baseMappedStep(stepRun: MissionStepRunLike | undefined, input: {
  stepIssueMap: ReadonlyMap<string, MissionWorkflowStepIssue>;
  stepWorkProductsMap: ReadonlyMap<string, MissionWorkflowStepWorkProduct[]>;
}) {
  return {
    issueId: stepRun?.issueId ?? null,
    issue: stepRun?.issueId ? input.stepIssueMap.get(stepRun.issueId) ?? null : null,
    workProducts: stepRun?.issueId ? input.stepWorkProductsMap.get(stepRun.issueId) ?? [] : [],
    startedAt: stepRun?.startedAt ?? null,
    completedAt: stepRun?.completedAt ?? null,
  };
}

export function mapMissionWorkflowRunSteps<TStepRun extends MissionStepRunLike>(input: {
  definitionSteps: WorkflowStep[];
  stepRuns: TStepRun[];
  stepIssueMap: ReadonlyMap<string, MissionWorkflowStepIssue>;
  stepWorkProductsMap: ReadonlyMap<string, MissionWorkflowStepWorkProduct[]>;
  agentIdByName: ReadonlyMap<string, string>;
}): { rawStepRuns: TStepRun[]; steps: MissionWorkflowRunStep[] } {
  const definitionStepOrder = new Map(input.definitionSteps.map((step, index) => [step.id, index]));
  const rawStepRuns = [...input.stepRuns].sort((left, right) => {
    const leftIndex = definitionStepOrder.get(left.stepId) ?? Number.MAX_SAFE_INTEGER;
    const rightIndex = definitionStepOrder.get(right.stepId) ?? Number.MAX_SAFE_INTEGER;
    return leftIndex - rightIndex || left.stepId.localeCompare(right.stepId);
  });
  const stepRunByStepId = new Map(rawStepRuns.map((stepRun) => [stepRun.stepId, stepRun]));
  const steps: MissionWorkflowRunStep[] = input.definitionSteps.map((step) => {
    const stepRun = stepRunByStepId.get(step.id);
    const persistedStep = step as typeof step & { agent?: unknown; assigneeAgentName?: unknown };
    const agentName = text(persistedStep.agentName) ?? text(persistedStep.agent) ?? text(persistedStep.assigneeAgentName);
    const agentId = text(step.agentId) ?? (agentName ? input.agentIdByName.get(agentName) : undefined) ?? "";
    const toolNames = Array.isArray(step.toolNames)
      ? step.toolNames.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    const status = normalizeMissionWorkflowStepStatus(stepRun?.status ?? "pending");
    const stepType = inferMissionWorkflowStepType(step);
    return {
      stepId: step.id,
      name: step.name,
      type: stepType,
      agentId,
      dependencies: [...step.dependencies],
      conditionalDependencies: step.conditionalDependencies ?? [],
      description: step.description ?? null,
      toolNames,
      knowledgeBaseIds: Array.isArray(step.knowledgeBaseIds)
        ? step.knowledgeBaseIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        : [],
      status,
      ...baseMappedStep(stepRun, input),
      stepRunId: stepRun?.id ?? null,
      iterationIndex: stepRun?.iterationIndex ?? 0,
      reworkCap: qaReworkCapForStep(step),
      capBoost: readCapBoostAmount(stepRun?.metadata ?? null),
      toolProgress: extractMissionStepToolProgress({ stepType, status, toolNames, stepRun }),
    };
  });

  const knownStepIds = new Set(input.definitionSteps.map((step) => step.id));
  for (const stepRun of rawStepRuns) {
    if (knownStepIds.has(stepRun.stepId)) continue;
    const status = normalizeMissionWorkflowStepStatus(stepRun.status ?? "pending");
    const stepType = record(stepRun.metadata?.toolInvocation) ? "tool" as const : "agent" as const;
    steps.push({
      stepId: stepRun.stepId,
      name: stepRun.stepId,
      type: stepType,
      agentId: "",
      dependencies: [],
      conditionalDependencies: [],
      description: null,
      toolNames: [],
      knowledgeBaseIds: [],
      status,
      ...baseMappedStep(stepRun, input),
      stepRunId: stepRun.id,
      iterationIndex: stepRun.iterationIndex ?? 0,
      reworkCap: null,
      capBoost: readCapBoostAmount(stepRun.metadata ?? null),
      toolProgress: extractMissionStepToolProgress({ stepType, status, toolNames: [], stepRun }),
    });
  }
  return { rawStepRuns, steps };
}
