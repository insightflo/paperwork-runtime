import { cn } from "../../lib/utils";

const ARC_CENTER = 50;
const ARC_RADIUS = 40;
const ARC_START = 150;
const ARC_SWEEP = 240;
const SEGMENTS = 20;
const RING_SIZE = 34;
const RING_STROKE = 2.25;
const RING_SPACING = 4.5;

const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));
const usablePercent = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) ? clampPercent(value) : null;
const roundedUsagePair = (value: number | null): { used: number | null; remaining: number | null } => {
  if (value === null) return { used: null, remaining: null };
  const used = Math.round(value);
  return { used, remaining: 100 - used };
};

export function usageSeverityStrokeVar(usedPercent: number | null | undefined, warnAt = 75, dangerAt = 90): string {
  const used = usablePercent(usedPercent) ?? 0;
  if (used >= dangerAt) return "var(--pw-token-danger)";
  if (used >= warnAt) return "var(--pw-token-warning)";
  return "var(--pw-token-success)";
}

export function usageSeverityTextClass(usedPercent: number | null | undefined, warnAt = 75, dangerAt = 90): string {
  const used = usablePercent(usedPercent) ?? 0;
  if (used >= dangerAt) return "text-[var(--pw-token-danger-text)]";
  if (used >= warnAt) return "text-[var(--pw-token-warning-text)]";
  return "text-[var(--pw-token-success-text)]";
}

function severityCue(usedPercent: number | null, warnAt: number, dangerAt: number): string {
  if (usedPercent === null) return "확인 필요";
  if (usedPercent >= dangerAt) return "위험";
  if (usedPercent >= warnAt) return "주의";
  return "정상";
}

function polar(angleDegrees: number, radius = ARC_RADIUS): { x: number; y: number } {
  const radians = (angleDegrees * Math.PI) / 180;
  return { x: ARC_CENTER + radius * Math.cos(radians), y: ARC_CENTER + radius * Math.sin(radians) };
}

function arcPath(): string {
  const start = polar(ARC_START);
  const end = polar(ARC_START + ARC_SWEEP);
  return `M ${start.x} ${start.y} A ${ARC_RADIUS} ${ARC_RADIUS} 0 1 1 ${end.x} ${end.y}`;
}

function arcTick(percent: number): { x1: number; y1: number; x2: number; y2: number } {
  const angle = ARC_START + (ARC_SWEEP * clampPercent(percent)) / 100;
  const inner = polar(angle, ARC_RADIUS - 4.5);
  const outer = polar(angle, ARC_RADIUS + 4.5);
  return { x1: inner.x, y1: inner.y, x2: outer.x, y2: outer.y };
}

function ariaUsageLabel(label: string, used: number | null): string {
  const pair = roundedUsagePair(used);
  if (pair.used === null || pair.remaining === null) return `${label} 데이터 없음`;
  return `${label} 사용 ${pair.used}% · 남음 ${pair.remaining}%`;
}

export interface UsageArcGaugeSvgProps { usedPercent: number | null | undefined; label?: string; warnAt?: number | null; dangerAt?: number; className?: string }

export function UsageArcGaugeSvg({ usedPercent, label = "사용량", warnAt = 75, dangerAt = 90, className }: UsageArcGaugeSvgProps) {
  const used = usablePercent(usedPercent);
  const { used: displayUsed, remaining: displayRemaining } = roundedUsagePair(used);
  const tick = typeof warnAt === "number" && Number.isFinite(warnAt) && warnAt > 0 && warnAt < 100 ? arcTick(warnAt) : null;
  const cue = severityCue(used, warnAt ?? 75, dangerAt);
  return (
    <div className={cn("inline-flex min-w-0 flex-col items-center gap-1", className)}>
      <svg
        viewBox="0 0 100 100" className="size-24 max-w-full" fill="none"
        role={displayUsed === null ? "img" : "meter"} aria-label={ariaUsageLabel(label, used)}
        aria-valuemin={displayUsed === null ? undefined : 0} aria-valuemax={displayUsed === null ? undefined : 100}
        aria-valuenow={displayUsed ?? undefined}
      >
        <path d={arcPath()} pathLength={100} strokeWidth={8} strokeLinecap="round" style={{ stroke: "var(--pw-token-ring-track)" }} />
        {displayUsed !== null && displayUsed > 0 && (
          <path d={arcPath()} pathLength={100} strokeWidth={8} strokeLinecap="round" strokeDasharray={`${displayUsed} 100`} style={{ stroke: usageSeverityStrokeVar(used, warnAt ?? 75, dangerAt) }} />
        )}
        {tick && <line x1={tick.x1} y1={tick.y1} x2={tick.x2} y2={tick.y2} strokeWidth={1.5} strokeLinecap="round" style={{ stroke: "var(--pw-token-warning)" }} />}
      </svg>
      <span className={cn("text-sm font-semibold tabular-nums", usageSeverityTextClass(used, warnAt ?? 75, dangerAt))}>
        {displayUsed === null ? "사용 —" : `사용 ${displayUsed}%`}
      </span>
      <span className="text-xs tabular-nums" style={{ color: "var(--pw-token-text-muted)" }}>
        {displayRemaining === null ? `남음 — · ${cue}` : `남음 ${displayRemaining}% · ${cue}`}
      </span>
    </div>
  );
}

