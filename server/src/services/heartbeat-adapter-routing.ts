import { ensureCommandResolvable, ensurePathInEnv, parseObject } from "../adapters/utils.js";

export const HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE = "devin_local";
export const HEARTBEAT_DEVIN_LOCAL_DEFAULT_MODEL = "swe-2-flash-medium";

const ELIGIBLE_WAKE_REASONS = new Set([
  "mission_owner_periodic_review", "mission_oversight_failure", "mission_oversight_liveness_ghost",
  "mission_unblock_action_created", "mission_unblock_action_stalled", "mission_terminal_run_closeout",
]);

const LIGHTWEIGHT_VALUES = new Set(["review", "triage", "oversight", "verify", "lightweight"]);
const TRUTHY_CONTROL_VALUES = new Set(["1", "true", "yes", "on"]);

type EnvMap = Record<string, string | undefined>;

export type HeartbeatAdapterRoutingInput = {
  configuredAdapterType: string;
  adapterConfig?: unknown;
  context?: unknown;
  env?: EnvMap;
  devinLocalRegistered?: boolean;
  devinLocalAvailable?: boolean;
};
export type HeartbeatAdapterRoutingMetadata = {
  targetAdapterType: typeof HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE;
  routedFromAdapterType: string;
  routingReason: string;
  fallbackAdapterType: string;
  model: string;
};
export type HeartbeatAdapterRoutingDecision = {
  adapterType: string;
  routed: boolean;
  targetModel: string | null;
  routingReason: string | null;
  contextMetadata: Record<string, unknown>;
  notRoutedReason: string | null;
};

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizedExact(value: unknown): string | null {
  const text = readNonEmptyString(value);
  return text ? text.toLowerCase() : null;
}

function truthyControl(value: unknown): boolean {
  if (value === true || value === 1) return true;
  const text = normalizedExact(value);
  return text !== null && TRUTHY_CONTROL_VALUES.has(text);
}

function objectPin(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0;
}

function explicitPinningReason(config: Record<string, unknown>, context: Record<string, unknown>): string | null {
  for (const [source, label] of [[config, "config"], [context, "context"]] as const) {
    if (readNonEmptyString(source.adapterOverride) || source.adapterOverride === true || objectPin(source.adapterOverride)) {
      return `${label}.adapterOverride`;
    }
    if (readNonEmptyString(source.forceAdapterType) || source.forceAdapterType === true) {
      return `${label}.forceAdapterType`;
    }
    if (truthyControl(source.disableAutoRouting)) {
      return `${label}.disableAutoRouting`;
    }
  }
  return null;
}

function pushStructuredValues(values: unknown[], value: unknown) {
  if (Array.isArray(value)) {
    values.push(...value);
  } else {
    values.push(value);
  }
}

function lightweightEvidence(context: Record<string, unknown>): string | null {
  const containers = [
    context,
    parseObject(context.run),
    parseObject(context.step),
    parseObject(context.workflowStep),
    parseObject(context.execution),
  ];
  for (const container of containers) {
    for (const key of ["tier", "executionTier", "workTier"]) {
      if (normalizedExact(container[key]) === "lightweight") return `tier:lightweight`;
    }
  }

  for (const container of containers) {
    const values: unknown[] = [];
    for (const key of ["tags", "runTags", "stepTags", "routingTags"]) {
      pushStructuredValues(values, container[key]);
    }
    for (const key of ["stepType", "stepKind", "runKind", "taskKind", "workKind", "workflowStepType", "workflowStepKind"]) {
      pushStructuredValues(values, container[key]);
    }
    for (const value of values) {
      const exact = normalizedExact(value);
      if (exact && LIGHTWEIGHT_VALUES.has(exact)) return `tag:${exact}`;
    }
  }
  return null;
}

function routingEligibility(context: Record<string, unknown>): { routingReason: string } | null {
  const wakeReason = readNonEmptyString(context.wakeReason);
  if (wakeReason && ELIGIBLE_WAKE_REASONS.has(wakeReason)) {
    return { routingReason: `wake_reason:${wakeReason}` };
  }
  const evidence = lightweightEvidence(context);
  return evidence ? { routingReason: `lightweight_${evidence}` } : null;
}

