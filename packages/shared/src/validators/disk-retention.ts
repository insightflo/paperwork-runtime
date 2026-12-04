import { z } from "zod";
import type { DiskRetentionPolicyName } from "../types/disk-retention.js";

export const DISK_RETENTION_POLICY_NAMES: readonly DiskRetentionPolicyName[] = [
  "session_logs",
  "run_logs",
  "work_clones",
  "produced_work_media",
  "db_dumps",
] as const;

export const DISK_RETENTION_DEFAULTS = {
  enabled: true,
  sessionLogRetentionDays: 30,
  includeSharedCliSessions: false,
  runLogRetentionDays: 7,
  workCloneRetentionHours: 72,
  producedWorkMediaRetentionDays: 14,
  dbDumpKeep: 1,
} as const;

export const DISK_RETENTION_BOUNDS = {
  sessionLogRetentionDays: { min: 0, max: 3650 },
  runLogRetentionDays: { min: 0, max: 3650 },
  workCloneRetentionHours: { min: 0, max: 8760 },
  producedWorkMediaRetentionDays: { min: 0, max: 3650 },
  dbDumpKeep: { min: 0, max: 365 },
} as const;

export const DISK_RETENTION_OUT_OF_SCOPE = [
  "heartbeat_runs_90d_archive_requires_ceo_approval",
] as const;

const sessionLogRetentionDaysSchema = z
  .number()
  .int()
  .min(DISK_RETENTION_BOUNDS.sessionLogRetentionDays.min)
  .max(DISK_RETENTION_BOUNDS.sessionLogRetentionDays.max);

const runLogRetentionDaysSchema = z
  .number()
  .int()
  .min(DISK_RETENTION_BOUNDS.runLogRetentionDays.min)
  .max(DISK_RETENTION_BOUNDS.runLogRetentionDays.max);

const workCloneRetentionHoursSchema = z
  .number()
  .int()
  .min(DISK_RETENTION_BOUNDS.workCloneRetentionHours.min)
  .max(DISK_RETENTION_BOUNDS.workCloneRetentionHours.max);

const producedWorkMediaRetentionDaysSchema = z
  .number()
  .int()
  .min(DISK_RETENTION_BOUNDS.producedWorkMediaRetentionDays.min)
  .max(DISK_RETENTION_BOUNDS.producedWorkMediaRetentionDays.max);

const dbDumpKeepSchema = z
  .number()
  .int()
  .min(DISK_RETENTION_BOUNDS.dbDumpKeep.min)
  .max(DISK_RETENTION_BOUNDS.dbDumpKeep.max);

export const diskRetentionPolicyNameSchema = z.enum([
  "session_logs",
  "run_logs",
  "work_clones",
  "produced_work_media",
  "db_dumps",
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
  })
  .strict();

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
