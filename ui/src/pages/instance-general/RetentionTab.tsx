import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  DiskRetentionRunReport,
  DiskRetentionValueSource,
  PatchInstanceDiskRetentionSettings,
  ResolvedRetentionField,
} from "@paperclipai/shared/types/disk-retention";
import { DISK_RETENTION_BOUNDS } from "@paperclipai/shared/validators/disk-retention";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { Input } from "@/components/ui/input";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { DiskPressureThresholdsCard } from "./DiskPressureThresholdsCard";
import { DiskStoragePanel } from "./DiskStoragePanel";
import {
  chip, chipDanger, chipPrimary, cockpitInset, cockpitPanel,
  cockpitSectionHeader, INPUT, PILL_NEUTRAL, PILL_OK, PILL_WARN,
} from "./shared";

type NumericFieldKey = keyof typeof DISK_RETENTION_BOUNDS;
const POLICY_META: ReadonlyArray<{ key: NumericFieldKey; label: string; unit: string; desc: string }> = [
  { key: "sessionLogRetentionDays", label: "CLI Session Logs", unit: "d", desc: "Managed .codex / .pi session .jsonl logs" },
  { key: "runLogRetentionDays", label: "Run Logs", unit: "d", desc: "Settled heartbeat run .ndjson / .ndjson.gz files" },
  { key: "serviceLogRetentionDays", label: "Service Logs", unit: "d", desc: "Rotated server.log archive segments" },
  { key: "serviceLogMaxMb", label: "Service Log Cap", unit: "MB", desc: "Max size per active server.log before rotation" },
  { key: "workCloneRetentionHours", label: "Work Clones", unit: "h", desc: "Closed isolated git worktrees & orphan clones" },
  { key: "producedWorkMediaRetentionDays", label: "Produced Work Media", unit: "d", desc: "Expired mission attempts/ & binary media" },
  { key: "imagegenCacheRetentionHours", label: "Imagegen Cache", unit: "h", desc: "Reproducible imagegen intermediate cache" },
  { key: "agentWorkspaceRetentionDays", label: "Agent Workspaces", unit: "d", desc: "Orphaned or archived company agent sandboxes" },
  { key: "buildScratchRetentionDays", label: "Build Scratch", unit: "d", desc: "Managed build & adapter scratch directories" },
  { key: "dbDumpKeep", label: "DB Dumps", unit: "keep", desc: "Newest valid daily SQL dumps to retain" },
];

export function formatRetentionBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function sourceBadgeLabel(source: DiskRetentionValueSource, envKey: string | null): { text: string; pill: string } {
  if (source === "db") return { text: "DB", pill: PILL_OK };
  if (source === "default") return { text: "Default", pill: PILL_NEUTRAL };
  if (source === "env_paperwork") return { text: `ENV: ${envKey ?? "PAPERWORK_*"}`, pill: PILL_WARN };
  return { text: `ENV: ${envKey ?? "PAPERCLIP_*"}`, pill: PILL_WARN };
}

function summarizeVal(field: ResolvedRetentionField<number>, unit: string): string {
  if (field.value === 0) return "Off";
  if (unit === "keep") return `keep ${field.value}`;
  return unit === "MB" ? `${field.value}MB` : `${field.value}${unit}`;
}