function staticNotRoutedReason(input: HeartbeatAdapterRoutingInput): string | null {
  const configuredAdapterType = readNonEmptyString(input.configuredAdapterType) ?? "";
  const context = parseObject(input.context);
  const config = parseObject(input.adapterConfig);
  if (!configuredAdapterType) return "missing_configured_adapter";
  if (configuredAdapterType === HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE) return "already_devin_local";
  const routingEnv = input.env ?? process.env;
  const disabled = normalizedExact(routingEnv.PAPERWORK_DEVIN_LOCAL_ROUTING);
  if (disabled === "0" || disabled === "false") return "env_disabled";
  if (readNonEmptyString(context.wakeReason) === "adapter_fallback") return "adapter_fallback_loop_prevention";
  const pinning = explicitPinningReason(config, context);
  if (pinning) return `explicit_pinning:${pinning}`;
  if (input.devinLocalRegistered !== true) return "devin_local_not_registered";
  if (!routingEligibility(context)) return "not_eligible";
  return null;
}

export function shouldProbeDevinLocalAvailability(input: HeartbeatAdapterRoutingInput): boolean {
  return staticNotRoutedReason(input) === null;
}

export function resolveDevinLocalRoutingModel(adapterConfigRaw: unknown, env: EnvMap = process.env): string {
  const config = parseObject(adapterConfigRaw);
  const nested = parseObject(config.devinLocal);
  return (
    readNonEmptyString(config.devinLocalModel) ??
    readNonEmptyString(nested.model) ??
    readNonEmptyString(env.PAPERWORK_DEVIN_LOCAL_ROUTING_MODEL) ??
    HEARTBEAT_DEVIN_LOCAL_DEFAULT_MODEL
  );
}

export function resolveDevinLocalRoutingCommand(adapterConfigRaw: unknown): string {
  const config = parseObject(adapterConfigRaw);
  const nested = parseObject(config.devinLocal);
  return readNonEmptyString(nested.command) ?? readNonEmptyString(config.devinLocalCommand) ?? "devin";
}

export function resolveHeartbeatAdapterRouting(input: HeartbeatAdapterRoutingInput): HeartbeatAdapterRoutingDecision {
  const configuredAdapterType = readNonEmptyString(input.configuredAdapterType) ?? "";
  const staticReason = staticNotRoutedReason(input);
  if (staticReason) {
    return {
      adapterType: configuredAdapterType,
      routed: false,
      targetModel: null,
      routingReason: null,
      contextMetadata: {},
      notRoutedReason: staticReason,
    };
  }
  if (input.devinLocalAvailable !== true) {
    return {
      adapterType: configuredAdapterType,
      routed: false,
      targetModel: null,
      routingReason: null,
      contextMetadata: {},
      notRoutedReason: "devin_local_unavailable",
    };
  }

  const context = parseObject(input.context);
  const eligibility = routingEligibility(context);
  const model = resolveDevinLocalRoutingModel(input.adapterConfig, input.env ?? process.env);
  const routingReason = eligibility?.routingReason ?? "not_eligible";
  const metadata: HeartbeatAdapterRoutingMetadata = {
    targetAdapterType: HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE,
    routedFromAdapterType: configuredAdapterType,
    routingReason,
    fallbackAdapterType: configuredAdapterType,
    model,
  };
  return {
    adapterType: HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE,
    routed: true,
    targetModel: model,
    routingReason,
    contextMetadata: { paperclipAdapterRouting: metadata },
    notRoutedReason: null,
  };
}

