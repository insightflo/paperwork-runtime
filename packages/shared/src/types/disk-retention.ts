export type DiskRetentionPolicyName =
  | "session_logs"
  | "run_logs"
  | "work_clones"
  | "produced_work_media"
  | "db_dumps";

export type DiskRetentionValueSource =
  | "db"
  | "env_paperwork"
  | "env_paperclip"
  | "default";

export interface InstanceDiskRetentionSettings {
  enabled?: boolean;
  sessionLogRetentionDays?: number;
  includeSharedCliSessions?: boolean;
  runLogRetentionDays?: number;
  workCloneRetentionHours?: number;
  producedWorkMediaRetentionDays?: number;
  dbDumpKeep?: number;
}

export interface PatchInstanceDiskRetentionSettings {
  enabled?: boolean | null;
  sessionLogRetentionDays?: number | null;
  includeSharedCliSessions?: boolean | null;
  runLogRetentionDays?: number | null;
  workCloneRetentionHours?: number | null;
  producedWorkMediaRetentionDays?: number | null;
  dbDumpKeep?: number | null;
}

export interface ResolvedRetentionField<T extends number | boolean> {
  value: T;
  source: DiskRetentionValueSource;
  dbOverride: T | null;
  envKey: string | null;
  envValue: T | null;
  defaultValue: T;
}

export interface EffectiveDiskRetentionPolicy {
  enabled: ResolvedRetentionField<boolean>;
  sessionLogRetentionDays: ResolvedRetentionField<number>;
  includeSharedCliSessions: ResolvedRetentionField<boolean>;
  runLogRetentionDays: ResolvedRetentionField<number>;
  workCloneRetentionHours: ResolvedRetentionField<number>;
  producedWorkMediaRetentionDays: ResolvedRetentionField<number>;
  dbDumpKeep: ResolvedRetentionField<number>;
}

export interface DiskRetentionPolicyReport {
  policy: DiskRetentionPolicyName;
  dryRun: boolean;
  skippedReason?: "disabled" | "backup_in_flight" | "db_guard_failed";
  candidateFiles: number;
  deletedFiles: number;
  freedBytes: number;
  skippedProtected: number;
  errors: string[];
}

export interface DiskRetentionRunReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  dryRun: boolean;
  effectivePolicy: EffectiveDiskRetentionPolicy;
  policies: DiskRetentionPolicyReport[];
  totals: {
    candidateFiles: number;
    deletedFiles: number;
    freedBytes: number;
    skippedProtected: number;
    errorCount: number;
  };
}

export interface InstanceDiskRetentionStatusResponse {
  effective: EffectiveDiskRetentionPolicy;
  lastRun: DiskRetentionRunReport | null;
  inFlight: boolean;
  outOfScope: readonly string[];
}
