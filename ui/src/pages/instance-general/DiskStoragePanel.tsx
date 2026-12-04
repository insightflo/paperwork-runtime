import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ARTIFACT_CLASS_BY_ID } from "@paperclipai/shared/disk-retention/artifact-registry";
import type {
  DiskPressureLevel,
  DiskStorageBreakdownReport,
  EffectiveDiskRetentionPolicy,
} from "@paperclipai/shared/types/disk-retention";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import {
  chip, cockpitInset, cockpitPanel, cockpitSectionHeader, PILL_NEUTRAL, PILL_OK, PILL_WARN,
} from "./shared";

const PILL_DANGER =
  "rounded-full border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive";
const PILL_ORANGE =
  "rounded-full border border-orange-500/40 bg-orange-500/10 px-2 py-0.5 text-xs font-medium text-orange-600 dark:text-orange-400";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function pressureLevelBadge(level: DiskPressureLevel): { label: string; pill: string; bar: string } {
  if (level === "critical") return { label: "Critical", pill: PILL_DANGER, bar: "bg-destructive" };
  if (level === "auto_sweep") return { label: "Auto-Sweep", pill: PILL_ORANGE, bar: "bg-orange-500" };
  if (level === "warning") return { label: "Warning", pill: PILL_WARN, bar: "bg-[var(--pw-amber)]" };
  return { label: "OK", pill: PILL_OK, bar: "bg-[var(--pw-lime)]" };
}

function effectivePolicyLabel(
  classId: keyof typeof ARTIFACT_CLASS_BY_ID,
  effective?: EffectiveDiskRetentionPolicy,
): string {
  const def = ARTIFACT_CLASS_BY_ID[classId];
  if (!def || def.retentionUnit === "permanent" || !def.policyField) return "Permanent";
  if (!effective) return String(def.defaultRetention);
  const val = effective[def.policyField]?.value;
  if (val === 0) return "Off";
  if (def.retentionUnit === "count") return `keep ${val}`;
  return def.retentionUnit === "hours" ? `${val}h` : `${val}d`;
}

export interface DiskStoragePanelProps {
  effective?: EffectiveDiskRetentionPolicy;
}

