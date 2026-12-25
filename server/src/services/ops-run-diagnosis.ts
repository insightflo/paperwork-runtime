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
// Every OTHER string of the answer is a fixed vocabulary, a DB id, a DB enum
// status, an ISO time, or a value that passes a strict pattern; wake reasons and
// hold codes additionally must be values the server itself writes — anything
// else is the fixed marker `unlisted`, never the raw value. When no structured
// authority exists for a question, the answer says so in `limits` instead of
// guessing.
//
// Read-only contract: SELECTs only — no write, wake, lock, activity entry or
// cache. `state`/`recovery.outcome` are diagnostic labels, not execution proof.

import { and, asc, desc, eq, gte, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { agentWakeupRequests, agents, heartbeatRuns, issues, workflowTransitionEvents } from "@paperwork/db";
import { CLAIM_HOLD_REASON_CODES } from "./heartbeat-queue-claim.js";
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
  | "later_run_of_step"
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

/** Fixed marker for a wake reason / hold code outside the server's own vocabulary. */
const UNLISTED_VALUE = "unlisted";

/**
 * Wake reasons the server itself writes into `agent_wakeup_requests.reason` and
 * `context_snapshot.wakeReason` (rework 1: no free text through "structured"
 * columns — the wake API accepts an arbitrary caller-supplied reason, so only
 * this list is echoed). Rework 2 completed the list from a full audit of every
 * writer in server/src: every call of the wakeup functions (heartbeat.wakeup /
 * enqueueWakeup / queueIssueAssignmentWakeup), every insert into
 * agent_wakeup_requests (insertWorkflowWakeRequest, the direct inserts and the
 * skipped-wake writer), every update that sets `reason`
 * (heartbeat-followup-promotion.ts: "issue_execution_promoted"), and every
 * literal/constant `wakeReason` context write. Sources: heartbeat-retry-enqueue.ts,
 * heartbeat-adapter-fallback-enqueue.ts, heartbeat-pause-delivery.ts,
 * heartbeat-provider403-ladder.ts, heartbeat-enqueue-wakeup.ts (incl. its fixed
 * skipped-wake literals), heartbeat-followup-promotion.ts, heartbeat-public-surface.ts,
 * heartbeat-fanout-barrier.ts, heartbeat-wp-registration-retry.ts,
 * heartbeat-finalize-linked-runs.ts, heartbeat-release-post-tx-flush.ts,
 * heartbeat-terminal-release-drain.ts, heartbeat-request-changes-owner-action.ts,
 * workflow/workflow-step-wake.ts, workflow/cap-recovery-queue.ts,
 * workflow/control-flow/qa-remediation-completion.ts,
 * workflow/control-flow/qa-correction-followup-reconcile.ts,
 * workflow/control-flow/qa-correction-delivery-root.ts,
 * issue-create-side-effects.ts, issue-update-side-effects.ts,
 * missions/plan-qa-wakeup.ts, missions/dead-target-owner-liveness.ts,
 * missions/owner-human-response.ts, missions/owner-unblock-anchor.ts,
 * missions/supervision-main.ts, missions/owner-action-unblock-handback.ts,
 * missions/qa-rework-cap-oversight-wake.ts, missions/tool-recovery-card.ts,
 * missions/exception-huddle-service.ts, missions/exception-huddle-timeout-db.ts,
 * missions/exception-huddle-decision-executor.ts,
 * operator-decision-continuation-worker.ts, bot-terminal-channel.ts,
 * channel/telegram/commands.ts, services/scheduler/cron-wakeup.ts, app.ts,
 * routes/{issues,missions,approvals,approval-grant-scopes,operator-decisions}.ts.
 * The reason → file:line table lives in
 * `.herdr/verify/coder-rundiag-report.md` (rework 2 section). Reasons that stay
 * `unlisted` BY DESIGN: values only agents/operators/plugins send through the
 * wake API or plugin host (routes/agents.ts req.body.reason;
 * plugin-host-services.ts params.reason), template-built skip reasons
 * (`agent.<status>`), and anything else outside this list. Display-only.
 */
const LISTED_WAKE_REASONS = new Set([
  // relation-carrying retry / fallback / pause reasons
  "adapter_failed_retry",
  "adapter_fallback",
  "process_lost_retry",
  "agent_pause_resume",
  "provider_403_retry",
  // queue / issue admission wakes
  "issue_assigned",
  "issue_checked_out",
  "issue_status_changed",
  "issue_execution_deferred",
  "issue_execution_promoted",
  "issue_execution_issue_not_found",
  "issue_execution_same_name",
  "operations_mission_issue_deferred_to_main_executor",
  "workflow_step_runnable",
  "heartbeat_timer",
  "enterprise_bot_inbound",
  "scheduled_wakeup",
  // skipped-wake bookkeeping (fixed literals on rows that never become runs)
  "mission.terminal",
  "budget.blocked",
  "heartbeat.disabled",
  "heartbeat.wakeOnDemand.disabled",
  // comment / approval / telegram wakes
  "issue_comment_mentioned",
  "issue_commented",
  "issue_reopened_via_comment",
  "approval_approved",
  "telegram_ops_chat_message",
  "collab_thread_message",
  // operator decision / mission owner wakes
  "operator_decision_resolved",
  "operator_decision_resolved_assignee_wakeup",
  "mission_owner_planning_issue_created",
  "mission_owner_plan_rework_requested",
  "mission_owner_plan_submission_missing",
  "mission_validation_request_changes",
  "plan_qa_evidence_resubmission",
  "owner_decision_replan_mission",
  "mission_owner_periodic_review",
  "mission_oversight_failure",
  "mission_oversight_liveness_ghost",
  "mission_owner_decision_dispatch_stalled",
  "mission_stale_source_issue_wakeup",
  "mission_terminal_run_closeout",
  "mission_workproduct_reuse_wakeup",
  "mission_unblock_action_created",
  "mission_unblock_action_stalled",
  "owner_action_unblock_handback_report",
  "qa_rework_cap_oversight_created",
  "tool_step_failure_recovery_created",
  "post_cancel_owner_turn_before_backstop",
  "pre_backstop_owner_turn_before_backstop",
  // redispatch / retry / recovery wakes
  "missing_evidence_redispatch",
  "retry_failed_run",
  "retry_stale_busy_runtime",
  "work_product_registration_retry",
  "fanout_child_failed",
  // legacy production values whose direct writers were removed from the server
  // (still read by missions/recovery-ownership-guard.ts and named by the plan)
  "mission_owner_retry_source_issue",
  "mission_owner_decision_retry_source_issue",
  // exception huddle wakes
  "exception_huddle_convened",
  "exception_huddle_timeout_chair_decision_required",
]);

/** Hold reason codes: the fixed list the queue claim path itself writes. */
const CLAIM_HOLD_REASON_CODE_SET = new Set<string>(CLAIM_HOLD_REASON_CODES);

/** Issue identifiers: the fixed `PREFIX-123` shape (else null; the id stays). */
const ISSUE_IDENTIFIER_PATTERN = /^[A-Z][A-Z0-9]*-[0-9]+$/;
/**
 * Model ids (rework 1): slash and `[1m]` are real model ids, so the adapter-written
 * `usage_json->>'model'` / `context_snapshot->>'fallbackModel'` values may carry
 * `._:/+[]-`. An e-mail address fails on `@`; the literal "unknown" is null.
 */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]{0,99}$/;

