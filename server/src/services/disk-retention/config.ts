import type { Db } from "@paperclipai/db";
import { resolvePaperworkEnvKey } from "@paperclipai/shared/env-compat";
import type {
  DiskRetentionValueSource,
  EffectiveDiskRetentionPolicy,
  InstanceDiskRetentionSettings,
  ResolvedRetentionField,
} from "@paperclipai/shared/types/disk-retention";
import {
  DISK_RETENTION_BOUNDS,
  DISK_RETENTION_DEFAULTS,
} from "@paperclipai/shared/validators/disk-retention";
import { logger } from "../../middleware/logger.js";
import { instanceSettingsService } from "../instance-settings.js";

const TRUTHY_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSY_VALUES = new Set(["0", "false", "no", "off", "disabled"]);
const ZERO_POLICY_STRINGS = new Set(["0", "off", "false", "disabled"]);

type NumericPolicyKey = keyof typeof DISK_RETENTION_BOUNDS;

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
  if (ZERO_POLICY_STRINGS.has(lowered)) {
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

function resolveNumericField(
  field: NumericPolicyKey,
  dbOverride: number | undefined,
  paperworkKey: string,
  legacyKey: string,
  env: NodeJS.ProcessEnv,
): ResolvedRetentionField<number> {
  const defaultValue = DISK_RETENTION_DEFAULTS[field];
  const bounds = DISK_RETENTION_BOUNDS[field];
  const envResolved = parseIntEnvValue(paperworkKey, legacyKey, bounds, env);
  if (typeof dbOverride === "number" && Number.isInteger(dbOverride) && dbOverride >= bounds.min && dbOverride <= bounds.max) {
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

export function resolveEffectiveDiskRetentionPolicyFromSettings(
  settings: InstanceDiskRetentionSettings | undefined,
  env: NodeJS.ProcessEnv = process.env,
): EffectiveDiskRetentionPolicy {
  return {
    enabled: resolveBooleanField(
      settings?.enabled,
      "PAPERWORK_DISK_RETENTION_ENABLED",
      "PAPERCLIP_DISK_RETENTION_ENABLED",
      DISK_RETENTION_DEFAULTS.enabled,
      env,
    ),
    sessionLogRetentionDays: resolveNumericField(
      "sessionLogRetentionDays",
      settings?.sessionLogRetentionDays,
      "PAPERWORK_SESSION_LOG_RETENTION_DAYS",
      "PAPERCLIP_SESSION_LOG_RETENTION_DAYS",
      env,
    ),
    includeSharedCliSessions: resolveBooleanField(
      settings?.includeSharedCliSessions,
      "PAPERWORK_SESSION_LOG_INCLUDE_SHARED_CLI",
      "PAPERCLIP_SESSION_LOG_INCLUDE_SHARED_CLI",
      DISK_RETENTION_DEFAULTS.includeSharedCliSessions,
      env,
    ),
    runLogRetentionDays: resolveNumericField(
      "runLogRetentionDays",
      settings?.runLogRetentionDays,
      "PAPERWORK_RUN_LOG_RETENTION_DAYS",
      "PAPERCLIP_RUN_LOG_RETENTION_DAYS",
      env,
    ),
    workCloneRetentionHours: resolveNumericField(
      "workCloneRetentionHours",
      settings?.workCloneRetentionHours,
      "PAPERWORK_WORK_CLONE_RETENTION_HOURS",
      "PAPERCLIP_WORK_CLONE_RETENTION_HOURS",
      env,
    ),
    producedWorkMediaRetentionDays: resolveNumericField(
      "producedWorkMediaRetentionDays",
      settings?.producedWorkMediaRetentionDays,
      "PAPERWORK_PRODUCED_WORK_MEDIA_RETENTION_DAYS",
      "PAPERCLIP_PRODUCED_WORK_MEDIA_RETENTION_DAYS",
      env,
    ),
    dbDumpKeep: resolveNumericField(
      "dbDumpKeep",
      settings?.dbDumpKeep,
      "PAPERWORK_DB_DUMP_KEEP",
      "PAPERCLIP_DB_DUMP_KEEP",
      env,
    ),
  };
}

export async function resolveEffectiveDiskRetentionPolicy(
  db: Db,
  opts?: { env?: NodeJS.ProcessEnv },
): Promise<EffectiveDiskRetentionPolicy> {
  const general = await instanceSettingsService(db).getGeneral();
  return resolveEffectiveDiskRetentionPolicyFromSettings(general.diskRetention, opts?.env ?? process.env);
}
