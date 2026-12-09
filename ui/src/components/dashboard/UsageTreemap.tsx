import { useMemo, useState } from "react";
import type { DashboardUsageShare } from "@/api/dashboard";
import { Link } from "@/lib/router";
import { cn, formatCents } from "@/lib/utils";

export interface UsageTreemapProps {
  projectShares: DashboardUsageShare[];
  agentShares: DashboardUsageShare[];
  loading?: boolean;
  className?: string;
}

type TreemapMode = "project" | "agent";

interface TreemapRect {
  item: DashboardUsageShare;
  x: number;
  y: number;
  w: number;
  h: number;
  colorIdx: number;
}

const TILE_STYLES = [
  { bg: "bg-[var(--pw-token-accent-soft)]", border: "border-[var(--pw-token-accent)]/40", accent: "text-[var(--pw-token-accent-text)]" },
  { bg: "bg-[var(--pw-token-success-soft)]", border: "border-[var(--pw-token-success)]/40", accent: "text-[var(--pw-token-success-text)]" },
  { bg: "bg-[var(--pw-token-warning-soft)]", border: "border-[var(--pw-token-warning)]/40", accent: "text-[var(--pw-token-warning-text)]" },
  { bg: "bg-[var(--pw-token-info-soft)]", border: "border-[var(--pw-token-info-text)]/40", accent: "text-[var(--pw-token-info-text)]" },
  { bg: "bg-[var(--pw-cobalt-soft)]", border: "border-[var(--pw-cobalt)]/40", accent: "text-[var(--pw-cobalt)]" },
  { bg: "bg-[var(--pw-token-danger-soft)]", border: "border-[var(--pw-token-danger)]/40", accent: "text-[var(--pw-token-danger-text)]" },
  { bg: "bg-[var(--pw-token-wait-quota-soft)]", border: "border-[var(--pw-token-wait-quota)]/40", accent: "text-[var(--pw-token-wait-quota)]" },
  { bg: "bg-muted/75", border: "border-border", accent: "text-muted-foreground" },
];

const CARD_SHELL = "tactile-card flex flex-col justify-between border border-border bg-card p-4 text-card-foreground";
const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}

function buildCostsDrilldownUrl(mode: TreemapMode, item: DashboardUsageShare): string {
  const params = new URLSearchParams({ scope: mode });
  if (item.id) params.set(mode === "project" ? "projectId" : "agentId", item.id);
  else params.set("q", item.name);
  return `/costs?${params.toString()}`;
}

function layoutTreemap(
  items: DashboardUsageShare[],
  x = 0,
  y = 0,
  w = 100,
  h = 100,
  offsetIdx = 0,
): TreemapRect[] {
  if (items.length === 0 || w <= 0 || h <= 0) return [];
  if (items.length === 1) return [{ item: items[0], x, y, w, h, colorIdx: offsetIdx }];

  const total = items.reduce((acc, it) => acc + Math.max(0, it.tokens), 0);
  if (total <= 0) return [];

  let accum = 0;
  let splitIdx = 1;
  const half = total / 2;
  for (let i = 0; i < items.length - 1; i++) {
    accum += Math.max(0, items[i].tokens);
    splitIdx = i + 1;
    if (accum >= half) break;
  }

  const first = items.slice(0, splitIdx);
  const second = items.slice(splitIdx);
  const firstSum = first.reduce((acc, it) => acc + Math.max(0, it.tokens), 0);
  const ratio = Math.max(0.08, Math.min(0.92, firstSum / total));

  if (w >= h) {
    const w1 = w * ratio;
    return [
      ...layoutTreemap(first, x, y, w1, h, offsetIdx),
      ...layoutTreemap(second, x + w1, y, w - w1, h, offsetIdx + first.length),
    ];
  }
  const h1 = h * ratio;
  return [
    ...layoutTreemap(first, x, y, w, h1, offsetIdx),
    ...layoutTreemap(second, x, y + h1, w, h - h1, offsetIdx + first.length),
  ];
}

