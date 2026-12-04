import type { ArtifactClassId } from "../disk-retention/artifact-registry.js";

export type DiskRetentionPolicyName =
  | "session_logs"
  | "run_logs"
  | "work_clones"
  | "produced_work_media"
  | "db_dumps"
  | "imagegen_cache"
  | "agent_workspaces"
  | "build_scratch"
  | "service_log";

export type DiskRetentionNumericPolicyKey =
  | "sessionLogRetentionDays"
  | "runLogRetentionDays"
  | "workCloneRetentionHours"
  | "producedWorkMediaRetentionDays"
  | "dbDumpKeep"
  | "imagegenCacheRetentionHours"
  | "agentWorkspaceRetentionDays"
  | "buildScratchRetentionDays"
  | "serviceLogRetentionDays"
  | "serviceLogMaxMb";

export type DiskRetentionValueSource =
  | "db"
  | "env_paperwork"
  | "env_paperclip"
  | "default";

export type DiskRetentionErrorCategory =
  | "permission_denied"
  | "busy_or_locked"
  | "io_error"
  | "guard_error"
  | "unknown";

export type DiskPressureLevel = "ok" | "warning" | "auto_sweep" | "critical";

export interface DiskPressureThresholds {
  monitorEnabled: boolean;
  warnPercent: number;
  autoSweepPercent: number;
  criticalPercent: number;
  cooldownMinutes: number;
}

export interface DiskFilesystemStats {
  targetPath: string;
  physicalTotalBytes: number;
  physicalUsedBytes: number;
  physicalFreeBytes: number;
  physicalAvailableBytes: number;
  physicalUsedPercent: number;
  measurementBasis: "statfs_physical";
  logicalWalkBytes?: number;
}

export interface ArtifactClassStorageUsage {
  classId: ArtifactClassId;
  label: string;
  kind: string;
  reproducible: boolean;
  logicalBytes: number;
  allocatedBytes: number;
  fileCount: number;
  permissionDeniedCount: number;
  truncated: boolean;
  rootsScanned: string[];
}

export interface DiskPressureEventSummary {
  level: DiskPressureLevel;
  action: "warning" | "auto_sweep" | "critical";
  usedPercent: number;
  occurredAt: string;
  reclaimedFilesystemBytes?: number;
  previewCandidateFiles?: number;
  previewFreedBytes?: number;
}

export interface DiskStorageBreakdownReport {
  filesystem: DiskFilesystemStats;
  thresholds: DiskPressureThresholds;
  pressureLevel: DiskPressureLevel;
  classes: ArtifactClassStorageUsage[];
  totalTrackedLogicalBytes: number;
  totalTrackedAllocatedBytes: number;
  cached: boolean;
  computedAt: string;
  lastPressureEvent: DiskPressureEventSummary | null;
}

export type InstanceDiskStorageResponse = DiskStorageBreakdownReport;

export interface InstanceDiskRetentionSettings {
  enabled?: boolean;
  sessionLogRetentionDays?: number;
  includeSharedCliSessions?: boolean;
  runLogRetentionDays?: number;
  workCloneRetentionHours?: number;
  producedWorkMediaRetentionDays?: number;
  dbDumpKeep?: number;
  imagegenCacheRetentionHours?: number;
  agentWorkspaceRetentionDays?: number;
  buildScratchRetentionDays?: number;
  serviceLogRetentionDays?: number;
  serviceLogMaxMb?: number;
  quarantineGraceDays?: number;
  pressureMonitorEnabled?: boolean;
  diskPressureWarnPercent?: number;
  diskPressureAutoSweepPercent?: number;
  diskPressureCriticalPercent?: number;
  pressureCooldownMinutes?: number;
}

export interface PatchInstanceDiskRetentionSettings {
  enabled?: boolean | null;
  sessionLogRetentionDays?: number | null;
  includeSharedCliSessions?: boolean | null;
  runLogRetentionDays?: number | null;
  workCloneRetentionHours?: number | null;
  producedWorkMediaRetentionDays?: number | null;
  dbDumpKeep?: number | null;
  imagegenCacheRetentionHours?: number | null;
  agentWorkspaceRetentionDays?: number | null;
  buildScratchRetentionDays?: number | null;
  serviceLogRetentionDays?: number | null;
  serviceLogMaxMb?: number | null;
  quarantineGraceDays?: number | null;
  pressureMonitorEnabled?: boolean | null;
  diskPressureWarnPercent?: number | null;
  diskPressureAutoSweepPercent?: number | null;
  diskPressureCriticalPercent?: number | null;
  pressureCooldownMinutes?: number | null;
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
  imagegenCacheRetentionHours: ResolvedRetentionField<number>;
  agentWorkspaceRetentionDays: ResolvedRetentionField<number>;
  buildScratchRetentionDays: ResolvedRetentionField<number>;
  serviceLogRetentionDays: ResolvedRetentionField<number>;
  serviceLogMaxMb: ResolvedRetentionField<number>;
  quarantineGraceDays?: ResolvedRetentionField<number>;
  pressureMonitorEnabled: ResolvedRetentionField<boolean>;
  diskPressureWarnPercent: ResolvedRetentionField<number>;
  diskPressureAutoSweepPercent: ResolvedRetentionField<number>;
  diskPressureCriticalPercent: ResolvedRetentionField<number>;
  pressureCooldownMinutes: ResolvedRetentionField<number>;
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
  quarantinedFiles?: number;
  permissionDeniedCount?: number;
  errorSummary?: Partial<Record<DiskRetentionErrorCategory, number>>;
  samplePermissionDeniedPaths?: string[];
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
    quarantinedFiles?: number;
    permissionDeniedCount?: number;
  };
}

export interface InstanceDiskRetentionStatusResponse {
  effective: EffectiveDiskRetentionPolicy;
  lastRun: DiskRetentionRunReport | null;
  inFlight: boolean;
  outOfScope: readonly string[];
}