/** Amendment 6: only printable code-like values may be surfaced as codes. */
const PRINTABLE_CODE_PATTERN = /^[A-Za-z0-9_:.-]{1,64}$/;
const UNPRINTABLE_CODE = "unprintable_code";
/** Binding note (round 2): the literal model value "unknown" is given as null. */
const UNKNOWN_MODEL_VALUE = "unknown";

const SUCCESSOR_ROW_LIMIT = 200;
const RECOVERY_CHAIN_LIMIT = 10;
/** Verdict queries (rework 1): step+generation in SQL, newest first, small caps. */
const VERDICT_OWN_QUERY_LIMIT = 5;
const VERDICT_HEARTBEAT_QUERY_LIMIT = 1;
const VERDICT_EXISTENCE_QUERY_LIMIT = 1;
/** Ladder retries of the issue, newest first, without the time bound (rework 1). */
const LADDER_RETRY_QUERY_LIMIT = 20;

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

/** Wake reason: only server-written values are echoed; anything else is `unlisted`. */
function listedWakeReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return LISTED_WAKE_REASONS.has(value) ? value : UNLISTED_VALUE;
}

/** Hold code: only values of CLAIM_HOLD_REASON_CODES; anything else is `unlisted`. */
function listedHoldCode(value: unknown): string {
  if (typeof value !== "string") return UNLISTED_VALUE;
  return CLAIM_HOLD_REASON_CODE_SET.has(value) ? value : UNLISTED_VALUE;
}

