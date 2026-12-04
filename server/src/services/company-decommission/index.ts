import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents, agentWakeupRequests, companies, executionWorkspaces, heartbeatRuns,
  routines, schedules, workflowRuns, workspaceRuntimeServices,
} from "@paperclipai/db";
import type {
  CompanyDecommissionActor, CompanyDecommissionBlocker,
  CompanyDecommissionMode, CompanyDecommissionReceipt,
} from "@paperclipai/shared/types/company-decommission";
import { badRequest, conflict, notFound } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { resolveEffectiveInstanceRoot, resolveManagedArtifactDir } from "../disk-retention/artifact-resolver.js";
import { setHeartbeatRunStatus } from "../heartbeat-queue-lifecycle.js";
import { extractRows } from "../heartbeat-run-output-retention-shared.js";
import { updateWorkflowRunStatus } from "../workflow/workflow-store.js";
import { stopRuntimeServicesForExecutionWorkspace } from "../workspace-runtime.js";
import { purgeCompanyDbRowsInTx } from "./db-purge.js";
import { cleanupCompanyFiles } from "./fs-cleanup.js";

export interface DecommissionCompanyInput {
  companyId: string;
  mode?: CompanyDecommissionMode;
  confirmCompanyName: string;
  dryRun?: boolean;
  cancelInFlightRuns?: boolean;
  reason?: string;
  actor: CompanyDecommissionActor;
  ephemeral?: boolean;
  instanceRoot?: string;
  env?: NodeJS.ProcessEnv;
}

export class CompanyHasActiveRunsError extends Error {
  readonly activeRunIds: string[];
  readonly count: number;
  constructor(activeRunIds: string[]) {
    super("company_has_active_runs");
    this.name = "CompanyHasActiveRunsError";
    this.activeRunIds = activeRunIds;
    this.count = activeRunIds.length;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const inFlightDecommissions = new Set<string>();

async function writeAtomicJsonReceipt(
  instanceRoot: string,
  env: NodeJS.ProcessEnv | undefined,
  companyId: string,
  finishedAt: Date,
  receipt: CompanyDecommissionReceipt,
): Promise<string> {
  const auditDir = resolveManagedArtifactDir("final_deliverables_and_audit", { instanceRoot, env });
  await fs.mkdir(auditDir, { recursive: true });
  const stamp = finishedAt.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const targetPath = path.join(auditDir, `${stamp}-${companyId}.json`);
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify({ ...receipt, receiptPath: targetPath }, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, targetPath);
  return targetPath;
}

async function stopCompanyRuntimeServices(db: Db, companyId: string): Promise<number> {
  const activeBefore = await db
    .select({ id: workspaceRuntimeServices.id })
    .from(workspaceRuntimeServices)
    .where(and(eq(workspaceRuntimeServices.companyId, companyId), inArray(workspaceRuntimeServices.status, ["starting", "running"])));
  const execWorkspaces = await db
    .select({ id: executionWorkspaces.id, cwd: executionWorkspaces.cwd })
    .from(executionWorkspaces)
    .where(eq(executionWorkspaces.companyId, companyId));
  for (const ws of execWorkspaces) {
    await stopRuntimeServicesForExecutionWorkspace({ db, executionWorkspaceId: ws.id, workspaceCwd: ws.cwd });
  }
  const now = new Date();
  await db
    .update(workspaceRuntimeServices)
    .set({ status: "stopped", stoppedAt: now, updatedAt: now })
    .where(and(eq(workspaceRuntimeServices.companyId, companyId), inArray(workspaceRuntimeServices.status, ["starting", "running"])));
  return activeBefore.length;
}

async function quiesceCompanyExecution(db: Db, companyId: string, cancelInFlightRuns: boolean) {
  let cancelledRuns = 0;
  const now = new Date();
  if (cancelInFlightRuns) {
    const runsToCancel = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        finishedAt: heartbeatRuns.finishedAt,
        finalizationVersion: heartbeatRuns.finalizationVersion,
        settledAt: heartbeatRuns.settledAt,
        terminalOutcome: heartbeatRuns.terminalOutcome,
        terminalDecidedAt: heartbeatRuns.terminalDecidedAt,
        terminalDecisionSource: heartbeatRuns.terminalDecisionSource,
        error: heartbeatRuns.error,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        or(
          inArray(heartbeatRuns.status, ["queued", "running"]),
          and(gt(heartbeatRuns.finalizationVersion, 0), isNull(heartbeatRuns.settledAt)),
        ),
      ));
    for (const run of runsToCancel) {
      const nextStatus = run.status === "queued" || run.status === "running" ? "cancelled" : run.status;
      const updated = await setHeartbeatRunStatus(
        db,
        run.id,
        nextStatus,
        {
          finishedAt: run.finishedAt ?? now,
          settledAt: run.finalizationVersion > 0 && !run.settledAt ? now : run.settledAt,
          terminalOutcome: run.terminalOutcome ?? "cancelled",
          terminalDecidedAt: run.terminalDecidedAt ?? now,
          terminalDecisionSource: run.terminalDecisionSource ?? "company_decommission",
          error: run.error ?? "Company decommissioned",
        },
        { expectedStatuses: [run.status], deferLiveEvent: true },
      );
      if (updated) cancelledRuns += 1;
    }
    await db.update(agentWakeupRequests)
      .set({ status: "cancelled", finishedAt: now, error: "Company decommissioned", updatedAt: now })
      .where(and(eq(agentWakeupRequests.companyId, companyId), inArray(agentWakeupRequests.status, ["queued", "claimed", "deferred_issue_execution"])));
    const openWorkflowRuns = await db
      .select({ id: workflowRuns.id })
      .from(workflowRuns)
      .where(and(eq(workflowRuns.companyId, companyId), inArray(workflowRuns.status, ["pending", "running"])));
    for (const wf of openWorkflowRuns) {
      await updateWorkflowRunStatus(db, wf.id, "cancelled");
    }
  }
  const stoppedRuntimeServices = await stopCompanyRuntimeServices(db, companyId);
  const counts = await db.transaction(async (tx) => {
    const sched = await tx.update(schedules).set({ enabled: false, nextRunAt: null, updatedAt: now })
      .where(and(eq(schedules.companyId, companyId), eq(schedules.enabled, true))).returning({ id: schedules.id });
    const rout = await tx.update(routines).set({ status: "paused", updatedAt: now })
      .where(and(eq(routines.companyId, companyId), eq(routines.status, "active"))).returning({ id: routines.id });
    const ag = await tx.update(agents).set({ status: "terminated", updatedAt: now })
      .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated"))).returning({ id: agents.id });
    await tx.update(companies)
      .set({ status: "archived", pauseReason: "decommissioned", pausedAt: now, updatedAt: now })
      .where(eq(companies.id, companyId));
    return { disabledSchedules: sched.length, disabledRoutines: rout.length, terminatedAgents: ag.length };
  });
  return { cancelledRuns, stoppedRuntimeServices, ...counts };
}

