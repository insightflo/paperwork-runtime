/**
 * Gate, outcome, and adapter normalization for DgateMonitorPanel.
 * Extracted from DgateMonitorPanel.tsx (Wave B-5A); behaviour is unchanged.
 */
import type {
  ControlPlaneGateItem,
  ControlPlaneGates,
  ControlPlaneProviderBreakdown,
  ControlPlaneSnapshot,
} from "@/api/dashboard";
import type { NormalizedWorker } from "./dgateMonitorData";
import {
  asNum,
  asStr,
  isWorkerActive,
  isWorkerFailed,
  isWorkerQueued,
} from "./dgateMonitorFormat";

export interface NormalizedGates {
  pendingApprovals: number;
  ownerDecisions: number;
  worktreeProposals: number;
  budgetIncidents: number;
  totalPending: number;
  topTitles: {
    approvals?: string;
    ownerDecisions?: string;
    worktreeProposals?: string;
    budgetIncidents?: string;
  };
}

export function gateCountFromField(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  return asNum(value, 0);
}

export function firstGateTitle(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const first = value[0];
  if (!first || typeof first !== "object") return undefined;
  const title = asStr((first as Record<string, unknown>).title ?? (first as Record<string, unknown>).label, "").trim();
  return title || undefined;
}

export function normalizeGates(
  gatesRaw: ControlPlaneSnapshot["gates"] | null,
  summary: ControlPlaneSnapshot["summary"] | null,
  snap: ControlPlaneSnapshot | null,
): NormalizedGates {
  let pendingApprovals = asNum(summary?.pendingApprovals, 0);
  let ownerDecisions = asNum(summary?.pendingDecisions, 0);
  let worktreeProposals = asNum(summary?.pendingWorktreeProposals, 0);
  let budgetIncidents = asNum(summary?.openBudgetIncidents, 0);
  const topTitles: NormalizedGates["topTitles"] = {};

  if (gatesRaw && !Array.isArray(gatesRaw) && typeof gatesRaw === "object") {
    const g = gatesRaw as ControlPlaneGates;
    pendingApprovals = Math.max(
      pendingApprovals,
      gateCountFromField(g.approvals ?? g.pendingApprovals ?? g.pending_approvals),
    );
    ownerDecisions = Math.max(
      ownerDecisions,
      gateCountFromField(g.operatorDecisions ?? g.ownerDecisions ?? g.owner_decisions ?? g.decisions ?? g.humanOperator),
    );
    worktreeProposals = Math.max(
      worktreeProposals,
      gateCountFromField(g.worktreeProposals ?? g.worktree_proposals ?? g.proposals),
    );
    budgetIncidents = Math.max(
      budgetIncidents,
      gateCountFromField(g.budgetIncidents ?? g.budget_incidents ?? g.budget),
    );

    topTitles.approvals = firstGateTitle(g.approvals);
    topTitles.ownerDecisions = firstGateTitle(g.operatorDecisions);
    topTitles.worktreeProposals = firstGateTitle(g.worktreeProposals);
    topTitles.budgetIncidents = firstGateTitle(g.budgetIncidents);
  } else if (Array.isArray(gatesRaw)) {
    for (const item of gatesRaw as ControlPlaneGateItem[]) {
      const k = asStr(item.key ?? item.kind ?? item.label, "").toLowerCase();
      const count = asNum(item.count ?? item.pending, 1);
      if (k.includes("approval")) pendingApprovals += count;
      else if (k.includes("owner") || k.includes("decision") || k.includes("operator") || k.includes("human")) {
        ownerDecisions += count;
      } else if (k.includes("worktree") || k.includes("proposal")) worktreeProposals += count;
      else if (k.includes("budget") || k.includes("cost") || k.includes("incident")) budgetIncidents += count;
    }
  } else if (Array.isArray(snap?.active_gates)) {
    for (const item of snap.active_gates) {
      const k = asStr(item.key ?? item.kind ?? item.gate ?? item.name, "").toLowerCase();
      const count = asNum(item.count ?? item.pending, 1);
      const st = asStr(item.status ?? item.state, "").toLowerCase();
      if (st === "pass" || st === "passed" || st === "cleared") continue;
      if (k.includes("approval")) pendingApprovals += count;
      else if (k.includes("owner") || k.includes("decision") || k.includes("operator")) ownerDecisions += count;
      else if (k.includes("worktree") || k.includes("proposal")) worktreeProposals += count;
      else if (k.includes("budget") || k.includes("incident")) budgetIncidents += count;
    }
  }

  const computedTotal = pendingApprovals + ownerDecisions + worktreeProposals + budgetIncidents;
  const declaredTotal =
    gatesRaw && !Array.isArray(gatesRaw) && typeof gatesRaw === "object"
      ? asNum((gatesRaw as ControlPlaneGates).totalPending ?? (gatesRaw as ControlPlaneGates).total_pending, computedTotal)
      : asNum(summary?.pendingGates, computedTotal);

  return {
    pendingApprovals,
    ownerDecisions,
    worktreeProposals,
    budgetIncidents,
    totalPending: Math.max(computedTotal, declaredTotal),
    topTitles,
  };
}

export interface NormalizedOutcomes {
  succeeded: number;
  failed: number;
  running: number;
  queued: number;
  total: number;
  successRate: number | null;
}

