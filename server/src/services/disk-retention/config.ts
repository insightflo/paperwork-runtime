import type { Db } from "@paperclipai/db";
import { resolvePaperworkEnvKey } from "@paperclipai/shared/env-compat";
import type {
  DiskRetentionValueSource,
  EffectiveDiskRetentionPolicy,
  InstanceDiskRetentionSettings,
  ResolvedRetentionField,
} from "@paperclipai/shared/types/disk-retention";
import {
  DISK_PRESSURE_BOUNDS,
  DISK_QUARANTINE_BOUNDS,
  DISK_RETENTION_BOUNDS,
  DISK_RETENTION_DEFAULTS,
  validateDiskPressureThresholdOrder,
} from "@paperclipai/shared/validators/disk-retention";
import { logger } from "../../middleware/logger.js";
import { instanceSettingsService } from "../instance-settings.js";

const TRUTHY_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSY_VALUES = new Set(["0", "false", "no", "off", "disabled"]);
const ZERO_POLICY_STRINGS = new Set(["0", "off", "false", "disabled"]);

const ALL_NUMERIC_BOUNDS = {
  ...DISK_RETENTION_BOUNDS,
  ...DISK_PRESSURE_BOUNDS,
  ...DISK_QUARANTINE_BOUNDS,
} as const;

type NumericPolicyKey = keyof typeof ALL_NUMERIC_BOUNDS;

function parseBooleanEnvValue(
  paperworkKey: string,
  legacyKey: string,
  env: NodeJS.ProcessEnv,
): { envKey: string | null; envValue: boolean | null; source: DiskRetentionValueSource | null } {
  const resolved = resolvePaperworkEnvKey(paperworkKey, legacyKey, env);
  if (resolved.value === undefined) {
    return { envKey: null, envValue: null, source: null };
  }
  const normalized = resolved.value.trim().toLowerCase();
  if (TRUTHY_VALUES.has(normalized)) {
    return {
      envKey: resolved.key,
      envValue: true,
      source: resolved.usedLegacy ? "env_paperclip" : "env_paperwork",
    };
  }
  if (FALSY_VALUES.has(normalized)) {
    return {
      envKey: resolved.key,
      envValue: false,
      source: resolved.usedLegacy ? "env_paperclip" : "env_paperwork",
    };
  }
  logger.warn({ envKey: resolved.key }, "Invalid boolean disk retention env var; falling back to default");
  return { envKey: null, envValue: null, source: null };
}

function parseIntEnvValue(
  paperworkKey: string,
  legacyKey: string,
  bounds: { min: number; max: number },
  env: NodeJS.ProcessEnv,
): { envKey: string | null; envValue: number | null; source: DiskRetentionValueSource | null } {
  const resolved = resolvePaperworkEnvKey(paperworkKey, legacyKey, env);
  if (resolved.value === undefined) {
    return { envKey: null, envValue: null, source: null };
  }
  const trimmed = resolved.value.trim();
  const lowered = trimmed.toLowerCase();
  const source: DiskRetentionValueSource = resolved.usedLegacy ? "env_paperclip" : "env_paperwork";
  if (bounds.min === 0 && ZERO_POLICY_STRINGS.has(lowered)) {
    return { envKey: resolved.key, envValue: 0, source };
  }
  if (!/^\d+$/.test(trimmed)) {
    logger.warn({ envKey: resolved.key }, "Invalid integer disk retention env var; falling back to default");
    return { envKey: null, envValue: null, source: null };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
    logger.warn({ envKey: resolved.key }, "Out-of-range disk retention env var; falling back to default");
    return { envKey: null, envValue: null, source: null };
  }
  return { envKey: resolved.key, envValue: parsed, source };
}

function resolveBooleanField(
  dbOverride: boolean | undefined,
  paperworkKey: string,
  legacyKey: string,
  defaultValue: boolean,
  env: NodeJS.ProcessEnv,
): ResolvedRetentionField<boolean> {
  const envResolved = parseBooleanEnvValue(paperworkKey, legacyKey, env);
  if (typeof dbOverride === "boolean") {
    return {
      value: dbOverride,
      source: "db",
      dbOverride,
      envKey: envResolved.envKey,
      envValue: envResolved.envValue,
      defaultValue,
    };
  }
  if (envResolved.envValue !== null && envResolved.source !== null) {
    return {
      value: envResolved.envValue,
      source: envResolved.source,
      dbOverride: null,
      envKey: envResolved.envKey,
      envValue: envResolved.envValue,
      defaultValue,
    };
  }
  return {
    value: defaultValue,
    source: "default",
    dbOverride: null,
    envKey: envResolved.envKey,
    envValue: envResolved.envValue,
    defaultValue,
  };
}

