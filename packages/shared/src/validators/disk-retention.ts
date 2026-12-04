import { z } from "zod";
import type { DiskRetentionPolicyName } from "../types/disk-retention.js";

export const DISK_RETENTION_POLICY_NAMES: readonly DiskRetentionPolicyName[] = [
  "session_logs",
  "run_logs",
  "work_clones",
  "produced_work_media",
  "db_dumps",
  "imagegen_cache",
  "agent_workspaces",
  "build_scratch",
  "service_log",
] as const;

export const DISK_RETENTION_DEFAULTS = {
  enabled: true,
  sessionLogRetentionDays: 30,
  includeSharedCliSessions: false,
  runLogRetentionDays: 7,
  workCloneRetentionHours: 72,
  producedWorkMediaRetentionDays: 14,
  dbDumpKeep: 1,
  imagegenCacheRetentionHours: 24,
  agentWorkspaceRetentionDays: 30,
  buildScratchRetentionDays: 3,
  serviceLogRetentionDays: 14,
  serviceLogMaxMb: 256,
  quarantineGraceDays: 7,
  pressureMonitorEnabled: true,
  diskPressureWarnPercent: 75,
  diskPressureAutoSweepPercent: 80,
  diskPressureCriticalPercent: 85,
  pressureCooldownMinutes: 30,
} as const;

export const DISK_RETENTION_BOUNDS = {
  sessionLogRetentionDays: { min: 0, max: 3650 },
  runLogRetentionDays: { min: 0, max: 3650 },
  workCloneRetentionHours: { min: 0, max: 8760 },
  producedWorkMediaRetentionDays: { min: 0, max: 3650 },
  dbDumpKeep: { min: 0, max: 365 },
  imagegenCacheRetentionHours: { min: 0, max: 720 },
  agentWorkspaceRetentionDays: { min: 0, max: 3650 },
  buildScratchRetentionDays: { min: 0, max: 365 },
  serviceLogRetentionDays: { min: 0, max: 3650 },
  serviceLogMaxMb: { min: 0, max: 10240 },
} as const;

export const DISK_QUARANTINE_BOUNDS = {
  quarantineGraceDays: { min: 0, max: 90 },
} as const;

export const DISK_PRESSURE_BOUNDS = {
  diskPressureWarnPercent: { min: 1, max: 97 },
  diskPressureAutoSweepPercent: { min: 2, max: 98 },
  diskPressureCriticalPercent: { min: 3, max: 99 },
  pressureCooldownMinutes: { min: 5, max: 1440 },
} as const;

export const DISK_RETENTION_OUT_OF_SCOPE = [
  "heartbeat_runs_90d_archive_requires_ceo_approval",
] as const;

function intBoundsSchema(bounds: { min: number; max: number }) {
  return z.number().int().min(bounds.min).max(bounds.max);
}

const sessionLogRetentionDaysSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.sessionLogRetentionDays);
const runLogRetentionDaysSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.runLogRetentionDays);
const workCloneRetentionHoursSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.workCloneRetentionHours);
const producedWorkMediaRetentionDaysSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.producedWorkMediaRetentionDays);
const dbDumpKeepSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.dbDumpKeep);
const imagegenCacheRetentionHoursSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.imagegenCacheRetentionHours);
const agentWorkspaceRetentionDaysSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.agentWorkspaceRetentionDays);
const buildScratchRetentionDaysSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.buildScratchRetentionDays);
const serviceLogRetentionDaysSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.serviceLogRetentionDays);
const serviceLogMaxMbSchema = intBoundsSchema(DISK_RETENTION_BOUNDS.serviceLogMaxMb);
const quarantineGraceDaysSchema = intBoundsSchema(DISK_QUARANTINE_BOUNDS.quarantineGraceDays);

const diskPressureWarnPercentSchema = intBoundsSchema(DISK_PRESSURE_BOUNDS.diskPressureWarnPercent);
const diskPressureAutoSweepPercentSchema = intBoundsSchema(DISK_PRESSURE_BOUNDS.diskPressureAutoSweepPercent);
const diskPressureCriticalPercentSchema = intBoundsSchema(DISK_PRESSURE_BOUNDS.diskPressureCriticalPercent);
const pressureCooldownMinutesSchema = intBoundsSchema(DISK_PRESSURE_BOUNDS.pressureCooldownMinutes);

export function validateDiskPressureThresholdOrder(thresholds: {
  warn: number;
  autoSweep: number;
  critical: number;
}): string | null {
  if (thresholds.warn >= thresholds.autoSweep) {
    return "diskPressureWarnPercent must be strictly less than diskPressureAutoSweepPercent";
  }
  if (thresholds.autoSweep >= thresholds.critical) {
    return "diskPressureAutoSweepPercent must be strictly less than diskPressureCriticalPercent";
  }
  return null;
}