/** Issue identifier: the fixed `PREFIX-123` shape, otherwise null (id is kept). */
function issueIdentifierValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return ISSUE_IDENTIFIER_PATTERN.test(value) ? value : null;
}

/** Structured single-key model value: non-strings, "unknown" and values outside
 * the adapter-written model-id pattern become null (rework 1). */
function modelValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value === UNKNOWN_MODEL_VALUE) return null;
  return MODEL_ID_PATTERN.test(value) ? value : null;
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

/** Rows that can name a parent run: the retry column, or — for the provider-403
 * ladder promotion, which only stamps the deferred wake context — the context key. */
interface ParentRefRow {
  id: string;
  retryOfRunId: string | null;
  contextRetryOfRunId: string | null;
}

interface LoadedSuccessorRow extends ParentRefRow {
  status: string;
  errorCode: string | null;
  createdAt: Date;
  workflowStepRunId: string | null;
  contextWakeReason: string | null;
  contextRetryReason: string | null;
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
  /** Ladder retries of the issue WITHOUT the time bound (rework 1), newest first. */
  ladderRetries: ParentRefRow[];
  lastHold: { id: string; reasonCode: string | null } | null;
  /** Newest request_changes verdict event of the run's own attempt (SQL-scoped). */
  ownVerdictEventId: string | null;
  /** A verdict event of the step exists whose attempt cannot be determined. */
  hasUnattributedVerdict: boolean;
  operatorApprovalWait: OperatorApprovalWaitMarker;
}

/** A successor "names" its parent through the retry column, or — for the
 * provider-403 ladder promotion, which only stamps the deferred wake context —
 * through `context_snapshot->>'retryOfRunId'`. All other producers set both. */
function parentRefOf(row: ParentRefRow): string | null {
  if (row.retryOfRunId) return row.retryOfRunId;
  if (typeof row.contextRetryOfRunId === "string" && row.contextRetryOfRunId.length > 0) {
    return row.contextRetryOfRunId;
  }
  return null;
}

// ── pure builder ─────────────────────────────────────────────────────────────