function stringEnv(raw: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(parseObject(raw)).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

export function applyHeartbeatAdapterRoutingToConfig(input: {
  config: unknown;
  decision: HeartbeatAdapterRoutingDecision;
}): Record<string, unknown> {
  const source = parseObject(input.config);
  if (!input.decision.routed) return source;
  const nested = parseObject(source.devinLocal);
  const routed = { ...source, ...nested };
  delete routed.devinLocal;
  delete routed.devinLocalModel;
  delete routed.devinLocalCommand;
  delete routed.devinLocalExtraArgs;
  delete routed.args;
  delete routed.extraArgs;
  const devinPermissionMode = readNonEmptyString(nested.permissionMode) ?? readNonEmptyString(source.devinLocalPermissionMode);
  delete routed.devinLocalPermissionMode;
  if (devinPermissionMode) routed.permissionMode = devinPermissionMode;
  else delete routed.permissionMode;
  routed.command = resolveDevinLocalRoutingCommand(source);
  routed.model = input.decision.targetModel ?? HEARTBEAT_DEVIN_LOCAL_DEFAULT_MODEL;
  const devinExtraArgs = nested.extraArgs ?? nested.args ?? source.devinLocalExtraArgs;
  if (Array.isArray(devinExtraArgs) && devinExtraArgs.length > 0) routed.extraArgs = devinExtraArgs;
  return routed;
}

let availabilityCache: { key: string; promise: Promise<boolean> } | null = null;

export function resetDevinLocalAvailabilityCacheForTests() {
  availabilityCache = null;
}

export async function probeDevinLocalBinaryAvailability(
  input: { adapterConfig?: unknown; env?: EnvMap; cwd?: string },
): Promise<boolean> {
  const config = parseObject(input.adapterConfig);
  const command = resolveDevinLocalRoutingCommand(config);
  const cwd = input.cwd ?? readNonEmptyString(config.cwd) ?? process.cwd();
  const env = ensurePathInEnv({
    ...(input.env ?? process.env),
    ...stringEnv(config.env),
  });
  const pathValue = env.PATH ?? env.Path ?? "";
  const key = JSON.stringify([command, cwd, pathValue]);
  if (availabilityCache?.key === key) return availabilityCache.promise;
  const promise = ensureCommandResolvable(command, cwd, env).then(() => true, () => false);
  availabilityCache = { key, promise };
  return promise;
}

export function readHeartbeatAdapterRoutingMetadata(contextRaw: unknown): HeartbeatAdapterRoutingMetadata | null {
  const context = parseObject(contextRaw);
  const routing = parseObject(context.paperclipAdapterRouting);
  const targetAdapterType = readNonEmptyString(routing.targetAdapterType);
  const routedFromAdapterType = readNonEmptyString(routing.routedFromAdapterType);
  const routingReason = readNonEmptyString(routing.routingReason);
  const fallbackAdapterType = readNonEmptyString(routing.fallbackAdapterType);
  const model = readNonEmptyString(routing.model);
  if (
    targetAdapterType !== HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE ||
    !routedFromAdapterType ||
    !routingReason ||
    !fallbackAdapterType ||
    !model
  ) {
    return null;
  }
  return {
    targetAdapterType: HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE,
    routedFromAdapterType,
    routingReason,
    fallbackAdapterType,
    model,
  };
}

export function resolveDevinLocalRoutingRecovery(
  input: { context: unknown; retryOfRunId?: string | null },
): { routedFromAdapterType: string; fallbackAdapterType: string; routingReason: string } | null {
  const metadata = readHeartbeatAdapterRoutingMetadata(input.context);
  if (!metadata || input.retryOfRunId || metadata.fallbackAdapterType === HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE || metadata.routedFromAdapterType !== metadata.fallbackAdapterType) return null;
  if (readNonEmptyString(parseObject(input.context).wakeReason) === "adapter_fallback") return null;
  return {
    routedFromAdapterType: metadata.routedFromAdapterType,
    fallbackAdapterType: metadata.fallbackAdapterType,
    routingReason: metadata.routingReason,
  };
}

export function shouldBlockDevinLocalFallbackCandidate(contextRaw: unknown): boolean {
  return readHeartbeatAdapterRoutingMetadata(contextRaw) !== null;
}