export function RetentionTab() {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Partial<Record<NumericFieldKey, string>>>({});
  const [enabledDraft, setEnabledDraft] = useState<boolean | undefined>(undefined);
  const [sharedCliDraft, setSharedCliDraft] = useState<boolean | undefined>(undefined);
  const [confirmLive, setConfirmLive] = useState(false);
  const [previewReport, setPreviewReport] = useState<DiskRetentionRunReport | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: queryKeys.instance.diskRetention,
    queryFn: () => instanceSettingsApi.getDiskRetention(),
  });

  useEffect(() => {
    const eff = statusQuery.data?.effective;
    if (!eff) return;
    setDraft(Object.fromEntries(POLICY_META.map(({ key }) => [key, String(eff[key].dbOverride ?? eff[key].value)])));
    setEnabledDraft(eff.enabled.dbOverride ?? eff.enabled.value);
    setSharedCliDraft(eff.includeSharedCliSessions.dbOverride ?? eff.includeSharedCliSessions.value);
  }, [statusQuery.data?.effective]);

  const invalidateDiskQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.instance.diskRetention }),
      queryClient.invalidateQueries({ queryKey: queryKeys.instance.diskStorageBreakdown }),
    ]);
  };

  const patchMutation = useMutation({
    mutationFn: (patch: PatchInstanceDiskRetentionSettings) => instanceSettingsApi.updateDiskRetention(patch),
    onSuccess: async () => {
      setActionError(null);
      await invalidateDiskQueries();
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : "Failed to save retention policy."),
  });

  const runMutation = useMutation({
    mutationFn: (dryRun: boolean) => instanceSettingsApi.runDiskRetention({ dryRun }),
    onSuccess: async (report) => {
      setActionError(null);
      setConfirmLive(false);
      setPreviewReport(report);
      await invalidateDiskQueries();
    },
    onError: (err) => {
      setConfirmLive(false);
      setActionError(err instanceof Error ? err.message : "Failed to run disk retention sweep.");
    },
  });

  if (statusQuery.isLoading) {
    return <div aria-live="polite" className="text-sm text-muted-foreground">Loading disk retention policy...</div>;
  }
  if (statusQuery.error || !statusQuery.data) {
    return (
      <div role="alert" className="text-sm text-destructive">
        {statusQuery.error instanceof Error ? statusQuery.error.message : "Failed to load disk retention policy."}
      </div>
    );
  }

  const { effective, lastRun, inFlight } = statusQuery.data;
  const activeReport = previewReport ?? lastRun;
  const schedulerOn = enabledDraft ?? effective.enabled.value;
  const includeShared = sharedCliDraft ?? effective.includeSharedCliSessions.value;

  const saveAll = () => {
    const patch: PatchInstanceDiskRetentionSettings = { enabled: schedulerOn, includeSharedCliSessions: includeShared };
    for (const { key } of POLICY_META) {
      const parsed = Number((draft[key] ?? "").trim());
      const { min, max } = DISK_RETENTION_BOUNDS[key];
      if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        setActionError(`${key} must be an integer between ${min} and ${max}.`);
        return;
      }
      patch[key] = parsed;
    }
    patchMutation.mutate(patch);
  };

  return (
    <div role="tabpanel" id="panel-retention" aria-labelledby="tab-retention" tabIndex={0} className="space-y-3">
      <div className={cn("cockpit-strip h-8 w-full gap-0 overflow-hidden", cockpitPanel)} role="group" aria-label="Retention summary">
        <div className="cockpit-cell min-w-0 flex-1 justify-center">
          <span className="truncate uppercase tracking-wide">Scheduler</span>
          <b className={cn("ml-1", effective.enabled.value && "text-[var(--pw-lime)]")}>{effective.enabled.value ? "On" : "Off"}</b>
        </div>
        {POLICY_META.slice(0, 5).map(({ key, label, unit }) => (
          <div key={key} className="cockpit-cell min-w-0 flex-1 justify-center">
            <span className="truncate uppercase tracking-wide">{label.split(" ")[0]}</span>
            <b className="ml-1 font-mono">{summarizeVal(effective[key], unit)}</b>
          </div>
        ))}
      </div>

      {actionError && (
        <div role="alert" className="rounded-[10px] border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{actionError}</div>
      )}

      <DiskStoragePanel effective={effective} />

      <DiskPressureThresholdsCard
        effective={effective}
        isPending={patchMutation.isPending}
        onSave={(patch) => patchMutation.mutate(patch)}
        onResetField={(key) => patchMutation.mutate({ [key]: null })}
      />

      <section className={cn(cockpitPanel, "space-y-3 p-4")}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className={cockpitSectionHeader}>Disk retention policy</h2>
            <p className="mt-1 text-xs text-muted-foreground">Precedence: DB override &gt; PAPERWORK_* env &gt; legacy env &gt; default. 0 = 비활성화 (삭제 안 함).</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <label className={cn(cockpitInset, "flex items-center gap-2 px-2.5 py-1 text-xs")}>
              <input type="checkbox" aria-label="Enable daily retention scheduler" checked={schedulerOn} onChange={(e) => setEnabledDraft(e.target.checked)} />
              <span>Daily scheduler</span>
            </label>
            <label className={cn(cockpitInset, "flex items-center gap-2 px-2.5 py-1 text-xs")} title="Off by default: never touch personal ~/.codex or ~/.pi/agent sessions">
              <input type="checkbox" aria-label="Include shared personal CLI sessions" checked={includeShared} onChange={(e) => setSharedCliDraft(e.target.checked)} />
              <span>Include shared CLI sessions</span>
              <span className={sourceBadgeLabel(effective.includeSharedCliSessions.source, effective.includeSharedCliSessions.envKey).pill}>
                {sourceBadgeLabel(effective.includeSharedCliSessions.source, effective.includeSharedCliSessions.envKey).text}
              </span>
            </label>
          </div>
        </div>

        <div className="space-y-2">
          {POLICY_META.map(({ key, label, unit, desc }) => {
            const field: ResolvedRetentionField<number> = effective[key];
            const badge = sourceBadgeLabel(field.source, field.envKey);
            const { min, max } = DISK_RETENTION_BOUNDS[key];
            return (
              <div key={key} className={cn(cockpitInset, "grid items-center gap-2 p-2.5 md:grid-cols-[1.5fr_auto_110px_auto]")}>
                <div>
                  <div className="flex items-center gap-2 text-xs font-medium">
                    <span>{label}</span>
                    <span className={badge.pill}>{badge.text}</span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">{desc} (0 = 비활성화 · default {field.defaultValue}{unit})</p>
                </div>
                <div className="text-right text-[11px] text-muted-foreground font-mono">
                  Eff: <b className="text-foreground">{summarizeVal(field, unit)}</b>
                  {field.envValue !== null && <span className="ml-2">Env: {field.envValue}</span>}
                </div>
                <Input aria-label={label} type="number" min={min} max={max} value={draft[key] ?? String(field.value)}
                  className={cn(INPUT, "font-mono text-right")} onChange={(e) => setDraft((prev) => ({ ...prev, [key]: e.target.value }))} />
                <button type="button" className={chip} disabled={patchMutation.isPending || field.dbOverride === null}
                  onClick={() => patchMutation.mutate({ [key]: null })}>
                  기본값 복귀
                </button>
              </div>
            );
          })}
        </div>

        <div className={cn(cockpitInset, "p-2.5 text-[11px] leading-5 text-muted-foreground")}>
          <b>Permanent preservation:</b> <code>content.json</code>, final deliverables, and source/citation files are permanently preserved.{" "}
          <b>Out of scope:</b> <code>heartbeat_runs</code> 90-day DB archive requires separate CEO approval.
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={chipPrimary} disabled={patchMutation.isPending} onClick={saveAll}>Save policy</button>
          <button type="button" className={chip} disabled={runMutation.isPending || inFlight} onClick={() => runMutation.mutate(true)}>Dry Run Preview</button>
          {!confirmLive ? (
            <button type="button" className={chipDanger} disabled={runMutation.isPending || inFlight} onClick={() => setConfirmLive(true)}>Run Live Cleanup</button>
          ) : (
            <span className="flex items-center gap-1.5">
              <button type="button" className={chipDanger} disabled={runMutation.isPending || inFlight} onClick={() => runMutation.mutate(false)}>Confirm Live Cleanup</button>
              <button type="button" className={chip} disabled={runMutation.isPending} onClick={() => setConfirmLive(false)}>Cancel</button>
            </span>
          )}
        </div>
      </section>

      {activeReport && (
        <section className={cn(cockpitPanel, "space-y-2 p-4")}>
          <div className="flex items-center justify-between text-xs">
            <h3 className={cockpitSectionHeader}>{activeReport.dryRun ? "Dry Run Preview" : "Last Live Run"}</h3>
            <span className="font-mono text-muted-foreground">
              {activeReport.totals.candidateFiles} candidates · {activeReport.totals.deletedFiles} deleted · {formatRetentionBytes(activeReport.totals.freedBytes)}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border text-[11px] text-muted-foreground">
                <tr><th className="py-1 pr-2">Policy</th><th className="py-1 pr-2">Candidates</th><th className="py-1 pr-2">{activeReport.dryRun ? "Would Delete" : "Deleted"}</th><th className="py-1 pr-2">{activeReport.dryRun ? "Would Free" : "Freed"}</th><th className="py-1 pr-2">Protected Skipped</th><th className="py-1">Errors</th></tr>
              </thead>
              <tbody>
                {activeReport.policies.map((row) => (
                  <tr key={row.policy} className="border-b border-border/50 font-mono">
                    <td className="py-1 pr-2 font-sans">{row.policy}{row.skippedReason ? ` (${row.skippedReason})` : ""}</td>
                    <td className="py-1 pr-2">{row.candidateFiles}</td>
                    <td className="py-1 pr-2">{row.dryRun ? row.candidateFiles : row.deletedFiles}</td>
                    <td className="py-1 pr-2">{formatRetentionBytes(row.freedBytes)}</td>
                    <td className="py-1 pr-2">{row.skippedProtected}</td>
                    <td className="py-1">
                      {row.errors.length}
                      {(row.permissionDeniedCount ?? 0) > 0 && (
                        <span className={cn(PILL_WARN, "ml-1.5 font-sans")}>EACCES {row.permissionDeniedCount}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