/** Pure function over loaded rows: no queries, no clock, no randomness. */
export function buildOpsRunDiagnosis(input: OpsRunDiagnosisInput): OpsRunDiagnosis {
  const { run, agentName, issue, wakeup, successors, successorsTruncated, ladderRetries, lastHold, ownVerdictEventId, hasUnattributedVerdict, operatorApprovalWait } = input;
  const limits: string[] = [];
  const findings: OpsRunDiagnosisFinding[] = [];

  const state = STATE_BY_RAW_STATUS[run.status] ?? "failed";

  // ── run summary (structured fields only) ──
  const summary: OpsRunDiagnosisRun = {
    id: run.id,
    agentId: run.agentId,
    agentName,
    issueId: run.issueId,
    issueIdentifier: issueIdentifierValue(issue?.identifier),
    missionId: issue?.missionId ?? null,
    workflowStepRunId: run.workflowStepRunId,
    status: run.status,
    errorCode: printableCode(run.errorCode),
    wakeReason: listedWakeReason(wakeup?.reason ?? run.contextWakeReason),
    createdAt: isoTime(run.createdAt) ?? "",
    startedAt: isoTime(run.startedAt),
    finishedAt: isoTime(run.finishedAt),
    model: modelValue(run.model),
    fallbackModel: modelValue(run.fallbackModel),
  };

  if (run.hasErrorText) limits.push("error_text_not_interpreted");

  // ── last recorded hold ──
  const lastRecordedHold: OpsRunDiagnosis["lastRecordedHold"] = lastHold
    ? { eventId: lastHold.id, reasonCode: listedHoldCode(lastHold.reasonCode) }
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
  // "Later runs" are rows that name a visited run (retry/fallback/ladder/pause
  // links) OR — rework 1 — rows of the SAME workflow step run created after the
  // diagnosed run (relation `later_run_of_step`); both count for the outcome.
  const isAfterRun = (row: LoadedSuccessorRow): boolean =>
    row.createdAt.getTime() > run.createdAt.getTime() ||
    (row.createdAt.getTime() === run.createdAt.getTime() && row.id > run.id);

  const visited = new Set<string>([run.id]);
  const chainRows: Array<{ row: LoadedSuccessorRow; relation: OpsRunDiagnosisRelation }> = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const row of successors) {
      if (visited.has(row.id)) continue;
      const parentRef = parentRefOf(row);
      const linked = parentRef != null && visited.has(parentRef);
      const sameStep =
        run.workflowStepRunId != null &&
        row.workflowStepRunId === run.workflowStepRunId &&
        isAfterRun(row);
      if (linked || sameStep) {
        visited.add(row.id);
        chainRows.push({
          row,
          relation: linked
            ? relationOf(row.contextWakeReason, printableCode(row.contextRetryReason))
            : "later_run_of_step",
        });
        progressed = true;
      }
    }
  }
  // in order of time (created_at, then id — the loader order)
  chainRows.sort((a, b) =>
    a.row.createdAt.getTime() - b.row.createdAt.getTime() || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0),
  );

  // Later runs of the issue that are neither linked nor of the same step run:
  // the outcome is not changed, but the answer says so (rework 1).
  const hasUnlinkedLaterRuns = successors.some((row) => !visited.has(row.id) && isAfterRun(row));

  // ── limits are independent of the outcome (rework 1): a succeeded run gets
  // run_without_issue / recovery_chain_truncated / unlinked_later_runs too. ──
  if (!run.issueId) limits.push("run_without_issue");
  if (successorsTruncated) limits.push("recovery_chain_truncated");
  if (chainRows.length > RECOVERY_CHAIN_LIMIT) limits.push("recovery_chain_truncated");
  if (hasUnlinkedLaterRuns) limits.push("unlinked_later_runs");

  let outcome: OpsRunDiagnosisRecoveryOutcome;
  if (run.status === "succeeded") {
    outcome = "not_needed";
  } else if (!run.issueId) {
    outcome = "unknown";
  } else if (chainRows.length === 0) {
    outcome = successorsTruncated ? "unknown" : "none";
  } else if (chainRows.some((entry) => entry.row.status === "succeeded")) {
    outcome = "recovered";
  } else if (chainRows.some((entry) => entry.row.status === "queued" || entry.row.status === "running")) {
    outcome = "in_progress";
  } else {
    // every chain row ended without success
    outcome = successorsTruncated ? "unknown" : "not_recovered";
  }
  const chain: OpsRunDiagnosisRecoveryChainEntry[] = chainRows
    .slice(0, RECOVERY_CHAIN_LIMIT)
    .map((entry) => ({
      id: entry.row.id,
      status: entry.row.status,
      errorCode: printableCode(entry.row.errorCode),
      relation: entry.relation,
    }));

  // ── binding note: provider-403 ladder retries name their group's anchor ──
  // Rework 1: looked up WITHOUT the time bound, so a ladder retry that predates
  // the diagnosed run still produces the limit for a non-anchor run.
  for (const row of ladderRetries) {
    if (visited.has(row.id)) continue; // this run can see it through its own chain
    const parentRef = parentRefOf(row);
    if (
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
  // Rework 1: the attempt generation is resolved in the loader (run row, else its
  // wakeup row) and the queries are scoped in SQL (step + generation index; null
  // generation only through this run's heartbeat). The builder only labels rows.
  if (run.workflowStepRunId && ownVerdictEventId) {
    findings.push({
      code: "qa_request_changes",
      category: "qa",
      evidence: [{ source: "workflow_transition_event", id: ownVerdictEventId, field: "verdict", value: QA_VERDICT_VALUE }],
      suggestedNextStep: CATEGORY_SUGGESTED_NEXT_STEPS.qa,
    });
  }
  if (run.workflowStepRunId && hasUnattributedVerdict) limits.push("verdict_without_attempt");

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
 * workflow_transition_events_heartbeat_run_event_idx, the step_generation index
 * and (for the null-generation verdict events) the heartbeat_run_event index.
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

  // First batch: independent row lookups (PK / indexed, all bounded).
  const [agentRow, issueRow, wakeupRow, successorRows, ladderRows, holdRows, approvalWait] =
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
              workflowStepRunId: heartbeatRuns.workflowStepRunId,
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
      // Rework 1: ladder retries of the issue WITHOUT the time bound (newest
      // first, bounded) — a retry naming another run's anchor matters even when
      // it predates the diagnosed run.
      run.issueId
        ? db
            .select({
              id: heartbeatRuns.id,
              retryOfRunId: heartbeatRuns.retryOfRunId,
              contextRetryOfRunId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'retryOfRunId'`,
            })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.companyId, companyId),
                eq(heartbeatRuns.issueId, run.issueId),
                sql`${heartbeatRuns.contextSnapshot} ->> 'wakeReason' = ${LADDER_WAKE_REASON}`,
              ),
            )
            .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
            .limit(LADDER_RETRY_QUERY_LIMIT)
        : Promise.resolve([] as ParentRefRow[]),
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
      run.issueId ? safeMarkerForIssue(db, run.issueId) : Promise.resolve(null),
    ]);

  // Second batch: the QA verdict queries need the attempt generation (run row,
  // else its wakeup row — binding note round 2: never the step row's current
  // value), so they run after the wakeup row is loaded. Rework 1: step run and
  // generation are filtered in SQL (step_generation index) so newer verdicts of
  // other attempts cannot push the run's own attempt out of a row cap.
  const generation = run.workflowExecutionGeneration ?? wakeupRow[0]?.workflowExecutionGeneration ?? null;
  const stepRunId = run.workflowStepRunId;
  const [ownGenerationRows, ownHeartbeatRows, unattributedRows] = await Promise.all([
    stepRunId && generation != null
      ? db
          .select({ id: workflowTransitionEvents.id, createdAt: workflowTransitionEvents.createdAt })
          .from(workflowTransitionEvents)
          .where(
            and(
              eq(workflowTransitionEvents.companyId, companyId),
              eq(workflowTransitionEvents.workflowStepRunId, stepRunId),
              eq(workflowTransitionEvents.eventType, QA_VERDICT_EVENT_TYPE),
              eq(workflowTransitionEvents.verdict, QA_VERDICT_VALUE),
              eq(workflowTransitionEvents.executionGeneration, generation),
            ),
          )
          .orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id))
          .limit(VERDICT_OWN_QUERY_LIMIT)
      : Promise.resolve([] as { id: string; createdAt: Date }[]),
    // Amendment 4: an event without a generation is used only for its own
    // heartbeat run — a second bounded query on the heartbeat_run_event index.
    stepRunId
      ? db
          .select({ id: workflowTransitionEvents.id, createdAt: workflowTransitionEvents.createdAt })
          .from(workflowTransitionEvents)
          .where(
            and(
              eq(workflowTransitionEvents.companyId, companyId),
              eq(workflowTransitionEvents.workflowStepRunId, stepRunId),
              eq(workflowTransitionEvents.eventType, QA_VERDICT_EVENT_TYPE),
              eq(workflowTransitionEvents.verdict, QA_VERDICT_VALUE),
              isNull(workflowTransitionEvents.executionGeneration),
              eq(workflowTransitionEvents.heartbeatRunId, runId),
            ),
          )
          .orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id))
          .limit(VERDICT_HEARTBEAT_QUERY_LIMIT)
      : Promise.resolve([] as { id: string; createdAt: Date }[]),
    // Existence check (rework 1): a request_changes verdict of this step whose
    // attempt cannot be determined and that is not this run's heartbeat event.
    stepRunId
      ? db
          .select({ id: workflowTransitionEvents.id })
          .from(workflowTransitionEvents)
          .where(
            and(
              eq(workflowTransitionEvents.companyId, companyId),
              eq(workflowTransitionEvents.workflowStepRunId, stepRunId),
              eq(workflowTransitionEvents.eventType, QA_VERDICT_EVENT_TYPE),
              eq(workflowTransitionEvents.verdict, QA_VERDICT_VALUE),
              isNull(workflowTransitionEvents.executionGeneration),
              or(
                isNull(workflowTransitionEvents.heartbeatRunId),
                ne(workflowTransitionEvents.heartbeatRunId, runId),
              ),
            ),
          )
          .limit(VERDICT_EXISTENCE_QUERY_LIMIT)
      : Promise.resolve([] as { id: string }[]),
  ]);

  // Newest own-attempt verdict event wins (created_at, then id).
  const ownVerdictCandidates = [ownGenerationRows[0], ownHeartbeatRows[0]].filter(
    (row): row is { id: string; createdAt: Date } => row != null,
  );
  let newestOwnVerdict: { id: string; createdAt: Date } | null = null;
  for (const candidate of ownVerdictCandidates) {
    if (
      newestOwnVerdict === null ||
      candidate.createdAt.getTime() > newestOwnVerdict.createdAt.getTime() ||
      (candidate.createdAt.getTime() === newestOwnVerdict.createdAt.getTime() &&
        candidate.id > newestOwnVerdict.id)
    ) {
      newestOwnVerdict = candidate;
    }
  }
  const ownVerdictEventId = newestOwnVerdict?.id ?? null;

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
    ladderRetries: ladderRows as ParentRefRow[],
    lastHold,
    ownVerdictEventId,
    hasUnattributedVerdict: unattributedRows.length > 0,
    operatorApprovalWait: approvalWait ?? { waiting: false, operatorDecisionIds: [], approvalIds: [] },
  });
}
