// Stage 26 Wave 3c: explicit human_wait DAG node executor.
// Runs inside the workflow launch loop's synchronous branch family (control nodes, child
// steps, issue-less tools): a human_wait node never creates an issue, wakes an agent, or
// dispatches tools. Each evaluation goes through the Wave 3b structured gate
// (evaluateHumanWaitGate) and the directive mapper (buildHumanWaitStepDirective), which
// read ONLY the structured operator_decisions row — no natural-language parsing anywhere
// (rule 8). A pending decision leaves the step untouched (paused, still pending); an
// approved decision completes the step so the same sync continues downstream; a
// rejected/expired decision fails the step through the existing step-failure contract.
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { workflowStepRuns } from "@paperwork/db";
import { workflowHumanWaitDecisionTemplateSchema } from "@paperwork/shared/validators/workflow";
import type { WorkflowExecutionContext, WorkflowStep } from "../dag-engine.js";
import { evaluateHumanWaitGate } from "./human-wait-gate.js";
import {
  buildHumanWaitStepDirective,
  type HumanWaitStepAction,
  type HumanWaitStepReasonCode,
} from "./human-wait-resume.js";
import {
  HUMAN_WAIT_REQUEST_CHANGES_REFUSAL_TEXT,
  resolveHumanWaitRequestChangesRounds,
  type HumanWaitRoundsState,
} from "./human-wait-rework.js";

type WorkflowStepRunRow = typeof workflowStepRuns.$inferSelect;

/** Persisted step-run metadata key holding the structured human-wait decision outcome. */
export const HUMAN_WAIT_DECISION_METADATA_KEY = "humanWaitDecision";

/**
 * Explicit Two-Graph node type check — `type === "human_wait"` ONLY. The legacy
 * graphApprovalRequired promotion (isHumanWaitStepDefinition) is intentionally NOT used
 * here so every pre-existing step shape keeps its exact current dispatch behavior.
 */
export function isExplicitHumanWaitNode(step: WorkflowStep): boolean {
  return step.type === "human_wait";
}

/** Template jsonb rides the normalize spread; the engine interface doesn't declare it, so
 *  read it through the same raw-field extension pattern as PersistedWorkflowStep. */
type HumanWaitTemplateCarrier = WorkflowStep & { decisionTemplate?: unknown };

/** Template jsonb is preset metadata (rule 8): a malformed value falls back to the default card. */
function readDecisionTemplate(step: WorkflowStep) {
  const parsed = workflowHumanWaitDecisionTemplateSchema.safeParse((step as HumanWaitTemplateCarrier).decisionTemplate);
  return parsed.success ? parsed.data : null;
}

function normalizeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

/** Display-only failure summary; authority stays in the structured metadata record. */
function failedDispatchSummary(reasonCode: string): string {
  return reasonCode === "human_decision_expired"
    ? "Workflow human wait expired without approval"
    : "Workflow human wait was not approved";
}

/**
 * [S3-5] request_changes 한도/거부 실패 요약(표시 전용). 결정 7 — 사유는 한도를 명명하고,
 *   결정 8 — 거부는 거부 코드를 명명한다. rounds == null(옵트인 없음)에도 같은 한도 문구로
 *   fail-closed 한다(엔진 카드는 옵트인 없이는 request_changes 선택지를 만들지 않는다).
 */
function requestChangesFailureSummary(rounds: HumanWaitRoundsState | null): string {
  if (rounds?.refusedCode) {
    const refusalText = HUMAN_WAIT_REQUEST_CHANGES_REFUSAL_TEXT[
      rounds.refusedCode as keyof typeof HUMAN_WAIT_REQUEST_CHANGES_REFUSAL_TEXT
    ] ?? `refused: ${rounds.refusedCode}`;
    return `Workflow human wait request changes refused: ${refusalText}`;
  }
  const maxRounds = rounds?.maxRounds ?? 0;
  return `Workflow human wait request changes limit reached (max rounds ${maxRounds})`;
}

/**
 * One human_wait node evaluation on the launch loop. The structured gate verdict governs
 * the transition: pause → no step-run write at all (the card was already ensured
 * idempotently by the gate), otherwise claim the pending step with a run-scoped CAS and
 * write the terminal state exactly like control nodes do. A lost claim race returns
 * hold_waiting_approval so the owning pass keeps the transition.
 */
