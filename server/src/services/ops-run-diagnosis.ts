// server/src/services/ops-run-diagnosis.ts
//
// [S5-1a] Read-only diagnosis of ONE heartbeat run for the in-house operations bot.
//
// Error-code categories: this file keeps its own exact table
// (RUN_ERROR_CODE_CATEGORIES below) and it is used ONLY to label findings in this
// answer — it gates nothing (no retry, wake, card or workflow decision reads it).
// The human-card classifier (services/missions/human-card-cause-classifier.ts) is
// deliberately NOT reused: it knows only 12 exact codes, falls back to matching
// error TEXT (forbidden for this answer), and decides human-card issuance — a
// different contract. Do not grow one list from the other.
//
// Natural-language rule (AGENTS.md rule 9): this answer is built exclusively from
// structured columns and single jsonb keys read in SQL (`->>`). Error text, log
// text, prompts, comments, payloads, result/context JSON bodies, e-mail addresses
// and names of persons are never selected, never parsed and never returned.
// Agent NAMES are the one allowed name surface (they are first-class entities).
// When no structured authority exists for a question, the answer says so in
// `limits` instead of guessing.
//
// Read-only contract: SELECTs only — no write, wake, lock, activity entry or
// cache. `state`/`recovery.outcome` are diagnostic labels, not execution proof.

