import { and, eq } from "drizzle-orm";
import { workflowTransitionEvents, type Db } from "@paperclipai/db";
import { z } from "zod";
import { APPLIED_EVENT } from "./mission-owner-execution-state.js";
import { conflict } from "../../errors.js";

export const MAX_TOOL_RECOVERY_ANCHORS_PER_STEP_RUN = 3;
export const OWNER_ACTION_CLASS_EVENT_TYPE = "owner_recovery_action_class_v1";
const ownerRecoveryActionClasses = ["retry_step", "adopt_producer_edits"] as const;
export type OwnerRecoveryActionClass = typeof ownerRecoveryActionClasses[number];
export const OWNER_ACTION_CLASS_CAP: Record<OwnerRecoveryActionClass, number> = {
  retry_step: MAX_TOOL_RECOVERY_ANCHORS_PER_STEP_RUN,
  adopt_producer_edits: 1,
};

const actionClassPayloadSchema = z.object({
  schemaVersion: z.literal(1), kind: z.literal("owner_recovery_action_class"),
  actionClass: z.enum(ownerRecoveryActionClasses), workflowRunId: z.string().uuid(),
  stepRunId: z.string().uuid(), anchorIssueId: z.string().uuid(),
  expectedAuthorityVersion: z.number().int().nonnegative(),
  expectedExecutionGeneration: z.number().int().nonnegative(),
  failedDispatchRequestId: z.string().min(1).nullable(),
}).strict();
export type OwnerRecoveryActionClassPayload = z.infer<typeof actionClassPayloadSchema>;

type AdoptProducerEditsInvocation = {
  dispatchError?: unknown;
  producerRebindDiagnostic?: { conflictReason?: unknown } | undefined;
};
export function isAdoptProducerEditsEligible(invocation: AdoptProducerEditsInvocation | null | undefined): boolean {
  const conflictReason = invocation?.producerRebindDiagnostic?.conflictReason;
  return invocation?.dispatchError === "workproduct_selector_rebind_bytes_mismatch"
    || invocation?.dispatchError === "workproduct_selector_checkpoint_adoption_bytes_mismatch"
    || (invocation?.dispatchError === "workproduct_selector_stale_producer"
      && (conflictReason === "producer_rebind_bytes_changed" || conflictReason === "producer_rebind_iteration_mismatch"));
}
const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
export function ownerRecoveryActionClassForStepRun(stepRun: { metadata?: unknown }): OwnerRecoveryActionClass {
  return isAdoptProducerEditsEligible(asRecord(asRecord(stepRun.metadata).toolInvocation))
    ? "adopt_producer_edits" : "retry_step";
}
export async function countAppliedOwnerActionClass(db: Db, companyId: string, stepRunId: string,
  actionClass: OwnerRecoveryActionClass): Promise<number> {
  const rows = await db.select({ payload: workflowTransitionEvents.payload }).from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.eventType, APPLIED_EVENT),
      eq(workflowTransitionEvents.workflowStepRunId, stepRunId)));
  return rows.filter((row) => row.payload.operation === actionClass && row.payload.stepRunId === stepRunId).length;
}
export async function loadOwnerRecoveryActionClasses(db: Db, companyId: string, stepRunId: string) {
  const rows = await db.select({ payload: workflowTransitionEvents.payload }).from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.eventType, OWNER_ACTION_CLASS_EVENT_TYPE),
      eq(workflowTransitionEvents.workflowStepRunId, stepRunId)));
  const byAnchor = new Map<string, OwnerRecoveryActionClassPayload>();
  for (const row of rows) {
    const parsed = actionClassPayloadSchema.safeParse(row.payload);
    if (!parsed.success || parsed.data.stepRunId !== stepRunId || byAnchor.has(parsed.data.anchorIssueId)) {
      throw conflict("owner_recovery_action_class_mismatch");
    }
    byAnchor.set(parsed.data.anchorIssueId, parsed.data);
  }
  return byAnchor;
}
