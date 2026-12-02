import { createHash } from "node:crypto";

export const CHECKPOINT_EVIDENCE_SCHEMA_VERSION = "workflow.checkpoint-evidence.v1" as const;

export type CheckpointCoarseAction =
  | "continue"
  | "rerun_step"
  | "reopen_issue"
  | "adopt_artifacts"
  | "close"
  | "wait"
  | "escalate";

export interface CheckpointQaCheck {
  id: string;
  ok: boolean;
  detail?: string;
}

export interface CheckpointEvidenceError {
  code: string | null;
  message: string | null;
  category?: string | null;
}

export interface CheckpointEvidenceState {
  companyId: string;
  missionId: string | null;
  workflowRunId: string;
  workflowStepRunId: string;
  stepId: string;
  runStatus: string;
  stepStatus: string;
  executionGeneration?: number | null;
}

export interface CheckpointArtifact {
  stepId: string;
  title: string;
  type?: string;
  uri?: string;
  sha256?: string | null;
  updatedAt?: string | null;
}

export interface CheckpointLiveness {
  heartbeatRunId: string | null;
  lastHeartbeatAt: string | null;
  heartbeatAgeSec: number | null;
  isAlive: boolean;
}

export interface CheckpointPriorOutcome {
  attempt: number;
  status: string;
  errorCode?: string | null;
  resultSha256?: string | null;
  finishedAt?: string | null;
}

export interface CheckpointAttempts {
  retryCount: number;
  priorOutcomes: CheckpointPriorOutcome[];
}

export interface CheckpointAvailableAction {
  action: CheckpointCoarseAction;
  method: string;
  path: string;
  eligible: boolean;
  reason: string;
}

export interface CheckpointEvidenceEnvelope {
  schemaVersion: typeof CHECKPOINT_EVIDENCE_SCHEMA_VERSION;
  qaChecks: CheckpointQaCheck[];
  error: CheckpointEvidenceError;
  state: CheckpointEvidenceState;
  artifacts: CheckpointArtifact[];
  liveness: CheckpointLiveness;
  attempts: CheckpointAttempts;
  availableActions: CheckpointAvailableAction[];
  evidenceHash: string;
}

export interface CheckpointEvidenceInput {
  toolResult?: { data?: unknown } | null;
  error?: Partial<CheckpointEvidenceError> | null;
  state: CheckpointEvidenceState;
  artifacts?: CheckpointArtifact[];
  liveness?: Partial<CheckpointLiveness> & {
    now?: string | null;
    maxAgeSec?: number;
  };
  attempts?: {
    retryCount?: number;
    priorOutcomes?: CheckpointPriorOutcome[];
  };
  actions?: Partial<Record<CheckpointCoarseAction, Partial<Omit<CheckpointAvailableAction, "action">>>>;
}

const REDACTED = "***REDACTED***";
const CHECKPOINT_ACTIONS = [
  "continue",
  "rerun_step",
  "reopen_issue",
  "adopt_artifacts",
  "close",
  "wait",
  "escalate",
] as const satisfies readonly CheckpointCoarseAction[];

