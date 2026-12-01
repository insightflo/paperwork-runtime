import { recoveryOptionSchema } from "@paperclipai/shared/validators/recovery-option";
import type { RecoveryExecutor, RecoveryOption, RecoveryRiskClass } from "@paperclipai/shared/validators/recovery-option";

export type RecoveryApprover = "policy" | "lead" | "operator";

export interface RecoveryRiskEntry {
  riskClass: RecoveryRiskClass;
  executor: RecoveryExecutor;
  approver: RecoveryApprover;
  designAction: string;
}

const entry = (
  riskClass: RecoveryRiskClass,
  executor: RecoveryExecutor,
  approver: RecoveryApprover,
  designAction: string,
): RecoveryRiskEntry => Object.freeze({ riskClass, executor, approver, designAction });

export const RECOVERY_RISK_TABLE: Readonly<Record<string, RecoveryRiskEntry>> = Object.freeze({
  retry_source_issue: entry("low", "system", "policy", "failed step rerun with reproducible identical input"),
  register_artifact_provenance: entry("low", "system", "policy", "artifact registration plus provenance when disk sha256 matches"),
  "cms.intent.reapply": entry("low", "system", "policy", "idempotent reapply of a recorded CMS intent with same commandKey and versionId"),
  resume_skipped_dependents: entry("low", "system", "policy", "automatic resume of skipped downstream steps after upstream completion"),
  adopt_producer_edits: entry("low", "owner", "lead", "adopt producer edits that passed QA"),
  resume_mission: entry("low", "owner", "lead", "resume a paused mission to active"),
  recover_artifact: entry("low", "owner", "lead", "reuse an existing artifact through recover_artifact"),
  reassign_owner: entry("low", "owner", "lead", "reassign owner within the same role"),
  "restart-workflow-from-start": entry("high", "system", "operator", "restart from start for nondeterministic failure"),
  cancel_mission: entry("high", "system", "operator", "cancel mission"),
  modify_execution_input: entry("high", "owner", "operator", "modify producer content or new execution input"),
  expand_cms_destination: entry("high", "system", "operator", "add a CMS destination or expand publication scope"),
  access_privileged_resource: entry("high", "operator", "operator", "permission, deploy, payment, or out-of-mission resource access"),
});

export type RecoveryRiskLookup =
  | ({ status: "registered"; actionType: string; displayable: true } & RecoveryRiskEntry)
  | { status: "unregistered"; actionType: string; riskClass: "high"; displayable: false };

export type RecoveryOptionRiskValidation =
  | { status: "valid"; displayable: true; option: RecoveryOption; risk: RecoveryRiskLookup }
  | {
      status: "invalid";
      displayable: false;
      code: "schema_invalid" | "unregistered_action" | "risk_mismatch";
      expectedRisk?: RecoveryRiskClass;
      actualRisk?: RecoveryRiskClass;
      issues?: string[];
    };

export function lookupRecoveryRisk(actionType: string): RecoveryRiskLookup {
  const found = RECOVERY_RISK_TABLE[actionType];
  if (!found) {
    return { status: "unregistered", actionType, riskClass: "high", displayable: false };
  }
  return { status: "registered", actionType, displayable: true, ...found };
}

export function revalidateRecoveryOptionRisk(input: unknown): RecoveryOptionRiskValidation {
  const parsed = recoveryOptionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      status: "invalid",
      displayable: false,
      code: "schema_invalid",
      issues: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    };
  }
  const lookup = lookupRecoveryRisk(parsed.data.action.type);
  if (lookup.status === "unregistered") {
    return { status: "invalid", displayable: false, code: "unregistered_action" };
  }
  if (parsed.data.risk !== lookup.riskClass) {
    return {
      status: "invalid",
      displayable: false,
      code: "risk_mismatch",
      expectedRisk: lookup.riskClass,
      actualRisk: parsed.data.risk,
    };
  }
  return { status: "valid", displayable: true, option: parsed.data, risk: lookup };
}
