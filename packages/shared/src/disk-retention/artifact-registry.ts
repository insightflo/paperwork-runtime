import type { DiskRetentionNumericPolicyKey } from "../types/disk-retention.js";

export type ArtifactClassId =
  | "session_logs"
  | "run_logs"
  | "service_log"
  | "work_clones"
  | "produced_work_media"
  | "db_dumps"
  | "imagegen_cache"
  | "agent_workspaces"
  | "build_scratch"
  | "company_services"
  | "final_deliverables_and_audit";

export type ArtifactKind = "intermediate" | "final" | "backup" | "operational_log" | "workspace";
export type ArtifactRetentionUnit = "days" | "hours" | "count" | "permanent";
export type ArtifactScope = "instance" | "company" | "agent" | "mission" | "shared_cli";
export type ArtifactDecommissionAction =
  | "purge_on_archive"
  | "purge_on_purge_only"
  | "preserve_final_on_archive"
  | "instance_scoped";

export interface ArtifactClassDefinition {
  readonly id: ArtifactClassId;
  readonly label: string;
  readonly kind: ArtifactKind;
  readonly scope: ArtifactScope;
  readonly writer: string;
  readonly rootResolverKey: ArtifactClassId;
  readonly retentionUnit: ArtifactRetentionUnit;
  readonly policyField: DiskRetentionNumericPolicyKey | null;
  readonly maxSizePolicyField?: DiskRetentionNumericPolicyKey | null;
  readonly defaultRetention: number | "permanent";
  readonly defaultMaxMb?: number;
  readonly reproducible: boolean;
  readonly safetyBoundary: string;
  readonly enabledByDefault: boolean;
  readonly sweepable: boolean;
  readonly decommissionAction: ArtifactDecommissionAction;
}