const NUMERIC_POLICY_ENV_KEYS: Record<NumericPolicyKey, readonly [string, string]> = {
  sessionLogRetentionDays: ["PAPERWORK_SESSION_LOG_RETENTION_DAYS", "PAPERCLIP_SESSION_LOG_RETENTION_DAYS"],
  runLogRetentionDays: ["PAPERWORK_RUN_LOG_RETENTION_DAYS", "PAPERCLIP_RUN_LOG_RETENTION_DAYS"],
  workCloneRetentionHours: ["PAPERWORK_WORK_CLONE_RETENTION_HOURS", "PAPERCLIP_WORK_CLONE_RETENTION_HOURS"],
  producedWorkMediaRetentionDays: ["PAPERWORK_PRODUCED_WORK_MEDIA_RETENTION_DAYS", "PAPERCLIP_PRODUCED_WORK_MEDIA_RETENTION_DAYS"],
  dbDumpKeep: ["PAPERWORK_DB_DUMP_KEEP", "PAPERCLIP_DB_DUMP_KEEP"],
  imagegenCacheRetentionHours: ["PAPERWORK_DISK_RETENTION_IMAGEGEN_CACHE_HOURS", "PAPERCLIP_DISK_RETENTION_IMAGEGEN_CACHE_HOURS"],
  agentWorkspaceRetentionDays: ["PAPERWORK_DISK_RETENTION_AGENT_WORKSPACE_DAYS", "PAPERCLIP_DISK_RETENTION_AGENT_WORKSPACE_DAYS"],
  buildScratchRetentionDays: ["PAPERWORK_DISK_RETENTION_BUILD_SCRATCH_DAYS", "PAPERCLIP_DISK_RETENTION_BUILD_SCRATCH_DAYS"],
  serviceLogRetentionDays: ["PAPERWORK_DISK_RETENTION_SERVICE_LOG_DAYS", "PAPERCLIP_DISK_RETENTION_SERVICE_LOG_DAYS"],
  serviceLogMaxMb: ["PAPERWORK_DISK_RETENTION_SERVICE_LOG_MAX_MB", "PAPERCLIP_DISK_RETENTION_SERVICE_LOG_MAX_MB"],
  quarantineGraceDays: ["PAPERWORK_DISK_RETENTION_QUARANTINE_GRACE_DAYS", "PAPERCLIP_DISK_RETENTION_QUARANTINE_GRACE_DAYS"],
  diskPressureWarnPercent: ["PAPERWORK_DISK_PRESSURE_WARN_PERCENT", "PAPERCLIP_DISK_PRESSURE_WARN_PERCENT"],
  diskPressureAutoSweepPercent: ["PAPERWORK_DISK_PRESSURE_AUTO_SWEEP_PERCENT", "PAPERCLIP_DISK_PRESSURE_AUTO_SWEEP_PERCENT"],
  diskPressureCriticalPercent: ["PAPERWORK_DISK_PRESSURE_CRITICAL_PERCENT", "PAPERCLIP_DISK_PRESSURE_CRITICAL_PERCENT"],
  pressureCooldownMinutes: ["PAPERWORK_DISK_PRESSURE_COOLDOWN_MINUTES", "PAPERCLIP_DISK_PRESSURE_COOLDOWN_MINUTES"],
};

