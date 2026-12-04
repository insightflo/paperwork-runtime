import { useEffect, useState } from "react";
import type {
  DiskRetentionValueSource,
  EffectiveDiskRetentionPolicy,
  PatchInstanceDiskRetentionSettings,
  ResolvedRetentionField,
} from "@paperclipai/shared/types/disk-retention";
import {
  DISK_PRESSURE_BOUNDS,
  validateDiskPressureThresholdOrder,
} from "@paperclipai/shared/validators/disk-retention";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  chip, chipPrimary, cockpitInset, cockpitPanel, cockpitSectionHeader, INPUT, PILL_NEUTRAL, PILL_OK, PILL_WARN,
} from "./shared";

type PressureKey = keyof typeof DISK_PRESSURE_BOUNDS;

const THRESHOLD_FIELDS: ReadonlyArray<{ key: PressureKey; label: string; unit: string }> = [
  { key: "diskPressureWarnPercent", label: "Warn %", unit: "%" },
  { key: "diskPressureAutoSweepPercent", label: "Auto-Sweep %", unit: "%" },
  { key: "diskPressureCriticalPercent", label: "Critical %", unit: "%" },
  { key: "pressureCooldownMinutes", label: "Cooldown (min)", unit: "m" },
];

function badgeForSource(source: DiskRetentionValueSource, envKey: string | null): { text: string; pill: string } {
  if (source === "db") return { text: "DB", pill: PILL_OK };
  if (source === "default") return { text: "Default", pill: PILL_NEUTRAL };
  return { text: envKey ? `ENV: ${envKey}` : "ENV", pill: PILL_WARN };
}

export interface DiskPressureThresholdsCardProps {
  effective: EffectiveDiskRetentionPolicy;
  isPending: boolean;
  onSave: (patch: PatchInstanceDiskRetentionSettings) => void;
  onResetField: (key: keyof PatchInstanceDiskRetentionSettings) => void;
}

const buildDraft = (eff: EffectiveDiskRetentionPolicy): Record<PressureKey, string> => ({
  diskPressureWarnPercent: String(eff.diskPressureWarnPercent.dbOverride ?? eff.diskPressureWarnPercent.value),
  diskPressureAutoSweepPercent: String(eff.diskPressureAutoSweepPercent.dbOverride ?? eff.diskPressureAutoSweepPercent.value),
  diskPressureCriticalPercent: String(eff.diskPressureCriticalPercent.dbOverride ?? eff.diskPressureCriticalPercent.value),
  pressureCooldownMinutes: String(eff.pressureCooldownMinutes.dbOverride ?? eff.pressureCooldownMinutes.value),
});

export function DiskPressureThresholdsCard({ effective, isPending, onSave, onResetField }: DiskPressureThresholdsCardProps) {
  const [monitorDraft, setMonitorDraft] = useState<boolean>(effective.pressureMonitorEnabled.value);
  const [draft, setDraft] = useState<Record<PressureKey, string>>(() => buildDraft(effective));

  useEffect(() => {
    setMonitorDraft(effective.pressureMonitorEnabled.dbOverride ?? effective.pressureMonitorEnabled.value);
    setDraft(buildDraft(effective));
  }, [effective]);

  const parsedValues: Record<PressureKey, number> = {
    diskPressureWarnPercent: Number(draft.diskPressureWarnPercent.trim()),
    diskPressureAutoSweepPercent: Number(draft.diskPressureAutoSweepPercent.trim()),
    diskPressureCriticalPercent: Number(draft.diskPressureCriticalPercent.trim()),
    pressureCooldownMinutes: Number(draft.pressureCooldownMinutes.trim()),
  };

  let validationError: string | null = null;
  for (const { key, label } of THRESHOLD_FIELDS) {
    const val = parsedValues[key];
    const { min, max } = DISK_PRESSURE_BOUNDS[key];
    if (!Number.isInteger(val) || val < min || val > max) {
      validationError = `${label} must be an integer between ${min} and ${max}.`;
      break;
    }
  }
  if (!validationError) {
    validationError = validateDiskPressureThresholdOrder({
      warn: parsedValues.diskPressureWarnPercent,
      autoSweep: parsedValues.diskPressureAutoSweepPercent,
      critical: parsedValues.diskPressureCriticalPercent,
    });
  }

  const handleSave = () => {
    if (validationError) return;
    onSave({
      pressureMonitorEnabled: monitorDraft,
      diskPressureWarnPercent: parsedValues.diskPressureWarnPercent,
      diskPressureAutoSweepPercent: parsedValues.diskPressureAutoSweepPercent,
      diskPressureCriticalPercent: parsedValues.diskPressureCriticalPercent,
      pressureCooldownMinutes: parsedValues.pressureCooldownMinutes,
    });
  };

  return (
    <section className={cn(cockpitPanel, "space-y-3 p-4")} aria-label="Disk pressure thresholds">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className={cockpitSectionHeader}>Disk pressure thresholds</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Requires strict ordering: Warn % &lt; Auto-Sweep % &lt; Critical % (2% hysteresis + cooldown).
          </p>
        </div>
        <label className={cn(cockpitInset, "flex items-center gap-2 px-2.5 py-1 text-xs")}>
          <input
            type="checkbox"
            aria-label="Enable disk pressure monitor"
            checked={monitorDraft}
            onChange={(e) => setMonitorDraft(e.target.checked)}
          />
          <span>Pressure monitor</span>
        </label>
      </div>

      {validationError && (
        <div role="alert" className="rounded-[10px] border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {validationError}
        </div>
      )}

      <div className="grid gap-2 sm:grid-cols-2">
        {THRESHOLD_FIELDS.map(({ key, label, unit }) => {
          const field: ResolvedRetentionField<number> = effective[key];
          const badge = badgeForSource(field.source, field.envKey);
          const { min, max } = DISK_PRESSURE_BOUNDS[key];
          return (
            <div key={key} className={cn(cockpitInset, "flex items-center justify-between gap-2 p-2.5")}>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  <span>{label}</span>
                  <span className={badge.pill}>{badge.text}</span>
                </div>
                <p className="text-[11px] text-muted-foreground font-mono">
                  Eff: {field.value}{unit} · Default {field.defaultValue}{unit}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  aria-label={label}
                  type="number"
                  min={min}
                  max={max}
                  value={draft[key]}
                  className={cn(INPUT, "w-20 font-mono text-right")}
                  onChange={(e) => setDraft((prev) => ({ ...prev, [key]: e.target.value }))}
                />
                <button
                  type="button"
                  className={chip}
                  disabled={isPending || field.dbOverride === null}
                  onClick={() => onResetField(key)}
                >
                  기본값 복귀
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          className={chipPrimary}
          disabled={isPending || validationError !== null}
          onClick={handleSave}
        >
          Save pressure thresholds
        </button>
      </div>
    </section>
  );
}