import { and, asc, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { agentWakeupRequests, agents, heartbeatRuns, issues, workflowTransitionEvents } from "@paperwork/db";
import { safeMarkerForIssue, type OperatorApprovalWaitMarker } from "./operator-approval-wait.js";

// ── fixed vocabularies ───────────────────────────────────────────────────────

/** Categories for the exact error-code table. Display-only (see file header). */
export type OpsRunDiagnosisFindingCategory =
  | "provider"
  | "run_limit"
  | "queue_or_process"
  | "result_missing"
  | "cancelled"
  | "contract_or_permission"
  | "database"
  | "qa"
  | "human"
  | "unknown";

/** Fixed next-step vocabulary. A label only — it never triggers anything. */
export type OpsRunDiagnosisSuggestedNextStep =
  | "wait_for_recovery"
  | "ask_human"
  | "inspect_step_input"
  | "none";

export type OpsRunDiagnosisState =
  | "waiting"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type OpsRunDiagnosisRecoveryOutcome =
  | "recovered"
  | "in_progress"
  | "not_recovered"
  | "none"
  | "not_needed"
  | "unknown";

export type OpsRunDiagnosisRelation =
  | "retry"
  | "turn_budget_continuation"
  | "fallback"
  | "process_loss_retry"
  | "pause_resume"
  | "other";

/**
 * Exact error-code → category table for this answer (amendment 1: codes seen live
 * in 30 days; `timeout`, `context_budget_exceeded` and `pi_noop_stdin_eof` have no
 * live count but are registered write-path codes). Exact match only — an unknown
 * code is `unclassified_error_code`, never a text match.
 */
export const RUN_ERROR_CODE_CATEGORIES: Readonly<Record<string, OpsRunDiagnosisFindingCategory>> = {
  // provider
  provider_rate_limited: "provider",
  adapter_failed: "provider",
  // run_limit
  turn_budget_exceeded: "run_limit",
  per_call_time_fuse_exceeded: "run_limit",
  commandcode_max_turns: "run_limit",
  output_length_exceeded: "run_limit",
  context_budget_exceeded: "run_limit",
  turn_budget_continuation_checkpoint_invalid: "run_limit",
  no_progress_loop: "run_limit",
  // queue_or_process
  stale_queued: "queue_or_process",
  shutdown_interrupted: "queue_or_process",
  execution_stale_timeout: "queue_or_process",
  process_lost: "queue_or_process",
  timeout: "queue_or_process",
  child_process_start_rejected: "queue_or_process",
  pi_noop_stdin_eof: "queue_or_process",
  // result_missing
  commandcode_missing_result: "result_missing",
  // cancelled
  cancelled: "cancelled",
  issue_done_child_not_exited: "cancelled",
  issue_status_blocked: "cancelled",
  // contract_or_permission
  workflow_step_kb_contract_invalid: "contract_or_permission",
  commandcode_permission_denied: "contract_or_permission",
  heartbeat_recovery_blocked: "contract_or_permission",
  // database
  "55P03": "database",
  "23505": "database",
};

/** One suggested next step per category (fixed vocabulary, no per-code list). */
const CATEGORY_SUGGESTED_NEXT_STEPS: Readonly<Record<OpsRunDiagnosisFindingCategory, OpsRunDiagnosisSuggestedNextStep>> = {
  provider: "wait_for_recovery",
  run_limit: "wait_for_recovery",
  queue_or_process: "wait_for_recovery",
  result_missing: "inspect_step_input",
  cancelled: "none",
  contract_or_permission: "ask_human",
  database: "wait_for_recovery",
  qa: "inspect_step_input",
  human: "ask_human",
  unknown: "inspect_step_input",
};

const STATE_BY_RAW_STATUS: Readonly<Record<string, OpsRunDiagnosisState>> = {
  queued: "waiting",
  running: "running",
  succeeded: "succeeded",
  failed: "failed",
  timed_out: "failed",
  cancelled: "cancelled",
};

/** Relation wake reasons (amendment 2). Values outside this list are `other`. */
const RELATION_WAKE_REASONS = new Set([
  "adapter_failed_retry",
  "adapter_fallback",
  "process_lost_retry",
  "agent_pause_resume",
]);

const LADDER_WAKE_REASON = "provider_403_retry";
const QUEUE_HOLD_EVENT_TYPE = "queue_claim_held";
const QA_VERDICT_EVENT_TYPE = "workflow_validation_verdict";
const QA_VERDICT_VALUE = "request_changes";
/** `adapter_failed` is collective (429/5xx/…) — the answer says it is unspecific. */
const ADAPTER_FAILED_UNSPECIFIC_LIMIT = "adapter_failed_is_unspecific";

/** Amendment 6: only printable code-like values may be surfaced as codes. */
const PRINTABLE_CODE_PATTERN = /^[A-Za-z0-9_:.-]{1,64}$/;
const UNPRINTABLE_CODE = "unprintable_code";
/** Binding note (round 2): the literal model value "unknown" is given as null. */
const UNKNOWN_MODEL_VALUE = "unknown";

const SUCCESSOR_ROW_LIMIT = 200;
const RECOVERY_CHAIN_LIMIT = 10;
const VERDICT_EVENT_LIMIT = 20;

// ── answer types ─────────────────────────────────────────────────────────────

export interface OpsRunDiagnosisRun {
  id: string;
  agentId: string;
  agentName: string | null;
  issueId: string | null;
  issueIdentifier: string | null;
  missionId: string | null;
  workflowStepRunId: string | null;
  /** Raw DB status; `timed_out` stays raw here while `state` maps it to failed. */
  status: string;
  errorCode: string | null;
  wakeReason: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** usage_json->>'model'; the literal "unknown" is given as null. */
  model: string | null;
  /** context_snapshot->>'fallbackModel' (structured field only). */
  fallbackModel: string | null;
}

export interface OpsRunDiagnosisRecoveryChainEntry {
  id: string;
  status: string;
  errorCode: string | null;
  relation: OpsRunDiagnosisRelation;
}

export interface OpsRunDiagnosisRecovery {
  outcome: OpsRunDiagnosisRecoveryOutcome;
  /** Later runs that name this run, in order of time, capped at 10. */
  chain: OpsRunDiagnosisRecoveryChainEntry[];
}

export interface OpsRunDiagnosisEvidence {
  source: string;
  id: string;
  field: string;
  /** Only a fixed-list code, an id, a number, a time — or null. */
  value: string | number | null;
}

export interface OpsRunDiagnosisFinding {
  code: string;
  category: OpsRunDiagnosisFindingCategory;
  evidence: OpsRunDiagnosisEvidence[];
  suggestedNextStep: OpsRunDiagnosisSuggestedNextStep;
}

export interface OpsRunDiagnosis {
  run: OpsRunDiagnosisRun;
  state: OpsRunDiagnosisState;
  /** Newest recorded queue_claim_held event of this run (by created_at, then id). */
  lastRecordedHold: { eventId: string; reasonCode: string } | null;
  recovery: OpsRunDiagnosisRecovery;
  findings: OpsRunDiagnosisFinding[];
  /** What this answer does not know, as fixed codes. */
  limits: string[];
}

// ── small pure helpers ───────────────────────────────────────────────────────

/**
 * A code value may be surfaced only when it is printable and code-like; anything
 * else (error text smuggled into a code column, control characters, >64 chars)
 * is replaced by the fixed marker `unprintable_code`. Never returns the raw value
 * otherwise — the raw column is never selected elsewhere.
 */
function printableCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return PRINTABLE_CODE_PATTERN.test(value) ? value : UNPRINTABLE_CODE;
}

