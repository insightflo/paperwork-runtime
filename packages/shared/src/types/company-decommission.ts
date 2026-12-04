import type {
  ArtifactClassId,
  ArtifactDecommissionAction,
} from "../disk-retention/artifact-registry.js";

export type CompanyDecommissionMode = "archive" | "purge";

export interface CompanyDecommissionRequest {
  mode?: CompanyDecommissionMode;
  confirmCompanyName: string;
  dryRun?: boolean;
  cancelInFlightRuns?: boolean;
  reason?: string;
}

export interface CompanyDecommissionBlocker {
  kind: "active_runs" | "running_services" | "shared_work_product_root";
  message: string;
  ids?: string[];
}

export interface CompanyDecommissionScopedRootGroup {
  classId: ArtifactClassId;
  decommissionAction: ArtifactDecommissionAction;
  paths: string[];
}

export interface CompanyDecommissionDbPurgeSummary {
  mode: CompanyDecommissionMode;
  companyArchived?: boolean;
  tablesDeleted?: Array<{ table: string; deletedRows: number }>;
  totalDeletedRows: number;
}

export interface CompanyDecommissionActor {
  actorType: string;
  actorId: string;
}

export interface CompanyDecommissionReceipt {
  receiptId: string;
  companyId: string;
  companyName: string;
  ephemeral?: boolean;
  mode: CompanyDecommissionMode;
  dryRun: boolean;
  canProceed: boolean;
  blockers: CompanyDecommissionBlocker[];
  actor: CompanyDecommissionActor;
  reason: string | null;
  startedAt: string;
  finishedAt: string;
  stoppedRuntimeServices: number;
  disabledSchedules: number;
  disabledRoutines: number;
  terminatedAgents: number;
  cancelledRuns: number;
  deletedPaths: string[];
  freedBytes: number;
  skippedExternalPaths: string[];
  permissionDeniedPaths: string[];
  residualPaths: string[];
  dbPurgeSummary: CompanyDecommissionDbPurgeSummary;
  receiptPath: string | null;
}

export type CompanyDecommissionResponse = CompanyDecommissionReceipt;
