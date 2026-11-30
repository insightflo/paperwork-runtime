import { and, eq, gte, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { unprocessable } from "../../errors.js";

type SelectDb = Pick<Db, "select">;

const MIN_HUMAN_CARD_TEXT_LENGTH = 1;

const resolutionAttemptSchema = z.object({
  action: z.enum(["retry", "rework", "replan", "auto_recovery", "tool_remediation", "huddle", "diagnosis", "other"]),
  outcome: z.enum(["failed", "exhausted", "unavailable"]),
  cause: z.string().trim().min(1).max(300),
}).strict();

const humanRequiredCauseSchema = z.object({
  kind: z.enum(["missing_tool_grant", "missing_external_input"]),
  toolName: z.string().trim().min(1).max(200).optional(),
  agentName: z.string().trim().min(1).max(200).optional(),
  inputName: z.string().trim().min(1).max(200).optional(),
  details: z.string().trim().min(1).max(300).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.kind === "missing_tool_grant" && (!value.toolName || !value.agentName)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["toolName"], message: "missing_tool_grant requires toolName and agentName" });
  }
  if (value.kind === "missing_external_input" && !value.inputName) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["inputName"], message: "missing_external_input requires inputName" });
  }
});

/** Versioned machine-checkable evidence carried in the existing structured submission's
 * evidence field as JSON. Plain prose is display text, not proof of exhausted recovery. */
export const ownerHumanResolutionEvidenceSchema = z.object({
  schemaVersion: z.literal(1),
  exhausted: z.literal(true),
  attemptCount: z.number().int().min(0).max(20),
  lastFailureCause: z.string().trim().min(1).max(500),
  attempts: z.array(resolutionAttemptSchema).min(1).max(5).optional(),
  humanRequiredCause: humanRequiredCauseSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const humanOnly = value.humanRequiredCause !== undefined;
  if (value.attemptCount < 1 && !humanOnly) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["attemptCount"],
      message: "attemptCount must be at least 1 unless a diagnosed human-only cause is supplied" });
  }
  if (value.attempts && value.attemptCount !== value.attempts.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["attemptCount"],
      message: "attemptCount must equal the number of structured attempts" });
  }
});
export type OwnerHumanResolutionEvidence = z.infer<typeof ownerHumanResolutionEvidenceSchema>;

export type OwnerHumanResolutionEvidenceCheck =
  | { ok: true; evidence: OwnerHumanResolutionEvidence }
  | { ok: false; reason: "missing" | "invalid_json" | "invalid_shape"; detail?: string };

export function evaluateOwnerHumanResolutionEvidence(value: unknown): OwnerHumanResolutionEvidenceCheck {
  if (value == null || (typeof value === "string" && value.trim().length === 0)) return { ok: false, reason: "missing" };
  let candidate = value;
  if (typeof value === "string") {
    try { candidate = JSON.parse(value); }
    catch { return { ok: false, reason: "invalid_json" }; }
  }
  const parsed = ownerHumanResolutionEvidenceSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, reason: "invalid_shape", detail: issue ? `${issue.path.join(".") || "evidence"}: ${issue.message}` : "schema mismatch" };
  }
  return { ok: true, evidence: parsed.data };
}