/** Structured single-key model value: non-strings, "unknown" and non-code-like values become null. */
function modelValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value === UNKNOWN_MODEL_VALUE) return null;
  return PRINTABLE_CODE_PATTERN.test(value) ? value : null;
}

function isoTime(value: Date | string | null): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

function relationOf(wakeReason: string | null, retryReason: string | null): OpsRunDiagnosisRelation {
  // Only values of the fixed list (RELATION_WAKE_REASONS) are interpreted; anything else is `other`.
  if (wakeReason == null || !RELATION_WAKE_REASONS.has(wakeReason)) return "other";
  if (wakeReason === "adapter_failed_retry") {
    return retryReason === "turn_budget_exceeded" ? "turn_budget_continuation" : "retry";
  }
  if (wakeReason === "adapter_fallback") return "fallback";
  if (wakeReason === "process_lost_retry") return "process_loss_retry";
  if (wakeReason === "agent_pause_resume") return "pause_resume";
  return "other";
}

// ── loader row types ─────────────────────────────────────────────────────────

interface LoadedRunRow {
  id: string;
  companyId: string;
  agentId: string;
  issueId: string | null;
  workflowStepRunId: string | null;
  workflowExecutionGeneration: number | null;
  wakeupRequestId: string | null;
  status: string;
  errorCode: string | null;
  /** `error is not null` — the text itself is never selected. */
  hasErrorText: boolean | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  model: string | null;
  fallbackModel: string | null;
  contextWakeReason: string | null;
}

interface LoadedSuccessorRow {
  id: string;
  status: string;
  errorCode: string | null;
  createdAt: Date;
  retryOfRunId: string | null;
  contextRetryOfRunId: string | null;
  contextWakeReason: string | null;
  contextRetryReason: string | null;
}

interface LoadedVerdictEvent {
  id: string;
  executionGeneration: number | null;
  heartbeatRunId: string | null;
}

/** Inputs of the pure builder — loaded rows only, no db access inside. */
export interface OpsRunDiagnosisInput {
  run: LoadedRunRow;
  agentName: string | null;
  issue: { id: string; identifier: string | null; missionId: string | null } | null;
  wakeup: { reason: string | null; workflowExecutionGeneration: number | null } | null;
  successors: LoadedSuccessorRow[];
  /** The successor query returned a full page (limit reached). */
  successorsTruncated: boolean;
  lastHold: { id: string; reasonCode: string | null } | null;
  verdictEvents: LoadedVerdictEvent[];
  operatorApprovalWait: OperatorApprovalWaitMarker;
}

/** A successor "names" its parent through the retry column, or — for the
 * provider-403 ladder promotion, which only stamps the deferred wake context —
 * through `context_snapshot->>'retryOfRunId'`. All other producers set both. */
function parentRefOf(row: LoadedSuccessorRow): string | null {
  if (row.retryOfRunId) return row.retryOfRunId;
  if (typeof row.contextRetryOfRunId === "string" && row.contextRetryOfRunId.length > 0) {
    return row.contextRetryOfRunId;
  }
  return null;
}

// ── pure builder ─────────────────────────────────────────────────────────────