export const ARTIFACT_CLASS_REGISTRY: readonly ArtifactClassDefinition[] = [
  {
    id: "session_logs", label: "CLI Session Logs", kind: "operational_log", scope: "agent",
    writer: "adapters/codex+pi", rootResolverKey: "session_logs", retentionUnit: "days",
    policyField: "sessionLogRetentionDays", defaultRetention: 30, reproducible: false,
    safetyBoundary: "Active run/session IDs protected; personal ~/.codex and ~/.pi/agent excluded unless includeSharedCliSessions=true.",
    enabledByDefault: true, sweepable: true, decommissionAction: "purge_on_archive",
  },
  {
    id: "run_logs", label: "Heartbeat Run Logs", kind: "operational_log", scope: "instance",
    writer: "services/run-log-store", rootResolverKey: "run_logs", retentionUnit: "days",
    policyField: "runLogRetentionDays", defaultRetention: 7, reproducible: false,
    safetyBoundary: "Active/queued/unsettled heartbeat_runs protected; fail-closed on DB guard error.",
    enabledByDefault: true, sweepable: true, decommissionAction: "purge_on_purge_only",
  },
  {
    id: "service_log", label: "Service Operational Logs", kind: "operational_log", scope: "instance",
    writer: "middleware/logger", rootResolverKey: "service_log", retentionUnit: "days",
    policyField: "serviceLogRetentionDays", maxSizePolicyField: "serviceLogMaxMb",
    defaultRetention: 14, defaultMaxMb: 256, reproducible: false,
    safetyBoundary: "Rotates and caps unbounded server.log at serviceLogMaxMb (default 256 MB) and prunes rotated segments older than serviceLogRetentionDays (default 14d).",
    enabledByDefault: true, sweepable: true, decommissionAction: "instance_scoped",
  },
  {
    id: "work_clones", label: "Execution Work Clones", kind: "workspace", scope: "company",
    writer: "services/workspace-runtime", rootResolverKey: "work_clones", retentionUnit: "hours",
    policyField: "workCloneRetentionHours", defaultRetention: 72, reproducible: true,
    safetyBoundary: "Active runs, running runtime services, and primary project_workspaces.cwd are protected.",
    enabledByDefault: true, sweepable: true, decommissionAction: "purge_on_archive",
  },
  {
    id: "produced_work_media", label: "Produced Work Intermediate Media", kind: "intermediate", scope: "mission",
    writer: "services/work-products", rootResolverKey: "produced_work_media", retentionUnit: "days",
    policyField: "producedWorkMediaRetentionDays", defaultRetention: 14, reproducible: true,
    safetyBoundary: "Terminal expired missions only; content.json, final docs, citations, and primary registered artifacts are permanently protected.",
    enabledByDefault: true, sweepable: true, decommissionAction: "preserve_final_on_archive",
  },
  {
    id: "db_dumps", label: "Database Backups", kind: "backup", scope: "instance",
    writer: "services/database-backup-runner", rootResolverKey: "db_dumps", retentionUnit: "count",
    policyField: "dbDumpKeep", defaultRetention: 1, reproducible: false,
    safetyBoundary: "Daily tier only; pre-cutover, pre-migration, rollback, manual, and corrupt-meta bundles are never pruned; skipped while backup is active or .partial exists.",
    enabledByDefault: true, sweepable: true, decommissionAction: "instance_scoped",
  },
  {
    id: "imagegen_cache", label: "Imagegen Intermediate Cache", kind: "intermediate", scope: "instance",
    writer: "imagegen/media-cache", rootResolverKey: "imagegen_cache", retentionUnit: "hours",
    policyField: "imagegenCacheRetentionHours", defaultRetention: 24, reproducible: true,
    safetyBoundary: "0 = disabled; 1..720h prunes expired allowlisted imagegen cache files while protecting primary issue_work_products and active-run directories.",
    enabledByDefault: true, sweepable: true, decommissionAction: "purge_on_archive",
  },
  {
    id: "agent_workspaces", label: "Agent & Sandbox Workspaces", kind: "workspace", scope: "agent",
    writer: "services/heartbeat-execute-adapter", rootResolverKey: "agent_workspaces", retentionUnit: "days",
    policyField: "agentWorkspaceRetentionDays", defaultRetention: 30, reproducible: true,
    safetyBoundary: "Covers inactive/orphaned company sandboxes (codex-home etc.) after agentWorkspaceRetentionDays (default 30d) and ephemeral test sandboxes; never touches active/paused companies' agents or project_workspaces.cwd.",
    enabledByDefault: true, sweepable: true, decommissionAction: "purge_on_archive",
  },
  {
    id: "build_scratch", label: "Build & Adapter Scratch", kind: "intermediate", scope: "instance",
    writer: "services/disk-retention/run-scratch+heartbeat-run-workspace-context", rootResolverKey: "build_scratch", retentionUnit: "days",
    policyField: "buildScratchRetentionDays", defaultRetention: 3, reproducible: true,
    safetyBoundary: "Strictly contained under <instanceRoot>/data/scratch and <instanceRoot>/companies/<id>/scratch/runs/<runId> (never os.tmpdir() root); active/queued/unsettled heartbeat_runs protected (fail-closed on DB guard error), 1h active-write grace, and 2-stage quarantine before purge.",
    enabledByDefault: true, sweepable: true, decommissionAction: "purge_on_archive",
  },
  {
    id: "company_services", label: "Managed Company Services", kind: "workspace", scope: "company",
    writer: "services/workspace-runtime", rootResolverKey: "company_services", retentionUnit: "permanent",
    policyField: null, defaultRetention: "permanent", reproducible: true,
    safetyBoundary: "Never pruned for active/paused companies; cleaned during Company Decommission after stopping runtime services or when company is absent from DB.",
    enabledByDefault: true, sweepable: false, decommissionAction: "purge_on_archive",
  },
  {
    id: "final_deliverables_and_audit", label: "Final Deliverables & Audit Receipts", kind: "final", scope: "mission",
    writer: "services/work-products+company-decommission", rootResolverKey: "final_deliverables_and_audit", retentionUnit: "permanent",
    policyField: null, defaultRetention: "permanent", reproducible: false,
    safetyBoundary: "Permanently preserved: content.json, final deliverables, citations, and company decommission audit receipts.",
    enabledByDefault: true, sweepable: false, decommissionAction: "preserve_final_on_archive",
  },
] as const;

export const ARTIFACT_CLASS_IDS: readonly ArtifactClassId[] = ARTIFACT_CLASS_REGISTRY.map((def) => def.id);

export const ARTIFACT_CLASS_BY_ID: Readonly<Record<ArtifactClassId, ArtifactClassDefinition>> = Object.freeze(
  Object.fromEntries(ARTIFACT_CLASS_REGISTRY.map((def) => [def.id, def])) as Record<
    ArtifactClassId,
    ArtifactClassDefinition
  >,
);

export function isRegisteredArtifactClass(id: string): id is ArtifactClassId {
  return Object.prototype.hasOwnProperty.call(ARTIFACT_CLASS_BY_ID, id);
}

export function getArtifactClassDefinition(id: ArtifactClassId): ArtifactClassDefinition {
  return ARTIFACT_CLASS_BY_ID[id];
}