export function normalizeOutcomes(
  raw: Record<string, unknown>,
  summary: ControlPlaneSnapshot["summary"] | null,
  workers: NormalizedWorker[],
): NormalizedOutcomes {
  const succeeded = asNum(raw.succeeded ?? raw.pass ?? summary?.succeededRuns24h, 0);
  const failed =
    asNum(raw.failed ?? raw.fail ?? summary?.failedRuns24h, 0) +
    asNum(raw.timedOut ?? raw.timed_out, 0);
  const running = asNum(
    raw.running ?? raw.active,
    workers.filter((w) => isWorkerActive(w.status)).length,
  );
  const queued = asNum(
    raw.queued ?? raw.waiting_human ?? raw.rework,
    workers.filter((w) => isWorkerQueued(w.status)).length,
  );
  const total = Math.max(asNum(raw.total, 0), succeeded + failed + running + queued);
  const completed = succeeded + failed;

  const summaryRate = summary?.passRatePct ?? summary?.successRate24h;
  const successRate =
    completed > 0
      ? typeof summaryRate === "number" && Number.isFinite(summaryRate)
        ? Math.max(0, Math.min(100, Math.round(summaryRate <= 1 && summaryRate > 0 ? summaryRate * 100 : summaryRate)))
        : Math.round((succeeded / completed) * 100)
      : typeof summaryRate === "number" && Number.isFinite(summaryRate) && total > 0
        ? Math.max(0, Math.min(100, Math.round(summaryRate)))
        : null;

  return { succeeded, failed, running, queued, total, successRate };
}

export interface NormalizedAdapterRow {
  key: string;
  label: string;
  model: string;
  runs: number;
  succeeded: number;
  failed: number;
  running: number;
  sharePct: number;
}

export function normalizeAdapters(
  adaptersRaw: ControlPlaneProviderBreakdown[],
  outcomesRaw: Record<string, unknown>,
  workers: NormalizedWorker[],
): NormalizedAdapterRow[] {
  if (adaptersRaw.length > 0) {
    const rawRows = adaptersRaw.map((item, idx) => {
      const label = asStr(item.adapterType ?? item.adapter_type ?? item.adapter ?? item.provider ?? item.name, `adapter-${idx + 1}`);
      const model = asStr(item.model, "");
      const runs = asNum(item.runs ?? item.count ?? item.total, 0);
      const succeeded = asNum(item.succeeded ?? item.pass, 0);
      const failed = asNum(item.failed ?? item.fail, 0);
      const running = asNum(item.running ?? item.active, 0);
      const explicitShare = item.sharePct ?? item.share_pct;
      return {
        key: `${label}:${model}:${idx}`,
        label,
        model,
        runs: Math.max(runs, succeeded + failed + running),
        succeeded,
        failed,
        running,
        explicitShare: typeof explicitShare === "number" && Number.isFinite(explicitShare) ? explicitShare : null,
      };
    });

    const sumRuns = rawRows.reduce((acc, row) => acc + row.runs, 0);
    return rawRows
      .map((row) => ({
        key: row.key,
        label: row.label,
        model: row.model,
        runs: row.runs,
        succeeded: row.succeeded,
        failed: row.failed,
        running: row.running,
        sharePct:
          row.explicitShare !== null
            ? Math.max(0, Math.min(100, Math.round(row.explicitShare)))
            : sumRuns > 0
              ? Math.round((row.runs / sumRuns) * 100)
              : 0,
      }))
      .sort((a, b) => b.runs - a.runs);
  }

  // Wave 1 outcomes.byAdapter / outcomes.byProvider map
  const byAdapter = outcomesRaw.byAdapter;
  if (byAdapter && typeof byAdapter === "object" && !Array.isArray(byAdapter)) {
    const entries = Object.entries(byAdapter as Record<string, unknown>)
      .map(([label, count]) => ({ label, runs: asNum(count, 0) }))
      .filter((e) => e.runs > 0);
    if (entries.length > 0) {
      const sumRuns = entries.reduce((acc, e) => acc + e.runs, 0);
      return entries
        .map((e, idx) => ({
          key: `adapter-${e.label}-${idx}`,
          label: e.label,
          model: "",
          runs: e.runs,
          succeeded: 0,
          failed: 0,
          running: 0,
          sharePct: sumRuns > 0 ? Math.round((e.runs / sumRuns) * 100) : 0,
        }))
        .sort((a, b) => b.runs - a.runs);
    }
  }

  // Derive per-adapter breakdown from workers when explicit provider list is empty
  const grouped = new Map<string, { label: string; model: string; runs: number; succeeded: number; failed: number; running: number }>();
  for (const w of workers) {
    const label = w.adapter || "paperwork_agent";
    const existing = grouped.get(label) ?? { label, model: w.model, runs: 0, succeeded: 0, failed: 0, running: 0 };
    existing.runs += 1;
    if (!existing.model && w.model) existing.model = w.model;
    if (isWorkerActive(w.status)) existing.running += 1;
    else if (isWorkerFailed(w.status)) existing.failed += 1;
    else if (w.status.toLowerCase() === "succeeded" || w.status.toLowerCase() === "completed") existing.succeeded += 1;
    grouped.set(label, existing);
  }

  const total = workers.length;
  return Array.from(grouped.values())
    .map((row, idx) => ({
      key: `${row.label}-${idx}`,
      label: row.label,
      model: row.model,
      runs: row.runs,
      succeeded: row.succeeded,
      failed: row.failed,
      running: row.running,
      sharePct: total > 0 ? Math.round((row.runs / total) * 100) : 0,
    }))
    .sort((a, b) => b.runs - a.runs);
}