export const diskRetentionPolicyNameSchema = z.enum([
  "session_logs",
  "run_logs",
  "work_clones",
  "produced_work_media",
  "db_dumps",
  "imagegen_cache",
  "agent_workspaces",
  "build_scratch",
  "service_log",
]);

export const instanceDiskRetentionSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    sessionLogRetentionDays: sessionLogRetentionDaysSchema.optional(),
    includeSharedCliSessions: z.boolean().optional(),
    runLogRetentionDays: runLogRetentionDaysSchema.optional(),
    workCloneRetentionHours: workCloneRetentionHoursSchema.optional(),
    producedWorkMediaRetentionDays: producedWorkMediaRetentionDaysSchema.optional(),
    dbDumpKeep: dbDumpKeepSchema.optional(),
    imagegenCacheRetentionHours: imagegenCacheRetentionHoursSchema.optional(),
    agentWorkspaceRetentionDays: agentWorkspaceRetentionDaysSchema.optional(),
    buildScratchRetentionDays: buildScratchRetentionDaysSchema.optional(),
    serviceLogRetentionDays: serviceLogRetentionDaysSchema.optional(),
    serviceLogMaxMb: serviceLogMaxMbSchema.optional(),
    quarantineGraceDays: quarantineGraceDaysSchema.optional(),
    pressureMonitorEnabled: z.boolean().optional(),
    diskPressureWarnPercent: diskPressureWarnPercentSchema.optional(),
    diskPressureAutoSweepPercent: diskPressureAutoSweepPercentSchema.optional(),
    diskPressureCriticalPercent: diskPressureCriticalPercentSchema.optional(),
    pressureCooldownMinutes: pressureCooldownMinutesSchema.optional(),
  })
  .strict();

export const patchInstanceDiskRetentionSettingsSchema = z
  .object({
    enabled: z.boolean().nullable().optional(),
    sessionLogRetentionDays: sessionLogRetentionDaysSchema.nullable().optional(),
    includeSharedCliSessions: z.boolean().nullable().optional(),
    runLogRetentionDays: runLogRetentionDaysSchema.nullable().optional(),
    workCloneRetentionHours: workCloneRetentionHoursSchema.nullable().optional(),
    producedWorkMediaRetentionDays: producedWorkMediaRetentionDaysSchema.nullable().optional(),
    dbDumpKeep: dbDumpKeepSchema.nullable().optional(),
    imagegenCacheRetentionHours: imagegenCacheRetentionHoursSchema.nullable().optional(),
    agentWorkspaceRetentionDays: agentWorkspaceRetentionDaysSchema.nullable().optional(),
    buildScratchRetentionDays: buildScratchRetentionDaysSchema.nullable().optional(),
    serviceLogRetentionDays: serviceLogRetentionDaysSchema.nullable().optional(),
    serviceLogMaxMb: serviceLogMaxMbSchema.nullable().optional(),
    quarantineGraceDays: quarantineGraceDaysSchema.nullable().optional(),
    pressureMonitorEnabled: z.boolean().nullable().optional(),
    diskPressureWarnPercent: diskPressureWarnPercentSchema.nullable().optional(),
    diskPressureAutoSweepPercent: diskPressureAutoSweepPercentSchema.nullable().optional(),
    diskPressureCriticalPercent: diskPressureCriticalPercentSchema.nullable().optional(),
    pressureCooldownMinutes: pressureCooldownMinutesSchema.nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const warn = typeof val.diskPressureWarnPercent === "number" ? val.diskPressureWarnPercent : undefined;
    const autoSweep = typeof val.diskPressureAutoSweepPercent === "number" ? val.diskPressureAutoSweepPercent : undefined;
    const critical = typeof val.diskPressureCriticalPercent === "number" ? val.diskPressureCriticalPercent : undefined;
    if (warn !== undefined && autoSweep !== undefined && warn >= autoSweep) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["diskPressureWarnPercent"],
        message: "diskPressureWarnPercent must be strictly less than diskPressureAutoSweepPercent",
      });
    }
    if (autoSweep !== undefined && critical !== undefined && autoSweep >= critical) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["diskPressureAutoSweepPercent"],
        message: "diskPressureAutoSweepPercent must be strictly less than diskPressureCriticalPercent",
      });
    }
    if (warn !== undefined && critical !== undefined && warn >= critical) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["diskPressureWarnPercent"],
        message: "diskPressureWarnPercent must be strictly less than diskPressureCriticalPercent",
      });
    }
  });

export const runDiskRetentionRequestSchema = z
  .object({
    dryRun: z.boolean().default(true),
    policies: z
      .array(diskRetentionPolicyNameSchema)
      .min(1)
      .max(DISK_RETENTION_POLICY_NAMES.length)
      .optional(),
  })
  .strict();

export type RunDiskRetentionRequest = z.infer<typeof runDiskRetentionRequestSchema>;