/** Pure function over loaded rows: no queries, no clock, no randomness. */
export function buildOpsRunDiagnosis(input: OpsRunDiagnosisInput): OpsRunDiagnosis {
  const { run, agentName, issue, wakeup, successors, successorsTruncated, lastHold, verdictEvents, operatorApprovalWait } = input;
  const limits: string[] = [];
  const findings: OpsRunDiagnosisFinding[] = [];

  const state = STATE_BY_RAW_STATUS[run.status] ?? "failed";

  // ── run summary (structured fields only) ──
  const summary: OpsRunDiagnosisRun = {
    id: run.id,
    agentId: run.agentId,
    agentName,
    issueId: run.issueId,
    issueIdentifier: issue?.identifier ?? null,
    missionId: issue?.missionId ?? null,
    workflowStepRunId: run.workflowStepRunId,
    status: run.status,
    errorCode: printableCode(run.errorCode),
    wakeReason: printableCode(wakeup?.reason ?? run.contextWakeReason),
    createdAt: isoTime(run.createdAt) ?? "",
    startedAt: isoTime(run.startedAt),
    finishedAt: isoTime(run.finishedAt),
    model: modelValue(run.model),
    fallbackModel: modelValue(run.fallbackModel),
  };

  if (run.hasErrorText) limits.push("error_text_not_interpreted");

  // ── last recorded hold ──
  const lastRecordedHold: OpsRunDiagnosis["lastRecordedHold"] = lastHold
    ? { eventId: lastHold.id, reasonCode: printableCode(lastHold.reasonCode) ?? UNPRINTABLE_CODE }
    : null;
  if (state === "waiting" && lastHold) {
    findings.push({
      code: "queue_claim_hold",
      category: "queue_or_process",
      evidence: [
        { source: "workflow_transition_event", id: lastHold.id, field: "reason_code", value: lastRecordedHold!.reasonCode },
      ],
      suggestedNextStep: "wait_for_recovery",
    });
  }

  // ── recovery walk (visited set — reference loops end) ──
  const visited = new Set<string>([run.id]);
  let chainRows: LoadedSuccessorRow[] = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const row of successors) {
      if (visited.has(row.id)) continue;
      const parentRef = parentRefOf(row);
      if (parentRef && visited.has(parentRef)) {
        visited.add(row.id);
        chainRows.push(row);
        progressed = true;
      }
    }
  }
  // in order of time (created_at, then id — the loader order)
  chainRows = [...chainRows].sort((a, b) =>
    a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  let outcome: OpsRunDiagnosisRecoveryOutcome;
  if (run.status === "succeeded") {
    outcome = "not_needed";
  } else if (!run.issueId) {
    outcome = "unknown";
    limits.push("run_without_issue");
  } else {
    if (successorsTruncated) limits.push("recovery_chain_truncated");
    if (chainRows.length === 0) {
      outcome = successorsTruncated ? "unknown" : "none";
    } else if (chainRows.some((row) => row.status === "succeeded")) {
      outcome = "recovered";
    } else if (chainRows.some((row) => row.status === "queued" || row.status === "running")) {
      outcome = "in_progress";
    } else {
      // every chain row ended without success
      outcome = successorsTruncated ? "unknown" : "not_recovered";
    }
    if (chainRows.length > RECOVERY_CHAIN_LIMIT) limits.push("recovery_chain_truncated");
  }
  const chain: OpsRunDiagnosisRecoveryChainEntry[] = chainRows
    .slice(0, RECOVERY_CHAIN_LIMIT)
    .map((row) => ({
      id: row.id,
      status: row.status,
      errorCode: printableCode(row.errorCode),
      relation: relationOf(row.contextWakeReason, printableCode(row.contextRetryReason)),
    }));

  // ── binding note: provider-403 ladder retries name their group's anchor ──
  for (const row of successors) {
    if (visited.has(row.id)) continue; // this run can see it through its own chain
    const parentRef = parentRefOf(row);
    if (
      row.contextWakeReason === LADDER_WAKE_REASON &&
      parentRef &&
      parentRef !== run.id
    ) {
      limits.push("anchored_recovery_not_visible");
      break;
    }
  }

  // ── error-code findings (exact table only; error text is never read) ──
  if (run.errorCode != null) {
    const tableCategory = RUN_ERROR_CODE_CATEGORIES[run.errorCode];
    if (tableCategory) {
      findings.push({
        code: printableCode(run.errorCode) ?? UNPRINTABLE_CODE,
        category: tableCategory,
        evidence: [{ source: "heartbeat_run", id: run.id, field: "error_code", value: printableCode(run.errorCode) }],
        suggestedNextStep: CATEGORY_SUGGESTED_NEXT_STEPS[tableCategory],
      });
      if (run.errorCode === "adapter_failed") limits.push(ADAPTER_FAILED_UNSPECIFIC_LIMIT);
    } else {
      findings.push({
        code: "unclassified_error_code",
        category: "unknown",
        evidence: [{ source: "heartbeat_run", id: run.id, field: "error_code", value: printableCode(run.errorCode) }],
        suggestedNextStep: CATEGORY_SUGGESTED_NEXT_STEPS.unknown,
      });
    }
  } else if (state === "failed") {
    // binding note (round 2): a failed run without an error code is itself a finding
    findings.push({
      code: "error_code_missing",
      category: "unknown",
      evidence: [{ source: "heartbeat_run", id: run.id, field: "error_code", value: null }],
      suggestedNextStep: CATEGORY_SUGGESTED_NEXT_STEPS.unknown,
    });
  }

  // ── QA verdict (own attempt only) ──
  if (run.workflowStepRunId) {
    // binding note (round 2): the generation comes from the RUN row (fallback: its
    // wakeup row) — never from the current workflow_step_runs row.
    const generation = run.workflowExecutionGeneration ?? wakeup?.workflowExecutionGeneration ?? null;
    let own: LoadedVerdictEvent | null = null;
    let withoutAttempt = false;
    for (const event of verdictEvents) {
      const isOwn =
        (event.executionGeneration != null && event.executionGeneration === generation) ||
        (event.executionGeneration == null && event.heartbeatRunId === run.id);
      if (isOwn && own === null) own = event;
      if (!isOwn && event.executionGeneration == null && event.heartbeatRunId !== run.id) {
        withoutAttempt = true;
      }
    }
    if (withoutAttempt) limits.push("verdict_without_attempt");
    if (own) {
      findings.push({
        code: "qa_request_changes",
        category: "qa",
        evidence: [{ source: "workflow_transition_event", id: own.id, field: "verdict", value: QA_VERDICT_VALUE }],
        suggestedNextStep: CATEGORY_SUGGESTED_NEXT_STEPS.qa,
      });
    }
  }

  // ── waiting for a person (existing safe marker; ids only, no invented status) ──
  if (operatorApprovalWait.waiting) {
    const evidence: OpsRunDiagnosisEvidence[] = [
      ...operatorApprovalWait.operatorDecisionIds.map((id) => ({
        source: "operator_decision", id, field: "id", value: id,
      })),
      ...operatorApprovalWait.approvalIds.map((id) => ({
        source: "approval", id, field: "id", value: id,
      })),
    ];
    if (evidence.length > 0) {
      findings.push({
        code: "waiting_on_operator_approval",
        category: "human",
        evidence,
        suggestedNextStep: CATEGORY_SUGGESTED_NEXT_STEPS.human,
      });
    }
  }

  return {
    run: summary,
    state,
    lastRecordedHold,
    recovery: { outcome, chain },
    findings,
    limits: Array.from(new Set(limits)),
  };
}