function resolveNumericField(
  field: NumericPolicyKey,
  dbOverride: number | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedRetentionField<number> {
  const [paperworkKey, legacyKey] = NUMERIC_POLICY_ENV_KEYS[field];
  const defaultValue = DISK_RETENTION_DEFAULTS[field];
  const bounds = ALL_NUMERIC_BOUNDS[field];
  const envResolved = parseIntEnvValue(paperworkKey, legacyKey, bounds, env);
  if (typeof dbOverride === "number" && Number.isInteger(dbOverride) && dbOverride >= bounds.min && dbOverride <= bounds.max) {
    return { value: dbOverride, source: "db", dbOverride, envKey: envResolved.envKey, envValue: envResolved.envValue, defaultValue };
  }
  if (envResolved.envValue !== null && envResolved.source !== null) {
    return { value: envResolved.envValue, source: envResolved.source, dbOverride: null, envKey: envResolved.envKey, envValue: envResolved.envValue, defaultValue };
  }
  return { value: defaultValue, source: "default", dbOverride: null, envKey: envResolved.envKey, envValue: envResolved.envValue, defaultValue };
}

function resetPressureThresholdField(
  field: ResolvedRetentionField<number>,
  defaultValue: number,
): ResolvedRetentionField<number> {
  return { ...field, value: defaultValue, source: "default", dbOverride: null };
}

export function resolveEffectiveDiskRetentionPolicyFromSettings(
  settings: InstanceDiskRetentionSettings | undefined,
  env: NodeJS.ProcessEnv = process.env,
): EffectiveDiskRetentionPolicy {
  const effective: EffectiveDiskRetentionPolicy = {
    enabled: resolveBooleanField(settings?.enabled, "PAPERWORK_DISK_RETENTION_ENABLED", "PAPERCLIP_DISK_RETENTION_ENABLED", DISK_RETENTION_DEFAULTS.enabled, env),
    sessionLogRetentionDays: resolveNumericField("sessionLogRetentionDays", settings?.sessionLogRetentionDays, env),
    includeSharedCliSessions: resolveBooleanField(settings?.includeSharedCliSessions, "PAPERWORK_SESSION_LOG_INCLUDE_SHARED_CLI", "PAPERCLIP_SESSION_LOG_INCLUDE_SHARED_CLI", DISK_RETENTION_DEFAULTS.includeSharedCliSessions, env),
    runLogRetentionDays: resolveNumericField("runLogRetentionDays", settings?.runLogRetentionDays, env),
    workCloneRetentionHours: resolveNumericField("workCloneRetentionHours", settings?.workCloneRetentionHours, env),
    producedWorkMediaRetentionDays: resolveNumericField("producedWorkMediaRetentionDays", settings?.producedWorkMediaRetentionDays, env),
    dbDumpKeep: resolveNumericField("dbDumpKeep", settings?.dbDumpKeep, env),
    imagegenCacheRetentionHours: resolveNumericField("imagegenCacheRetentionHours", settings?.imagegenCacheRetentionHours, env),
    agentWorkspaceRetentionDays: resolveNumericField("agentWorkspaceRetentionDays", settings?.agentWorkspaceRetentionDays, env),
    buildScratchRetentionDays: resolveNumericField("buildScratchRetentionDays", settings?.buildScratchRetentionDays, env),
    serviceLogRetentionDays: resolveNumericField("serviceLogRetentionDays", settings?.serviceLogRetentionDays, env),
    serviceLogMaxMb: resolveNumericField("serviceLogMaxMb", settings?.serviceLogMaxMb, env),
    quarantineGraceDays: resolveNumericField("quarantineGraceDays", settings?.quarantineGraceDays, env),
    pressureMonitorEnabled: resolveBooleanField(settings?.pressureMonitorEnabled, "PAPERWORK_DISK_PRESSURE_MONITOR_ENABLED", "PAPERCLIP_DISK_PRESSURE_MONITOR_ENABLED", DISK_RETENTION_DEFAULTS.pressureMonitorEnabled, env),
    diskPressureWarnPercent: resolveNumericField("diskPressureWarnPercent", settings?.diskPressureWarnPercent, env),
    diskPressureAutoSweepPercent: resolveNumericField("diskPressureAutoSweepPercent", settings?.diskPressureAutoSweepPercent, env),
    diskPressureCriticalPercent: resolveNumericField("diskPressureCriticalPercent", settings?.diskPressureCriticalPercent, env),
    pressureCooldownMinutes: resolveNumericField("pressureCooldownMinutes", settings?.pressureCooldownMinutes, env),
  };

  const orderError = validateDiskPressureThresholdOrder({
    warn: effective.diskPressureWarnPercent.value,
    autoSweep: effective.diskPressureAutoSweepPercent.value,
    critical: effective.diskPressureCriticalPercent.value,
  });
  if (orderError) {
    logger.warn({ reason: orderError }, "Invalid disk pressure threshold ordering; falling back to defaults");
    effective.diskPressureWarnPercent = resetPressureThresholdField(effective.diskPressureWarnPercent, DISK_RETENTION_DEFAULTS.diskPressureWarnPercent);
    effective.diskPressureAutoSweepPercent = resetPressureThresholdField(effective.diskPressureAutoSweepPercent, DISK_RETENTION_DEFAULTS.diskPressureAutoSweepPercent);
    effective.diskPressureCriticalPercent = resetPressureThresholdField(effective.diskPressureCriticalPercent, DISK_RETENTION_DEFAULTS.diskPressureCriticalPercent);
  }
  return effective;
}

export async function resolveEffectiveDiskRetentionPolicy(
  db: Db,
  opts?: { env?: NodeJS.ProcessEnv },
): Promise<EffectiveDiskRetentionPolicy> {
  const general = await instanceSettingsService(db).getGeneral();
  return resolveEffectiveDiskRetentionPolicyFromSettings(general.diskRetention, opts?.env ?? process.env);
}