export function DiskStoragePanel({ effective }: DiskStoragePanelProps) {
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const storageQuery = useQuery({
    queryKey: queryKeys.instance.diskStorageBreakdown,
    queryFn: () => instanceSettingsApi.getDiskStorageBreakdown(false),
    staleTime: 60_000,
  });

  const handleRefresh = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      const fresh: DiskStorageBreakdownReport = await instanceSettingsApi.getDiskStorageBreakdown(true);
      queryClient.setQueryData(queryKeys.instance.diskStorageBreakdown, fresh);
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : "Failed to refresh disk storage breakdown.");
    } finally {
      setRefreshing(false);
    }
  };

  if (storageQuery.isLoading) {
    return (
      <section className={cn(cockpitPanel, "p-4 text-xs text-muted-foreground")} aria-live="polite">
        Scanning physical disk usage and artifact classes...
      </section>
    );
  }

  const report = storageQuery.data;
  if (storageQuery.error || !report?.filesystem) {
    return (
      <section className={cn(cockpitPanel, "p-4 text-xs text-destructive")} role="alert">
        {storageQuery.error instanceof Error ? storageQuery.error.message : "Disk storage breakdown unavailable."}
      </section>
    );
  }

  const { filesystem, thresholds, pressureLevel, classes, totalTrackedLogicalBytes, lastPressureEvent, cached } = report;
  const badge = pressureLevelBadge(pressureLevel);
  const barWidth = Math.max(2, Math.min(100, filesystem.physicalUsedPercent));

  return (
    <section className={cn(cockpitPanel, "space-y-3 p-4")} aria-label="Disk storage breakdown">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className={cockpitSectionHeader}>Physical disk usage (statfs)</h2>
          <span className={badge.pill}>{badge.label}</span>
          {cached && <span className={PILL_NEUTRAL}>Cached</span>}
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span className="font-mono text-muted-foreground">
            {filesystem.physicalUsedPercent.toFixed(1)}% · {formatBytes(filesystem.physicalUsedBytes)} /{" "}
            {formatBytes(filesystem.physicalTotalBytes)}
          </span>
          <button type="button" className={chip} disabled={refreshing} onClick={handleRefresh}>
            {refreshing ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </div>

      <div className="space-y-1.5">
        <div
          className="relative h-3 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="Physical disk usage percent"
          aria-valuenow={filesystem.physicalUsedPercent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className={cn("h-full transition-all", badge.bar)} style={{ width: `${barWidth}%` }} />
          <span
            className="absolute inset-y-0 w-px bg-[var(--pw-amber)]/80"
            style={{ left: `${thresholds.warnPercent}%` }}
            title={`Warn ${thresholds.warnPercent}%`}
          />
          <span
            className="absolute inset-y-0 w-px bg-orange-500/80"
            style={{ left: `${thresholds.autoSweepPercent}%` }}
            title={`Auto-Sweep ${thresholds.autoSweepPercent}%`}
          />
          <span
            className="absolute inset-y-0 w-px bg-destructive/90"
            style={{ left: `${thresholds.criticalPercent}%` }}
            title={`Critical ${thresholds.criticalPercent}%`}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>
            Available: <b className="font-mono text-foreground">{formatBytes(filesystem.physicalAvailableBytes)}</b> ·
            Thresholds: {thresholds.warnPercent}% / {thresholds.autoSweepPercent}% / {thresholds.criticalPercent}%
          </span>
          <span className="font-mono">Tracked walk total: {formatBytes(totalTrackedLogicalBytes)}</span>
        </div>
      </div>

      <p className={cn(cockpitInset, "px-2.5 py-1.5 text-[11px] text-muted-foreground")}>
        Physical filesystem usage (<code>statfs</code>) reflects non-root block volume capacity; per-artifact-class walk
        totals sum logical file sizes inside managed directories and may differ from physical disk blocks.
      </p>

      {lastPressureEvent && (
        <div role="status" className={cn(cockpitInset, "flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-xs")}>
          <span>
            Last pressure event: <b>{lastPressureEvent.action}</b> at{" "}
            <span className="font-mono">{lastPressureEvent.usedPercent.toFixed(1)}%</span>
            {typeof lastPressureEvent.reclaimedFilesystemBytes === "number" &&
              ` (reclaimed ${formatBytes(lastPressureEvent.reclaimedFilesystemBytes)})`}
          </span>
          <span className="font-mono text-[11px] text-muted-foreground">{lastPressureEvent.occurredAt}</span>
        </div>
      )}

      {refreshError && (
        <div role="alert" className="rounded-[10px] border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {refreshError}
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-border text-[11px] text-muted-foreground">
            <tr>
              <th className="py-1 pr-2">Class</th>
              <th className="py-1 pr-2">Kind</th>
              <th className="py-1 pr-2">Reproducible</th>
              <th className="py-1 pr-2">Files</th>
              <th className="py-1 pr-2">Size</th>
              <th className="py-1 pr-2">Policy</th>
              <th className="py-1">Status</th>
            </tr>
          </thead>
          <tbody>
            {classes.map((item) => (
              <tr key={item.classId} className="border-b border-border/50">
                <td className="py-1.5 pr-2 font-medium">{item.label}</td>
                <td className="py-1.5 pr-2">
                  <span className={PILL_NEUTRAL}>{item.kind}</span>
                </td>
                <td className="py-1.5 pr-2">{item.reproducible ? "Yes" : "No"}</td>
                <td className="py-1.5 pr-2 font-mono">{item.fileCount.toLocaleString()}</td>
                <td className="py-1.5 pr-2 font-mono" title={`Allocated: ${formatBytes(item.allocatedBytes)}`}>
                  {formatBytes(item.logicalBytes)}
                </td>
                <td className="py-1.5 pr-2 font-mono">{effectivePolicyLabel(item.classId, effective)}</td>
                <td className="py-1.5">
                  <div className="flex flex-wrap gap-1">
                    {item.truncated && <span className={PILL_WARN}>Truncated</span>}
                    {item.permissionDeniedCount > 0 && (
                      <span className={PILL_WARN}>EACCES {item.permissionDeniedCount}</span>
                    )}
                    {!item.truncated && item.permissionDeniedCount === 0 && (
                      <span className="text-[11px] text-muted-foreground">Complete</span>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