export async function executeHumanWaitNode(input: {
  db: Db;
  context: WorkflowExecutionContext;
  step: WorkflowStep;
  stepRun: WorkflowStepRunRow;
}): Promise<HumanWaitStepAction> {
  if (!isExplicitHumanWaitNode(input.step)) return "hold_waiting_approval";
  const { db, context, step, stepRun } = input;
  const generation = stepRun.executionGeneration;
  const gate = await evaluateHumanWaitGate(db, {
    companyId: context.run.companyId,
    workflowRunId: context.run.id,
    stepKey: step.id,
    generation,
    missionId: context.run.missionId,
    issueId: null,
    stepName: step.name,
    decisionTemplate: readDecisionTemplate(step),
  });
  const directive = buildHumanWaitStepDirective(gate, {
    workflowRunId: context.run.id,
    stepKey: step.id,
    generation,
  });
  if (directive.stepAction === "hold_waiting_approval") return directive.stepAction;

  // [S3-5 request changes] 사람이 수정을 요청했다 — 결정 3: 라운드가 남는 동안 실행자는
  //   아무 것도 쓰지 않고 대기한다(스텝 pending 유지, failed 아님). 지역 리셋·세대 진행·라운드
  //   카운터는 sync 의 전용 pass(human-wait-rework.applyHumanWaitRequestChanges)가 소유한다.
  //   남은 라운드가 없거나(한도 소진) 거부 기록이 있으면 결정 7/8대로 반려와 동일하게 실패 —
  //   사유는 한도 또는 거부 코드를 이름없이 지정하지 않고 정확히 명명한다.
  let terminalReasonCode: HumanWaitStepReasonCode = directive.reasonCode;
  let failureSummary = failedDispatchSummary(directive.reasonCode);
  if (directive.stepAction === "request_changes_rework") {
    const rounds = resolveHumanWaitRequestChangesRounds({
      template: readDecisionTemplate(step),
      stepRunMetadata: stepRun.metadata,
    });
    if (rounds !== null && rounds.roundsLeft > 0) {
      return "hold_waiting_approval";
    }
    terminalReasonCode = rounds !== null && rounds.refusedCode !== null
      ? "human_decision_request_changes_refused"
      : "human_decision_request_changes_limit";
    failureSummary = requestChangesFailureSummary(rounds);
  }

  const claimed = await db
    .update(workflowStepRuns)
    .set({ status: "running", startedAt: stepRun.startedAt ?? new Date(), completedAt: null })
    .where(and(
      eq(workflowStepRuns.id, stepRun.id),
      eq(workflowStepRuns.workflowRunId, context.run.id),
      eq(workflowStepRuns.status, "pending"),
    ))
    .returning({ id: workflowStepRuns.id });
  if (claimed.length === 0) return "hold_waiting_approval";

  const now = new Date();
  const metadata = normalizeRecord(stepRun.metadata);
  metadata[HUMAN_WAIT_DECISION_METADATA_KEY] = {
    schemaVersion: 1,
    decisionId: directive.decisionId,
    requestKey: directive.requestKey,
    reasonCode: terminalReasonCode,
    resolvedAt: now.toISOString(),
  };

  if (directive.stepAction === "complete_and_continue") {
    await db
      .update(workflowStepRuns)
      .set({
        status: "completed",
        completedAt: now,
        dispatchReadyAt: now,
        lastDispatchErrorAt: null,
        lastDispatchErrorSummary: null,
        metadata,
      })
      .where(and(
        eq(workflowStepRuns.id, stepRun.id),
        eq(workflowStepRuns.workflowRunId, context.run.id),
        eq(workflowStepRuns.status, "running"),
      ));
    return directive.stepAction;
  }

  await db
    .update(workflowStepRuns)
    .set({
      status: "failed",
      completedAt: now,
      lastDispatchErrorAt: now,
      lastDispatchErrorSummary: failureSummary,
      metadata,
    })
    .where(and(
      eq(workflowStepRuns.id, stepRun.id),
      eq(workflowStepRuns.workflowRunId, context.run.id),
      eq(workflowStepRuns.status, "running"),
    ));
  // [S3-5] 실패 경로의 반환은 fail_step 로 고정 — request_changes_rework 지시문도 종결
  //   전환을 일으켰으므로 launch 루프의 continuedAfterHumanWaitNode 판정에 반영되어야 한다.
  return "fail_step";
}