export async function decommissionCompany(db: Db, input: DecommissionCompanyInput): Promise<CompanyDecommissionReceipt> {
  const { companyId, actor } = input;
  if (!UUID_RE.test(companyId)) throw notFound("Company not found");
  if (inFlightDecommissions.has(companyId)) throw conflict("company_decommission_already_running");
  inFlightDecommissions.add(companyId);
  try {
    const mode: CompanyDecommissionMode = input.mode ?? "archive";
    const dryRun = input.dryRun ?? false;
    const cancelInFlightRuns = input.cancelInFlightRuns ?? false;
    const startedAt = new Date();
    const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: input.instanceRoot, env: input.env });
    const [company] = await db.select({ id: companies.id, name: companies.name }).from(companies).where(eq(companies.id, companyId)).limit(1);
    if (!company) throw notFound("Company not found");
    if (input.confirmCompanyName.trim() !== company.name.trim()) throw badRequest("confirmCompanyName must match the company name exactly");

    const activeRunIds = extractRows(await db.execute(sql`
      SELECT id FROM heartbeat_runs WHERE company_id = ${companyId}::uuid
        AND (status IN ('queued', 'running') OR (finalization_version > 0 AND settled_at IS NULL))
    `)).map((r) => String(r.id));
    const runningSvcs = await db.select({ id: workspaceRuntimeServices.id }).from(workspaceRuntimeServices)
      .where(and(eq(workspaceRuntimeServices.companyId, companyId), inArray(workspaceRuntimeServices.status, ["starting", "running"])));
    const blockers: CompanyDecommissionBlocker[] = [];
    if (activeRunIds.length > 0 && !cancelInFlightRuns) {
      blockers.push({ kind: "active_runs", message: `${activeRunIds.length} active or unsettled heartbeat run(s) must finish or be cancelled`, ids: activeRunIds });
    }
    if (dryRun) {
      if (runningSvcs.length > 0) {
        blockers.push({ kind: "running_services", message: `${runningSvcs.length} active runtime service(s) will be stopped during decommission`, ids: runningSvcs.map((s) => s.id) });
      }
      const fsPreview = await cleanupCompanyFiles(db, companyId, { mode, dryRun: true, instanceRoot, env: input.env });
      return {
        receiptId: randomUUID(), companyId, companyName: company.name,
        ...(input.ephemeral !== undefined ? { ephemeral: input.ephemeral } : {}),
        mode, dryRun: true, canProceed: !blockers.some((b) => b.kind === "active_runs"), blockers,
        actor, reason: input.reason ?? null, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
        stoppedRuntimeServices: 0, disabledSchedules: 0, disabledRoutines: 0, terminatedAgents: 0, cancelledRuns: 0,
        deletedPaths: fsPreview.deletedPaths, freedBytes: fsPreview.freedBytes,
        skippedExternalPaths: fsPreview.skippedExternalPaths, permissionDeniedPaths: fsPreview.permissionDeniedPaths, residualPaths: [],
        dbPurgeSummary: { mode, ...(mode === "archive" ? { companyArchived: false } : {}), totalDeletedRows: 0 }, receiptPath: null,
      };
    }
    if (activeRunIds.length > 0 && !cancelInFlightRuns) throw new CompanyHasActiveRunsError(activeRunIds);

    const quiesce = await quiesceCompanyExecution(db, companyId, cancelInFlightRuns);
    const fsResult = await cleanupCompanyFiles(db, companyId, { mode, dryRun: false, instanceRoot, env: input.env });
    let dbPurgeSummary: CompanyDecommissionReceipt["dbPurgeSummary"];
    if (mode === "archive") {
      const now = new Date();
      await db.update(executionWorkspaces).set({ status: "archived", closedAt: now, updatedAt: now })
        .where(and(eq(executionWorkspaces.companyId, companyId), ne(executionWorkspaces.status, "archived")));
      dbPurgeSummary = { mode: "archive", companyArchived: true, totalDeletedRows: 0 };
    } else {
      const purgeRes = await db.transaction((tx) => purgeCompanyDbRowsInTx(tx, companyId));
      dbPurgeSummary = { mode: "purge", tablesDeleted: purgeRes.tablesDeleted, totalDeletedRows: purgeRes.totalDeletedRows };
    }

    const finishedAt = new Date();
    const receiptId = randomUUID();
    const baseReceipt: CompanyDecommissionReceipt = {
      receiptId, companyId, companyName: company.name,
      ...(input.ephemeral !== undefined ? { ephemeral: input.ephemeral } : {}),
      mode, dryRun: false, canProceed: true, blockers: [], actor, reason: input.reason ?? null,
      startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), ...quiesce,
      deletedPaths: fsResult.deletedPaths, freedBytes: fsResult.freedBytes,
      skippedExternalPaths: fsResult.skippedExternalPaths, permissionDeniedPaths: fsResult.permissionDeniedPaths,
      residualPaths: fsResult.residualPaths, dbPurgeSummary, receiptPath: null,
    };
    const receiptPath = await writeAtomicJsonReceipt(instanceRoot, input.env, companyId, finishedAt, baseReceipt);
    const receipt: CompanyDecommissionReceipt = { ...baseReceipt, receiptPath };
    if (mode === "archive") {
      await logActivity(db, {
        companyId, actorType: actor.actorType === "agent" ? "agent" : actor.actorType === "system" ? "system" : "user",
        actorId: actor.actorId, action: "company.decommissioned", entityType: "company", entityId: companyId,
        details: { mode, receiptId, receiptPath, reason: input.reason ?? null, freedBytes: fsResult.freedBytes, residualPaths: fsResult.residualPaths, preservedConfigPaths: fsResult.preservedConfigPaths },
      });
    } else {
      logger.info({ companyId, receiptId, receiptPath, mode, totalDeletedRows: dbPurgeSummary.totalDeletedRows, freedBytes: fsResult.freedBytes, residualPaths: fsResult.residualPaths }, "Company purged and decommissioned");
    }
    return receipt;
  } finally {
    inFlightDecommissions.delete(companyId);
  }
}