export interface UsageSegmentedBarSvgProps { usedPercent: number | null | undefined; label?: string; warnAt?: number | null; dangerAt?: number; embedded?: boolean; className?: string }

export function UsageSegmentedBarSvg({ usedPercent, label = "사용량", warnAt = 75, dangerAt = 90, embedded = false, className }: UsageSegmentedBarSvgProps) {
  const used = usablePercent(usedPercent);
  const { used: displayUsed } = roundedUsagePair(used);
  const filledCount = displayUsed === null ? 0 : Math.round((displayUsed / 100) * SEGMENTS);
  const fill = usageSeverityStrokeVar(used, warnAt ?? 75, dangerAt);
  return (
    <svg
      viewBox="0 0 120 10" preserveAspectRatio="none" className={cn("h-2.5 w-full max-w-full", className)} fill="none"
      aria-hidden={embedded ? true : undefined} role={embedded ? undefined : displayUsed === null ? "img" : "meter"}
      aria-label={embedded ? undefined : ariaUsageLabel(label, used)}
      aria-valuemin={embedded || displayUsed === null ? undefined : 0} aria-valuemax={embedded || displayUsed === null ? undefined : 100}
      aria-valuenow={embedded || displayUsed === null ? undefined : displayUsed}
    >
      {Array.from({ length: SEGMENTS }, (_, index) => (
        <rect
          key={index} x={index * 6} y={2} width={5} height={6} rx={1.5}
          data-filled={index < filledCount ? "true" : undefined}
          style={{ fill: index < filledCount ? fill : "var(--pw-token-ring-track)" }}
        />
      ))}
      {typeof warnAt === "number" && Number.isFinite(warnAt) && warnAt > 0 && warnAt < 100 && (
        <line x1={(clampPercent(warnAt) / 100) * 120} y1={0.5} x2={(clampPercent(warnAt) / 100) * 120} y2={9.5} strokeWidth={1} vectorEffect="non-scaling-stroke" style={{ stroke: "var(--pw-token-warning)" }} />
      )}
    </svg>
  );
}

export interface SidebarDualRingSvgProps { subscriptionUsedPercent: number | null | undefined; budgetUsedPercent: number | null | undefined; centerMark?: string; label?: string; warnAt?: number; budgetWarnAt?: number; dangerAt?: number; className?: string }

function ringPartLabel(name: string, used: number | null): string {
  const pair = roundedUsagePair(used);
  if (pair.used === null || pair.remaining === null) return `${name} 데이터 없음`;
  return `${name} 사용 ${pair.used}% · 남음 ${pair.remaining}%`;
}

export function SidebarDualRingSvg({ subscriptionUsedPercent, budgetUsedPercent, centerMark = "%", label = "구독 한도 및 월간 예산", warnAt = 75, budgetWarnAt, dangerAt = 90, className }: SidebarDualRingSvgProps) {
  const subscriptionUsed = usablePercent(subscriptionUsedPercent);
  const budgetUsed = usablePercent(budgetUsedPercent);
  const outerRemaining = roundedUsagePair(subscriptionUsed).remaining ?? 0;
  const innerRemaining = roundedUsagePair(budgetUsed).remaining ?? 0;
  const outerRadius = (RING_SIZE - RING_STROKE) / 2;
  const innerRadius = outerRadius - RING_SPACING;
  const center = RING_SIZE / 2;
  return (
    <svg
      viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} className={cn("size-[34px] -rotate-90", className)} fill="none" role="img"
      aria-label={`${label}: ${ringPartLabel("구독", subscriptionUsed)}, ${ringPartLabel("월간 예산", budgetUsed)}`}
      style={{ color: "var(--pw-token-text-muted)" }}
    >
      <circle cx={center} cy={center} r={outerRadius} strokeWidth={RING_STROKE} style={{ stroke: "var(--pw-token-ring-track)" }} />
      {outerRemaining > 0 && (
        <circle cx={center} cy={center} r={outerRadius} strokeWidth={RING_STROKE} strokeLinecap="round" pathLength={100} strokeDasharray={`${outerRemaining} 100`} data-ring="subscription" style={{ stroke: usageSeverityStrokeVar(subscriptionUsed, warnAt, dangerAt) }} />
      )}
      <circle cx={center} cy={center} r={innerRadius} strokeWidth={RING_STROKE} style={{ stroke: "var(--pw-token-ring-track)" }} />
      {innerRemaining > 0 && (
        <circle cx={center} cy={center} r={innerRadius} strokeWidth={RING_STROKE} strokeLinecap="round" pathLength={100} strokeDasharray={`${innerRemaining} 100`} data-ring="budget" style={{ stroke: usageSeverityStrokeVar(budgetUsed, budgetWarnAt ?? warnAt, dangerAt) }} />
      )}
      <text x={center} y={center + 3} textAnchor="middle" fontSize={8.5} fontWeight={700} fill="currentColor" transform={`rotate(90 ${center} ${center})`}>
        {centerMark}
      </text>
    </svg>
  );
}
