import { capabilityEvents, type Db } from "@paperclipai/db";
import type { RecoveryRiskClass } from "@paperclipai/shared/validators/recovery-option";

export interface RecoveryCapabilityActor {
  type: "policy" | "lead" | "operator" | "system" | "owner";
  id: string;
}

export type RecoveryCapabilityAuditOutcome = "issued" | "consumed" | "denied" | "expired";

export interface RecoveryCapabilityAuditEvent {
  eventType: "issue" | "consume" | "reject";
  result: RecoveryCapabilityAuditOutcome;
  capabilityId: string | null;
  companyId: string;
  missionId: string;
  stepRunId: string | null;
  actionType: string;
  riskClass: RecoveryRiskClass;
  optionId: string | null;
  approvedBy: RecoveryCapabilityActor | null;
  actor: RecoveryCapabilityActor;
  reason: string;
  requestKey: string;
  createdAt: string;
  code?: string;
}

export type RecoveryCapabilityAuditSink = (event: RecoveryCapabilityAuditEvent) => void | Promise<void>;

export function createDurableCapabilityAuditSink(db: Db): RecoveryCapabilityAuditSink {
  return async (event) => {
    await db.insert(capabilityEvents).values({
      companyId: event.companyId,
      missionId: event.missionId,
      stepRunId: event.stepRunId,
      action: event.actionType,
      actor: event.actor,
      riskClass: event.riskClass,
      outcome: event.result,
      reason: event.reason,
      requestKey: event.requestKey,
      createdAt: new Date(event.createdAt),
    }).onConflictDoNothing({
      target: [capabilityEvents.requestKey, capabilityEvents.outcome],
    });
  };
}
