/**
 * Snapshot payload resolution and worker normalization for DgateMonitorPanel.
 * Extracted from DgateMonitorPanel.tsx (Wave B-5A); behaviour is unchanged.
 */
import type {
  ControlPlaneEvent,
  ControlPlaneProviderBreakdown,
  ControlPlaneRunHarnessSummary,
  ControlPlaneSnapshot,
  DgateDashboardBridgeResponse,
} from "@/api/dashboard";
import {
  asStr,
  computeWorkerDurationSec,
  isWorkerActive,
  isWorkerFailed,
  isWorkerQueued,
  roleBadgeText,
} from "./dgateMonitorFormat";

export type DgateMonitorResponse = DgateDashboardBridgeResponse & {
  stale?: boolean;
  reason?: string | null;
};

export interface NormalizedWorker {
  key: string;
  agentId: string | null;
  name: string;
  role: string;
  adapter: string;
  model: string;
  status: string;
  durationSec: number | null;
  activity: string;
  issueIdentifier: string;
}

export function resolvePayload(dgate?: DgateMonitorResponse | null): {
  summary: ControlPlaneSnapshot["summary"] | null;
  workersRaw: Array<Record<string, unknown>>;
  gatesRaw: ControlPlaneSnapshot["gates"] | null;
  outcomesRaw: Record<string, unknown>;
  eventsRaw: ControlPlaneEvent[];
  adaptersRaw: ControlPlaneProviderBreakdown[];
  runHarness: ControlPlaneRunHarnessSummary | null;
  timestamp: string | null;
  scope: string;
  dbLive: boolean;
  snap: ControlPlaneSnapshot | null;
} {
  const snap = dgate?.snapshot ?? null;
  const summary = dgate?.summary ?? snap?.summary ?? null;
  const workersRaw: Array<Record<string, unknown>> = Array.isArray(dgate?.workers)
    ? (dgate.workers as Array<Record<string, unknown>>)
    : Array.isArray(snap?.workers)
      ? snap.workers
      : [];
  const gatesRaw = dgate?.gates ?? snap?.gates ?? null;
  const outcomesRaw = ((dgate?.outcomes ?? snap?.outcomes ?? {}) as Record<string, unknown>);
  const eventsRaw: ControlPlaneEvent[] = Array.isArray(dgate?.recentEvents)
    ? dgate.recentEvents
    : Array.isArray(snap?.recentEvents)
      ? snap.recentEvents
      : Array.isArray(snap?.recent_events)
        ? (snap.recent_events as ControlPlaneEvent[])
        : [];
  const adaptersRaw: ControlPlaneProviderBreakdown[] = Array.isArray(dgate?.adapters)
    ? dgate.adapters
    : Array.isArray(snap?.adapters)
      ? snap.adapters
      : Array.isArray(snap?.providers)
        ? (snap.providers as ControlPlaneProviderBreakdown[])
        : [];
  const timestamp = dgate?.timestamp ?? snap?.timestamp ?? dgate?.fetchedAt ?? null;
  const runHarness = dgate?.runHarness ?? snap?.runHarness ?? null;
  const scope = snap?.scope || (dgate?.source === "paperwork_internal" ? "paperwork-internal" : "paperwork-internal");
  const dbLive = dgate?.connected === true ? true : snap?.db_live !== false;

  return {
    summary,
    workersRaw,
    gatesRaw,
    outcomesRaw,
    eventsRaw,
    adaptersRaw,
    runHarness,
    timestamp,
    scope,
    dbLive,
    snap,
  };
}

export function normalizeWorkers(
  workersRaw: Array<Record<string, unknown>>,
  snap: ControlPlaneSnapshot | null,
): NormalizedWorker[] {
  const rawList: Array<{ entry: Record<string, unknown>; fallbackRole?: string }> = [];
  for (const item of workersRaw) {
    if (item && typeof item === "object") rawList.push({ entry: item });
  }
  if (snap?.lead && typeof snap.lead === "object") {
    rawList.push({ entry: snap.lead, fallbackRole: "LEAD" });
  }
  if (Array.isArray(snap?.verifiers)) {
    for (const item of snap.verifiers) {
      if (item && typeof item === "object") rawList.push({ entry: item, fallbackRole: "VERIFIER" });
    }
  }
  if (Array.isArray(snap?.advisors)) {
    for (const item of snap.advisors) {
      if (item && typeof item === "object") rawList.push({ entry: item, fallbackRole: "ADVISOR" });
    }
  }

  const seen = new Set<string>();
  const normalized: NormalizedWorker[] = [];

  for (let idx = 0; idx < rawList.length; idx += 1) {
    const { entry, fallbackRole } = rawList[idx]!;
    const agentId = asStr(entry.agentId ?? entry.agent_id, "") || null;
    const runId = asStr(entry.runId ?? entry.run_id, "");
    const fallbackId = asStr(entry.id, "");
    const name = asStr(entry.agentName ?? entry.agent_name ?? entry.name ?? entry.label ?? fallbackId, "unnamed");
    const dedupeKey = runId || agentId || fallbackId || `${name}-${idx}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const status = asStr(entry.status, "idle");
    const adapter = asStr(entry.adapterType ?? entry.adapter_type ?? entry.adapter ?? entry.cli ?? entry.tool, "");
    const model = asStr(entry.model, "");
    const issueIdentifier = asStr(entry.issueIdentifier ?? entry.issue_identifier, "");
    const issueTitle = asStr(entry.issueTitle ?? entry.issue_title, "");
    const rawActivity = asStr(
      entry.contextLabel ?? entry.activity ?? entry.preview ?? entry.last_line ?? issueTitle,
      "",
    );

    normalized.push({
      key: dedupeKey,
      agentId: agentId ?? (fallbackId && fallbackId !== runId ? fallbackId : null),
      name,
      role: roleBadgeText(entry, fallbackRole),
      adapter,
      model,
      status,
      durationSec: computeWorkerDurationSec(entry),
      activity: rawActivity,
      issueIdentifier,
    });
  }

  return normalized.sort((a, b) => {
    const rank = (s: string) => (isWorkerActive(s) ? 0 : isWorkerQueued(s) ? 1 : isWorkerFailed(s) ? 2 : 3);
    return rank(a.status) - rank(b.status);
  });
}