export function redactEvidenceString(text: string): string {
  return text
    .replace(/(["']?(?:authorization|cookie|x-api-key|api[-_ ]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd)["']?\s*:\s*["'])[^"']*(["'])/gi,
      (_m, prefix: string, quote: string) => `${prefix}${REDACTED}${quote}`)
    .replace(/\b(authorization|cookie|x-api-key)\s*:\s*[^\r\n]+/gi, (_m, key: string) => `${key}: ${REDACTED}`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, `Bearer ${REDACTED}`)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gi, REDACTED)
    .replace(/([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|signature|sig)=)[^&#\s]+/gi, (_m, prefix: string) => `${prefix}${REDACTED}`)
    .replace(/\b((?<!x-)api[-_ ]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd)\b\s*[:=]\s*[^\s,;&"']+/gi,
      (_m, key: string) => `${key}=${REDACTED}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nullableRedacted(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? redactEvidenceString(value) : null;
}

function extractQaChecks(toolResult: CheckpointEvidenceInput["toolResult"]): CheckpointQaCheck[] {
  const data = toolResult?.data;
  if (!isRecord(data) || !Array.isArray(data.checks)) return [];
  const checks: CheckpointQaCheck[] = [];
  for (const raw of data.checks) {
    if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.ok !== "boolean") continue;
    const check: CheckpointQaCheck = { id: raw.id, ok: raw.ok };
    if (typeof raw.detail === "string") check.detail = redactEvidenceString(raw.detail);
    checks.push(check);
  }
  return checks;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function buildLiveness(input: CheckpointEvidenceInput["liveness"]): CheckpointLiveness {
  const heartbeatRunId = typeof input?.heartbeatRunId === "string" ? input.heartbeatRunId : null;
  const lastHeartbeatAt = typeof input?.lastHeartbeatAt === "string" ? input.lastHeartbeatAt : null;
  let heartbeatAgeSec = finiteNumber(input?.heartbeatAgeSec);
  const lastMs = parseTime(lastHeartbeatAt);
  const nowMs = parseTime(input?.now ?? null);
  if (heartbeatAgeSec === null && lastMs !== null && nowMs !== null) {
    heartbeatAgeSec = Math.max(0, Math.floor((nowMs - lastMs) / 1000));
  }
  const maxAgeSec = finiteNumber(input?.maxAgeSec) ?? 300;
  const alive = typeof input?.isAlive === "boolean"
    ? input.isAlive && heartbeatRunId !== null
    : heartbeatRunId !== null && heartbeatAgeSec !== null && heartbeatAgeSec <= maxAgeSec;
  return { heartbeatRunId, lastHeartbeatAt, heartbeatAgeSec, isAlive: alive };
}

function nonNegativeInt(value: unknown): number {
  const n = finiteNumber(value);
  return n === null ? 0 : Math.max(0, Math.floor(n));
}

function normalizeAttempts(input: CheckpointEvidenceInput["attempts"]): CheckpointAttempts {
  const priorOutcomes = (input?.priorOutcomes ?? []).map((outcome) => ({
    attempt: nonNegativeInt(outcome.attempt),
    status: outcome.status,
    ...(outcome.errorCode !== undefined ? { errorCode: nullableRedacted(outcome.errorCode) } : {}),
    ...(outcome.resultSha256 !== undefined ? { resultSha256: outcome.resultSha256 ?? null } : {}),
    ...(outcome.finishedAt !== undefined ? { finishedAt: outcome.finishedAt ?? null } : {}),
  }));
  return { retryCount: nonNegativeInt(input?.retryCount), priorOutcomes };
}

function encodePathPart(value: string): string {
  return encodeURIComponent(value);
}

function defaultActionPath(action: CheckpointCoarseAction, state: CheckpointEvidenceState): string {
  const run = encodePathPart(state.workflowRunId);
  const stepRun = encodePathPart(state.workflowStepRunId);
  switch (action) {
    case "continue": return `/api/workflow-runs/${run}/continue`;
    case "rerun_step": return `/api/workflow-step-runs/${stepRun}/rerun`;
    case "reopen_issue": return `/api/workflow-runs/${run}/reopen-issue`;
    case "adopt_artifacts": return `/api/workflow-step-runs/${stepRun}/adopt-artifacts`;
    case "close": return `/api/workflow-runs/${run}/close`;
    case "wait": return `/api/workflow-runs/${run}/wait`;
    case "escalate": return `/api/workflow-runs/${run}/escalate`;
  }
}

function buildActionMenu(
  state: CheckpointEvidenceState,
  overrides: CheckpointEvidenceInput["actions"],
): CheckpointAvailableAction[] {
  return CHECKPOINT_ACTIONS.map((action) => {
    const override = overrides?.[action];
    const eligible = override?.eligible ?? true;
    return {
      action,
      method: override?.method ?? "POST",
      path: override?.path ?? defaultActionPath(action, state),
      eligible,
      reason: redactEvidenceString(override?.reason ?? (eligible ? "eligible via coarse action API" : "not eligible")),
    };
  });
}

function normalizeArtifacts(artifacts: CheckpointArtifact[] | undefined): CheckpointArtifact[] {
  return (artifacts ?? []).map((artifact) => ({
    ...artifact,
    ...(artifact.uri !== undefined ? { uri: redactEvidenceString(artifact.uri) } : {}),
  }));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry ?? null));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => [key, canonicalize(entry)]));
}

function hashPayload(payload: Omit<CheckpointEvidenceEnvelope, "evidenceHash">): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(payload))).digest("hex");
}

export function buildCheckpointEvidenceEnvelope(input: CheckpointEvidenceInput): CheckpointEvidenceEnvelope {
  const payload: Omit<CheckpointEvidenceEnvelope, "evidenceHash"> = {
    schemaVersion: CHECKPOINT_EVIDENCE_SCHEMA_VERSION,
    qaChecks: extractQaChecks(input.toolResult),
    error: {
      code: nullableRedacted(input.error?.code),
      message: nullableRedacted(input.error?.message),
      ...(input.error?.category !== undefined ? { category: nullableRedacted(input.error.category) } : {}),
    },
    state: { ...input.state },
    artifacts: normalizeArtifacts(input.artifacts),
    liveness: buildLiveness(input.liveness),
    attempts: normalizeAttempts(input.attempts),
    availableActions: buildActionMenu(input.state, input.actions),
  };
  return { ...payload, evidenceHash: hashPayload(payload) };
}

export function formatEvidenceSummaryLines(envelope: CheckpointEvidenceEnvelope): string[] {
  const failing = envelope.qaChecks.filter((check) => !check.ok);
  const actions = envelope.availableActions
    .map((entry) => `${entry.action}${entry.eligible ? "" : "(unavailable)"}`)
    .join(", ");
  return [
    `schema: ${envelope.schemaVersion}`,
    `state: run=${envelope.state.workflowRunId} step=${envelope.state.workflowStepRunId} ` +
      `runStatus=${envelope.state.runStatus} stepStatus=${envelope.state.stepStatus}`,
    `error: code=${envelope.error.code ?? "none"} category=${envelope.error.category ?? "none"} ` +
      `message=${envelope.error.message ?? "none"}`,
    `qaChecks: total=${envelope.qaChecks.length} failing=${failing.length}` +
      (failing.length > 0 ? ` ids=${failing.map((check) => check.id).join(",")}` : ""),
    `artifacts: count=${envelope.artifacts.length}`,
    `liveness: alive=${envelope.liveness.isAlive} ageSec=${envelope.liveness.heartbeatAgeSec ?? "unknown"}`,
    `attempts: retryCount=${envelope.attempts.retryCount} prior=${envelope.attempts.priorOutcomes.length}`,
    `availableActions: ${actions}`,
    `evidenceHash: ${envelope.evidenceHash}`,
  ];
}