export async function assertOwnerHumanSubmissionAdmission(
  db: SelectDb,
  input: {
    companyId: string;
    missionId: string;
    decision: string;
    evidence?: string | null;
    oversight: boolean;
    /** Verified tool recovery authority is itself durable exhaustion/human-cause evidence. */
    systemEvidenceSatisfied?: boolean;
  },
): Promise<void> {
  const activeStep = input.oversight
    ? await findActiveMissionReworkStep(db, input.companyId, input.missionId)
    : null;
  const evidenceRequired = activeStep !== null && !input.systemEvidenceSatisfied;
  const resolutionEvidence = evidenceRequired
    ? evaluateOwnerHumanResolutionEvidence(input.evidence)
    : { ok: true as const };
  if (!resolutionEvidence.ok) {
    throw unprocessable(
      "사람 결정 카드(request_input/escalate)는 재시도·재작업·자동복구 시도가 소진됐다는 구조화 근거 없이는 접수되지 않습니다. 먼저 사용 가능한 재시도/재작업을 수행하고, 그래도 사람 권한·입력이 필요하면 schemaVersion 1 evidence(attemptCount, lastFailureCause, attempts 또는 humanRequiredCause)를 제출하세요.",
      {
        code: "owner_human_resolution_evidence_required",
        missionId: input.missionId,
        decision: input.decision,
        evidenceFailure: resolutionEvidence,
        activeStep,
        requiredEvidenceShape: {
          schemaVersion: 1,
          exhausted: true,
          attemptCount: 1,
          lastFailureCause: "<last deterministic failure cause>",
          attempts: [{ action: "retry", outcome: "failed", cause: "<why the attempt failed>" }],
          humanRequiredCause: "optional; missing_tool_grant requires toolName+agentName, missing_external_input requires inputName",
        },
      },
    );
  }
  if (activeStep && activeStep.reworkState !== "failed_rework_capable") {
    throw unprocessable(
      "미션의 재작업/실행 스텝이 현재 진행 중입니다 — 진행 중인 재작업 완료 또는 Exception Huddle 처리 후에도 해결되지 않으면 사람 카드를 요청하세요.",
      { code: "mission_rework_in_progress", missionId: input.missionId, activeStep, decision: input.decision },
    );
  }
}

export function hasConcreteHumanCardContent(input: {
  reason?: string | null;
  nextAction?: string | null;
}): boolean {
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  const nextAction = typeof input.nextAction === "string" ? input.nextAction.trim() : "";
  return reason.length >= MIN_HUMAN_CARD_TEXT_LENGTH || nextAction.length >= MIN_HUMAN_CARD_TEXT_LENGTH;
}

export async function findActiveMissionReworkStep(
  db: SelectDb,
  companyId: string,
  missionId: string,
): Promise<{ workflowRunId: string; stepRunId: string; stepId: string; reworkState?: "failed_rework_capable" } | null> {
  const baseSelect = () => db
    .select({
      workflowRunId: workflowStepRuns.workflowRunId,
      stepRunId: workflowStepRuns.id,
      stepId: workflowStepRuns.stepId,
    })
    .from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id));
  const rows = await baseSelect().where(
    and(
      eq(workflowRuns.companyId, companyId),
      eq(workflowRuns.missionId, missionId),
      inArray(workflowRuns.status, ["running", "queued"]),
      eq(workflowStepRuns.status, "running"),
    ),
  ).limit(1);
  if (rows[0]) return rows[0];
  const failedRows = await baseSelect().where(
    and(
      eq(workflowRuns.companyId, companyId),
      eq(workflowRuns.missionId, missionId),
      eq(workflowRuns.status, "failed"),
      eq(workflowStepRuns.status, "failed"),
    ),
  ).limit(1);
  const failed = failedRows[0];
  return failed ? { ...failed, reworkState: "failed_rework_capable" as const } : null;
}

export async function findNewerActiveWorkflowRun(
  db: SelectDb,
  companyId: string,
  missionId: string,
  workflowRunId: string,
): Promise<{ newerWorkflowRunId: string; status: string } | null> {
  const targetRows = await db
    .select({
      id: workflowRuns.id,
      createdAt: workflowRuns.createdAt,
    })
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.id, workflowRunId),
        eq(workflowRuns.companyId, companyId),
        eq(workflowRuns.missionId, missionId),
      ),
    )
    .limit(1);
  const target = targetRows[0];
  if (!target) return null;

  const newerRows = await db
    .select({
      id: workflowRuns.id,
      status: workflowRuns.status,
    })
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.companyId, companyId),
        eq(workflowRuns.missionId, missionId),
        ne(workflowRuns.id, workflowRunId),
        inArray(workflowRuns.status, ["running", "queued"]),
        gte(workflowRuns.createdAt, target.createdAt),
      ),
    )
    .limit(1);
  const newer = newerRows[0];
  if (!newer) return null;
  return { newerWorkflowRunId: newer.id, status: newer.status };
}