// ── loader (bounded queries on existing indexes) ─────────────────────────────

/**
 * Read-only loader for one run's diagnosis. Returns null when the run is unknown
 * or belongs to another company (the route answers 404 for both, identically).
 * All queries are bounded and use existing indexes: heartbeat_runs PK,
 * agents/issues/agent_wakeup_requests PKs, heartbeat_runs_company_issue_created_idx,
 * workflow_transition_events_heartbeat_run_event_idx and the step_generation index.
 */
export async function loadOpsRunDiagnosis(
  db: Db,
  params: { companyId: string; runId: string },
): Promise<OpsRunDiagnosis | null> {
  const { companyId, runId } = params;

  // Run row: single jsonb keys only (`->>`); the error column is reduced to a
  // null-check in SQL so the text never reaches this process.
  const [runRow] = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      issueId: heartbeatRuns.issueId,
      workflowStepRunId: heartbeatRuns.workflowStepRunId,
      workflowExecutionGeneration: heartbeatRuns.workflowExecutionGeneration,
      wakeupRequestId: heartbeatRuns.wakeupRequestId,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      hasErrorText: sql<boolean | null>`${heartbeatRuns.error} is not null`,
      createdAt: heartbeatRuns.createdAt,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
      model: sql<string | null>`${heartbeatRuns.usageJson} ->> 'model'`,
      fallbackModel: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'fallbackModel'`,
      contextWakeReason: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'wakeReason'`,
    })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, runId))
    .limit(1);

  if (!runRow || runRow.companyId !== companyId) return null;
  const run = runRow as LoadedRunRow;

  const [agentRow, issueRow, wakeupRow, successorRows, holdRows, verdictRows, approvalWait] =
    await Promise.all([
      db
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(eq(agents.id, run.agentId))
        .limit(1),
      run.issueId
        ? db
            .select({ id: issues.id, identifier: issues.identifier, missionId: issues.missionId })
            .from(issues)
            .where(eq(issues.id, run.issueId))
            .limit(1)
        : Promise.resolve([] as { id: string; identifier: string | null; missionId: string | null }[]),
      run.wakeupRequestId
        ? db
            .select({
              reason: agentWakeupRequests.reason,
              workflowExecutionGeneration: agentWakeupRequests.workflowExecutionGeneration,
            })
            .from(agentWakeupRequests)
            .where(eq(agentWakeupRequests.id, run.wakeupRequestId))
            .limit(1)
        : Promise.resolve([] as { reason: string | null; workflowExecutionGeneration: number | null }[]),
      run.issueId
        ? db
            .select({
              id: heartbeatRuns.id,
              status: heartbeatRuns.status,
              errorCode: heartbeatRuns.errorCode,
              createdAt: heartbeatRuns.createdAt,
              retryOfRunId: heartbeatRuns.retryOfRunId,
              contextRetryOfRunId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'retryOfRunId'`,
              contextWakeReason: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'wakeReason'`,
              contextRetryReason: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'retryReason'`,
            })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.companyId, companyId),
                eq(heartbeatRuns.issueId, run.issueId),
                gte(heartbeatRuns.createdAt, run.createdAt),
              ),
            )
            .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id))
            .limit(SUCCESSOR_ROW_LIMIT)
        : Promise.resolve([] as LoadedSuccessorRow[]),
      db
        .select({
          id: workflowTransitionEvents.id,
          reasonCode: workflowTransitionEvents.reasonCode,
        })
        .from(workflowTransitionEvents)
        .where(
          and(
            eq(workflowTransitionEvents.companyId, companyId),
            eq(workflowTransitionEvents.heartbeatRunId, runId),
            eq(workflowTransitionEvents.eventType, QUEUE_HOLD_EVENT_TYPE),
          ),
        )
        .orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id))
        .limit(1),
      run.workflowStepRunId
        ? db
            .select({
              id: workflowTransitionEvents.id,
              executionGeneration: workflowTransitionEvents.executionGeneration,
              heartbeatRunId: workflowTransitionEvents.heartbeatRunId,
            })
            .from(workflowTransitionEvents)
            .where(
              and(
                eq(workflowTransitionEvents.companyId, companyId),
                eq(workflowTransitionEvents.workflowStepRunId, run.workflowStepRunId),
                eq(workflowTransitionEvents.eventType, QA_VERDICT_EVENT_TYPE),
                eq(workflowTransitionEvents.verdict, QA_VERDICT_VALUE),
              ),
            )
            .orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id))
            .limit(VERDICT_EVENT_LIMIT)
        : Promise.resolve([] as LoadedVerdictEvent[]),
      run.issueId ? safeMarkerForIssue(db, run.issueId) : Promise.resolve(null),
    ]);

  const successorsTruncated = successorRows.length === SUCCESSOR_ROW_LIMIT;
  const lastHold = holdRows[0] ? { id: holdRows[0].id, reasonCode: holdRows[0].reasonCode } : null;

  return buildOpsRunDiagnosis({
    run,
    agentName: agentRow[0]?.name ?? null,
    issue: issueRow[0] ?? null,
    wakeup: wakeupRow[0]
      ? {
          reason: wakeupRow[0].reason,
          workflowExecutionGeneration: wakeupRow[0].workflowExecutionGeneration,
        }
      : null,
    successors: successorRows as LoadedSuccessorRow[],
    successorsTruncated,
    lastHold,
    verdictEvents: verdictRows as LoadedVerdictEvent[],
    operatorApprovalWait: approvalWait ?? { waiting: false, operatorDecisionIds: [], approvalIds: [] },
  });
}
