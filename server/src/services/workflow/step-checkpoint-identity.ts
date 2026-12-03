import { z } from "zod";

const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positiveCounter = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const stepCheckpointIdentitySchema = z.object({
  companyId: z.string().uuid(),
  missionId: z.string().uuid().nullable(),
  workflowRunId: z.string().uuid(),
  stepRunId: z.string().uuid(),
  executionGeneration: counter,
}).strict();
export type StepCheckpointIdentity = z.infer<typeof stepCheckpointIdentitySchema>;

export const stepCheckpointAttemptSchema = stepCheckpointIdentitySchema.extend({
  retryCount: counter,
  iterationIndex: counter,
}).strict();
export type StepCheckpointAttempt = z.infer<typeof stepCheckpointAttemptSchema>;

type RunLike = { id: unknown; companyId: unknown; missionId: unknown };
type StepLike = { id: unknown; workflowRunId: unknown; executionGeneration: unknown };
type AttemptStepLike = StepLike & { retryCount: unknown; iterationIndex: unknown };

function identityInput(run: RunLike, step: StepLike) {
  if (run.id !== step.workflowRunId) throw new Error("step_checkpoint_identity_mismatch");
  return {
    companyId: run.companyId,
    missionId: run.missionId,
    workflowRunId: run.id,
    stepRunId: step.id,
    executionGeneration: step.executionGeneration,
  };
}

export function stepCheckpointIdentityFromRunStep(run: RunLike, step: StepLike): StepCheckpointIdentity {
  return stepCheckpointIdentitySchema.parse(identityInput(run, step));
}

export function stepCheckpointAttemptFromRunStep(run: RunLike, step: AttemptStepLike): StepCheckpointAttempt {
  return stepCheckpointAttemptSchema.parse({
    ...identityInput(run, step),
    retryCount: step.retryCount,
    iterationIndex: step.iterationIndex,
  });
}

export function parseStepCheckpointIdentity(value: unknown): StepCheckpointIdentity {
  return stepCheckpointIdentitySchema.parse(value);
}

export function parseStepCheckpointAttempt(value: unknown): StepCheckpointAttempt {
  return stepCheckpointAttemptSchema.parse(value);
}

export type StepCheckpointComparisonMode = "exact_attempt" | "exact_checkpoint" | "step_owned";

function parseMismatch(side: "actual" | "expected", issues: z.ZodIssue[]): readonly string[] {
  return [...new Set(issues.map(issue => `${side}.${String(issue.path[0] ?? "shape")}`))];
}

function parseForMode(value: unknown, mode: StepCheckpointComparisonMode, side: "actual" | "expected") {
  const schema = mode === "exact_attempt" ? stepCheckpointAttemptSchema : stepCheckpointIdentitySchema;
  const parsed = schema.safeParse(value);
  return parsed.success
    ? { value: parsed.data as StepCheckpointAttempt, mismatches: [] as string[] }
    : { value: null, mismatches: parseMismatch(side, parsed.error.issues) };
}

export function stepCheckpointMismatches(
  actual: unknown,
  expected: unknown,
  mode: StepCheckpointComparisonMode,
): readonly string[] {
  const left = parseForMode(actual, mode, "actual");
  const right = parseForMode(expected, mode, "expected");
  if (!left.value || !right.value) return [...left.mismatches, ...right.mismatches];
  const fields: readonly (keyof StepCheckpointAttempt)[] = mode === "exact_attempt"
    ? ["companyId", "missionId", "workflowRunId", "stepRunId", "executionGeneration", "retryCount", "iterationIndex"]
    : mode === "exact_checkpoint"
      ? ["companyId", "missionId", "workflowRunId", "stepRunId", "executionGeneration"]
      : ["companyId", "missionId", "workflowRunId", "stepRunId"];
  return fields.filter(field => left.value![field] !== right.value![field]);
}

export function sameStepCheckpoint(
  actual: unknown,
  expected: unknown,
  mode: StepCheckpointComparisonMode,
): boolean {
  return stepCheckpointMismatches(actual, expected, mode).length === 0;
}

export function externallyAttributedWorkflowWake(wake: { requestedByActorType: string | null }): boolean {
  return wake.requestedByActorType === "agent" || wake.requestedByActorType === "user";
}

const CANONICAL_SERVER_WORKFLOW_RESUME_REASONS = new Set([
  "workflow_step_runnable",
  "issue_execution_deferred",
  "issue_execution_promoted",
]);

export function canonicalServerWorkflowResumeWake(wake: {
  source: string | null;
  triggerDetail: string | null;
  reason: string | null;
  requestKind: string | null;
  requestedByActorType: string | null;
  requestedByActorId: string | null;
}): boolean {
  return wake.source === "assignment"
    && wake.triggerDetail === "system"
    && wake.reason !== null
    && CANONICAL_SERVER_WORKFLOW_RESUME_REASONS.has(wake.reason)
    && wake.requestKind === "workflow_resume"
    && wake.requestedByActorType === "system"
    && typeof wake.requestedByActorId === "string"
    && wake.requestedByActorId.startsWith("workflow:")
    && wake.requestedByActorId.length > "workflow:".length
    && wake.requestedByActorId.slice("workflow:".length).trim().length > 0;
}

export function workflowStepRetryKey(stepRunId: string, retryNumber: number): string {
  const id = z.string().uuid().parse(stepRunId);
  const retry = positiveCounter.parse(retryNumber);
  return `workflow-step-retry:${id}:${retry}`;
}

export function parseWorkflowStepRetryKey(key: string, stepRunId: string): number | null {
  if (!z.string().uuid().safeParse(stepRunId).success) return null;
  const prefix = `workflow-step-retry:${stepRunId}:`;
  if (!key.startsWith(prefix)) return null;
  const suffix = key.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(suffix)) return null;
  const retry = Number(suffix);
  if (!Number.isSafeInteger(retry) || retry < 1) return null;
  return workflowStepRetryKey(stepRunId, retry) === key ? retry : null;
}