export function UsageTreemap({ projectShares, agentShares, loading = false, className }: UsageTreemapProps) {
  const [mode, setMode] = useState<TreemapMode>("project");
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const activeItems = useMemo(() => {
    const raw = mode === "project" ? projectShares : agentShares;
    return [...raw].filter((item) => item.tokens > 0).sort((a, b) => b.tokens - a.tokens).slice(0, 12);
  }, [mode, projectShares, agentShares]);

  const totalTokens = useMemo(() => activeItems.reduce((acc, item) => acc + item.tokens, 0), [activeItems]);
  const rects = useMemo(() => layoutTreemap(activeItems), [activeItems]);
  const activeRect = useMemo(
    () => rects.find((r) => `${r.item.id ?? r.item.name}:${r.colorIdx}` === activeKey) ?? null,
    [rects, activeKey],
  );

  if (loading) {
    return (
      <div className={cn(CARD_SHELL, className)} aria-busy="true" aria-label="사용량 맵 로딩 중">
        <div className="flex items-center justify-between">
          <div className="h-3.5 w-24 animate-pulse rounded bg-muted" />
          <div className="h-6 w-28 animate-pulse rounded bg-muted" />
        </div>
        <div className="mt-3 grid h-[216px] grid-cols-3 grid-rows-2 gap-1.5">
          <div className="col-span-2 row-span-2 animate-pulse rounded bg-muted/60" />
          <div className="animate-pulse rounded bg-muted/50" />
          <div className="animate-pulse rounded bg-muted/40" />
        </div>
      </div>
    );
  }

  return (
    <div className={cn(CARD_SHELL, className)}>
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="whitespace-nowrap text-xs font-semibold text-foreground">사용량 맵</h3>
          <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums">
            {formatCompactTokens(totalTokens)} tok
          </span>
        </div>

        <div
          role="tablist"
          aria-label="사용량 맵 기준"
          className="inline-flex shrink-0 items-center rounded-md border border-border bg-muted p-0.5"
        >
          {(["project", "agent"] as const).map((tabMode) => {
            const selected = mode === tabMode;
            return (
              <button
                key={tabMode}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setMode(tabMode)}
                className={cn(
                  "whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                  FOCUS_RING,
                  selected
                    ? "bg-card text-foreground shadow-sm ring-1 ring-primary/40"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {tabMode === "project" ? "프로젝트" : "에이전트"}
              </button>
            );
          })}
        </div>
      </div>

      {rects.length === 0 ? (
        <div className="flex h-[216px] flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border bg-muted/40 px-3 text-center text-xs text-muted-foreground">
          <span>선택한 기간의 사용량 데이터가 없습니다.</span>
          <Link to="/costs" className={cn("rounded-sm text-[11px] font-medium text-primary underline-offset-4 hover:underline", FOCUS_RING)}>
            비용 상세 보기
          </Link>
        </div>
      ) : (
        <div
          className="relative h-[216px] w-full overflow-hidden rounded-md border border-border bg-muted/40"
          onMouseLeave={() => setActiveKey(null)}
        >
          {rects.map((rect) => {
            const tileKey = `${rect.item.id ?? rect.item.name}:${rect.colorIdx}`;
            const style = TILE_STYLES[rect.colorIdx % TILE_STYLES.length];
            const isLarge = rect.w >= 22 && rect.h >= 24;
            const isMedium = rect.w >= 12 && rect.h >= 14;
            const pctLabel = `${Math.round(rect.item.sharePct)}%`;
            const titleText = `${rect.item.name} · ${formatCompactTokens(rect.item.tokens)} tok (${rect.item.sharePct.toFixed(1)}%) · ${formatCents(rect.item.costCents)} · ${rect.item.runs}건`;

            return (
              <div
                key={tileKey}
                style={{ left: `${rect.x}%`, top: `${rect.y}%`, width: `${rect.w}%`, height: `${rect.h}%` }}
                className="absolute p-[2px]"
              >
                <Link
                  to={buildCostsDrilldownUrl(mode, rect.item)}
                  title={titleText}
                  aria-label={`${titleText} — 비용 상세 보기`}
                  onMouseEnter={() => setActiveKey(tileKey)}
                  onFocus={() => setActiveKey(tileKey)}
                  onBlur={() => setActiveKey((cur) => (cur === tileKey ? null : cur))}
                  className={cn(
                    "flex h-full w-full flex-col justify-between overflow-hidden rounded border p-2 text-left no-underline transition-[border-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    style.bg,
                    style.border,
                    activeKey === tileKey && "border-[var(--pw-token-border-strong)] ring-1 ring-primary/45",
                  )}
                >
                  {isLarge ? (
                    <>
                      <div className="flex items-start justify-between gap-1">
                        <span className="truncate text-[11px] font-semibold text-foreground">{rect.item.name}</span>
                        <span className={cn("shrink-0 font-mono text-[10px] font-semibold tabular-nums", style.accent)}>
                          {pctLabel}
                        </span>
                      </div>
                      <div className="mt-auto">
                        <p className="truncate font-mono text-xs font-bold text-foreground tabular-nums">
                          {formatCompactTokens(rect.item.tokens)}
                        </p>
                        <p className="truncate text-[10px] text-muted-foreground tabular-nums">
                          {formatCents(rect.item.costCents)} · {rect.item.runs}건
                        </p>
                      </div>
                    </>
                  ) : isMedium ? (
                    <div className="flex h-full flex-col justify-between">
                      <span className="truncate text-[10px] font-semibold text-foreground">{rect.item.name}</span>
                      <span className={cn("font-mono text-[10px] font-semibold tabular-nums", style.accent)}>{pctLabel}</span>
                    </div>
                  ) : (
                    <span className={cn("truncate font-mono text-[9px] font-semibold tabular-nums", style.accent)}>
                      {pctLabel}
                    </span>
                  )}
                </Link>
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border pt-2 text-[10px] text-muted-foreground tabular-nums">
        {activeRect ? (
          <>
            <span className="truncate font-medium text-foreground">{activeRect.item.name}</span>
            <span className="shrink-0 font-mono">
              {formatCompactTokens(activeRect.item.tokens)} tok · {activeRect.item.sharePct.toFixed(1)}% ·{" "}
              {formatCents(activeRect.item.costCents)}
            </span>
          </>
        ) : activeItems.length > 0 ? (
          <>
            <span className="truncate">
              최다 사용: <strong className="text-foreground">{activeItems[0].name}</strong>
            </span>
            <span className="shrink-0 font-mono">
              {activeItems[0].sharePct.toFixed(1)}% · 상위 {activeItems.length}개 표시
            </span>
          </>
        ) : (
          <span>{mode === "project" ? "프로젝트별 비중" : "에이전트별 비중"}</span>
        )}
      </div>
    </div>
  );
}
