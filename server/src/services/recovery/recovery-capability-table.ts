import type { RecoveryExecutor, RecoveryRiskClass } from "@paperclipai/shared/validators/recovery-option";

export const DEFAULT_RECOVERY_CAPABILITY_TTL_MS = 15 * 60 * 1_000;
export const RECOVERY_CAPABILITY_SCOPE = "company+mission+stepRun+action" as const;

export interface RecoveryCapabilityRegistration {
  executor: RecoveryExecutor;
  scope: typeof RECOVERY_CAPABILITY_SCOPE;
  ttlMs: number;
  oneShot: boolean;
  riskClass: RecoveryRiskClass;
}

const registration = (executor: RecoveryExecutor, riskClass: RecoveryRiskClass): RecoveryCapabilityRegistration =>
  Object.freeze({
    executor,
    scope: RECOVERY_CAPABILITY_SCOPE,
    ttlMs: DEFAULT_RECOVERY_CAPABILITY_TTL_MS,
    oneShot: true,
    riskClass,
  });

export const RECOVERY_CAPABILITY_TABLE: Readonly<Record<string, RecoveryCapabilityRegistration>> = Object.freeze({
  retry_source_issue: registration("system", "low"),
  register_artifact_provenance: registration("system", "low"),
  "cms.intent.reapply": registration("system", "low"),
  resume_skipped_dependents: registration("system", "low"),
  adopt_producer_edits: registration("owner", "low"),
  resume_mission: registration("owner", "low"),
  recover_artifact: registration("owner", "low"),
  reassign_owner: registration("owner", "low"),
  "restart-workflow-from-start": registration("system", "high"),
  cancel_mission: registration("system", "high"),
  modify_execution_input: registration("owner", "high"),
  expand_cms_destination: registration("system", "high"),
  access_privileged_resource: registration("operator", "high"),
});

export type RecoveryCapabilityLookup =
  | { status: "registered"; actionType: string; displayable: true; registration: RecoveryCapabilityRegistration }
  | { status: "unregistered"; actionType: string; displayable: false };

export function getRecoveryCapability(actionType: string): RecoveryCapabilityLookup {
  const found = RECOVERY_CAPABILITY_TABLE[actionType];
  if (!found) {
    return { status: "unregistered", actionType, displayable: false };
  }
  return { status: "registered", actionType, displayable: true, registration: found };
}
