import { parseObject } from "../adapters/utils.js";

export const RECOVERY_TURN_WAKE_REASONS = new Set([
  "mission_unblock_action_created",
  "mission_unblock_action_stalled",
  "mission_owner_periodic_review",
  "mission_oversight_failure",
  "mission_oversight_liveness_ghost",
  "mission_owner_decision_dispatch_stalled",
]);

export const RECOVERY_TURN_ISSUE_ORIGINS = new Set([
  "mission_main_executor_unblock",
  "mission_main_executor_oversight",
]);

type RecoveryOverride = { model?: string; provider?: string; thinking?: string };
type OverrideField = keyof RecoveryOverride;
const OVERRIDE_FIELDS: OverrideField[] = ["model", "provider", "thinking"];

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeOverride(raw: unknown): RecoveryOverride {
  const source = parseObject(raw);
  const out: RecoveryOverride = {};
  for (const field of OVERRIDE_FIELDS) {
    const value = readNonEmptyString(source[field]);
    if (value) out[field] = value;
  }
  return out;
}

function nonEmptyPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0;
}

export function isExplicitAdapterPinActive(
  runtimeConfig: Record<string, unknown>,
  context: Record<string, unknown>,
): boolean {
  for (const source of [runtimeConfig, context]) {
    if (
      readNonEmptyString(source.adapterOverride) ||
      source.adapterOverride === true ||
      nonEmptyPlainObject(source.adapterOverride)
    ) {
      return true;
    }
    if (readNonEmptyString(source.forceAdapterType) || source.forceAdapterType === true) return true;
  }
  return false;
}

export function resolveAdapterThinkingKey(adapterType?: string | null): "effort" | "modelReasoningEffort" | "thinking" {
  if (adapterType === "claude_local" || adapterType === "commandcode_local") return "effort";
  if (adapterType === "codex_local") return "modelReasoningEffort";
  return "thinking";
}

export function isRecoveryTurnEligible(input: {
  wakeReason?: string | null;
  issueOriginKind?: string | null;
}): boolean {
  const wakeReason = readNonEmptyString(input.wakeReason);
  const issueOriginKind = readNonEmptyString(input.issueOriginKind);
  return Boolean(
    (wakeReason && RECOVERY_TURN_WAKE_REASONS.has(wakeReason)) ||
      (issueOriginKind && RECOVERY_TURN_ISSUE_ORIGINS.has(issueOriginKind)),
  );
}

/**
 * Reads the per-agent recovery override. Flat keys win field-by-field over
 * recoveryOverride; blank strings are ignored so a blank flat key cannot hide
 * a valid nested value.
 */
export function readAgentRecoveryOverride(config: Record<string, unknown>): RecoveryOverride {
  const nested = parseObject(config.recoveryOverride);
  const out: RecoveryOverride = {};
  const flatModel = readNonEmptyString(config.recoveryModel);
  const flatProvider = readNonEmptyString(config.recoveryProvider);
  const flatThinking = readNonEmptyString(config.recoveryThinking);
  const model = flatModel ?? readNonEmptyString(nested.model);
  const provider = flatProvider ?? readNonEmptyString(nested.provider);
  const thinking = flatThinking ?? readNonEmptyString(nested.thinking);
  if (model) out.model = model;
  if (provider) out.provider = provider;
  if (thinking) out.thinking = thinking;
  return out;
}

function mergeOverrides(instanceOverride: RecoveryOverride, agentOverride: RecoveryOverride): RecoveryOverride {
  const merged: RecoveryOverride = {};
  for (const field of OVERRIDE_FIELDS) {
    const value = agentOverride[field] ?? instanceOverride[field];
    if (value) merged[field] = value;
  }
  return merged;
}

export function applyRecoveryTurnModelOverride(input: {
  wakeReason?: string | null;
  issueOriginKind?: string | null;
  runtimeConfig: Record<string, unknown>;
  instanceOverride?: RecoveryOverride | null;
  adapterRoutingApplied?: boolean;
  adapterFallbackApplied?: boolean;
  pinnedAdapter?: boolean;
  adapterType?: string | null;
}): {
  config: Record<string, unknown>;
  applied: boolean;
  source: "agent" | "instance" | "none";
  appliedFields: string[];
} {
  const unchanged = {
    config: input.runtimeConfig,
    applied: false,
    source: "none" as const,
    appliedFields: [],
  };
  if (
    !isRecoveryTurnEligible(input) ||
    input.adapterRoutingApplied === true ||
    input.adapterFallbackApplied === true ||
    input.pinnedAdapter === true
  ) {
    return unchanged;
  }

  const agentOverride = readAgentRecoveryOverride(input.runtimeConfig);
  const instanceOverride = normalizeOverride(input.instanceOverride ?? {});
  const merged = mergeOverrides(instanceOverride, agentOverride);
  const thinkingKey = resolveAdapterThinkingKey(input.adapterType);
  const appliedFields = OVERRIDE_FIELDS.filter((field) => merged[field] !== undefined).map((field) =>
    field === "thinking" ? thinkingKey : field,
  );
  if (appliedFields.length === 0) return unchanged;

  const config = { ...input.runtimeConfig };
  if (merged.model) config.model = merged.model;
  if (merged.provider) config.provider = merged.provider;
  if (merged.thinking) config[thinkingKey] = merged.thinking;
  if (input.adapterType === "pi_local" && merged.provider) {
    const model = readNonEmptyString(config.model);
    if (model && !model.includes("/")) config.model = `${merged.provider}/${model}`;
  }
  return {
    config,
    applied: true,
    source: Object.keys(agentOverride).length > 0 ? "agent" : "instance",
    appliedFields,
  };
}
