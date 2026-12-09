// [파일 목적] Quality RSI 요약 지표 바 + 양방향 자가개선(QA 자체 미탐 보강 + 작업자 반복 반려) 패널.
// [외부 연결] ui/src/pages/Quality.tsx, ui/src/lib/companyLanguage.ts.
import type { CompanyDefaultLanguage } from "@paperwork/shared";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import type { QualityRsiCluster, QualityRsiOverview } from "../api/quality";

interface QualityRsiPanelProps {
  overview: QualityRsiOverview;
  promotingSig?: string | null;
  onPromoteCanon?: (signature: string) => void;
  language?: CompanyDefaultLanguage;
}

function formatPct(value: number | null): string {
  return value === null ? "—" : `${value}%`;
}

function StatusBadge({ status, lang }: { status: QualityRsiCluster["rsiStatus"]; lang: CompanyDefaultLanguage }) {
  if (status === "canon") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--pw-token-warning-text)]">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--pw-token-warning)]" />
        {L(lang, { en: "★ Standard Rule (100% injected)", ko: "★ 표준 규약 (100% 주입)" })}
      </span>
    );
  }
  if (status === "auto_injected") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--pw-token-success)]/40 bg-[var(--pw-token-success-soft)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--pw-token-success-text)]">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--pw-token-success)]" />
        {L(lang, { en: "Auto-injected to Wiki", ko: "Wiki 자동 주입 중" })}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
      <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--pw-token-text-muted)]" />
      {L(lang, { en: "Observing (auto at 2+)", ko: "관측 중 (2회부터 자동 반영)" })}
    </span>
  );
}

export function QualityRsiMetrics({
  stats,
  language,
}: {
  stats: QualityRsiOverview["stats"];
  language?: CompanyDefaultLanguage;
}) {
  const ctxLang = useCompanyLanguage();
  const lang = language ?? ctxLang;
  const cards = [
    {
      label: L(lang, { en: "Plan QA Pass Rate (30d)", ko: "Plan QA 통과율 (30일)" }),
      value: formatPct(stats.passRate30d),
      sub: L(lang, {
        en: `${stats.pass30d} pass · ${stats.requestChanges30d} rework (all: ${formatPct(stats.passRateAllTime)})`,
        ko: `통과 ${stats.pass30d} · 반려 ${stats.requestChanges30d} (전체 ${formatPct(stats.passRateAllTime)})`,
      }),
      dot: "bg-[var(--pw-token-success)]",
      valueClass: "text-[var(--pw-token-success-text)]",
    },
    {
      label: L(lang, { en: "QA Escaped Defect Rate", ko: "QA 미탐률 (통과 후 실패)" }),
      value: formatPct(stats.escapedDefectRate),
      sub: L(lang, {
        en: `${stats.escapedMissionsCount} / ${stats.passedMissionsTotal} passed missions`,
        ko: `통과 미션 ${stats.passedMissionsTotal}건 중 ${stats.escapedMissionsCount}건`,
      }),
      dot: "bg-[var(--pw-token-danger)]",
      valueClass: "text-[var(--pw-token-danger-text)]",
    },
    {
      label: L(lang, { en: "Auto-Synced RSI Lessons", ko: "자동 반영된 RSI 교훈" }),
      value: String(stats.autoInjectedCount + stats.canonCount),
      sub: L(lang, {
        en: `${stats.autoInjectedCount} auto · ${stats.canonCount} ★ canon`,
        ko: `자동 주입 ${stats.autoInjectedCount} · ★ 표준 규약 ${stats.canonCount}`,
      }),
      dot: "bg-[var(--pw-token-info-text)]",
      valueClass: "text-[var(--pw-token-info-text)]",
    },
    {
      label: L(lang, { en: "Open Review Items", ko: "진행 중 주의 항목" }),
      value: String(stats.openReviewItemsCount),
      sub:
        stats.staleReviewItemsCount > 0
          ? L(lang, {
              en: `${stats.staleReviewItemsCount} finished-mission items ready to close`,
              ko: `종료 미션 방치 ${stats.staleReviewItemsCount}건 자동 정리 대기`,
            })
          : L(lang, { en: "Active missions only", ko: "진행 중인 미션 기준" }),
      dot: "bg-[var(--pw-token-warning)]",
      valueClass: "text-[var(--pw-token-warning-text)]",
    },
  ];

  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" aria-label="Quality RSI metrics">
      {cards.map((c) => (
        <div
          key={c.label}
          className="rounded-xl border border-border bg-card px-3 py-2.5 shadow-xs"
        >
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.11em] text-muted-foreground">
            <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${c.dot}`} />
            <span className="truncate">{c.label}</span>
          </div>
          <div className={`mt-1.5 text-xl font-semibold leading-none tabular-nums ${c.valueClass}`}>{c.value}</div>
          <div className="mt-1.5 text-[11px] leading-4 text-muted-foreground tabular-nums">{c.sub}</div>
        </div>
      ))}
    </div>
  );
}

const AXIS_ACCENT: Record<QualityRsiCluster["axis"], string> = {
  qa_self: "border-l-[var(--pw-token-info-text)]",
  worker: "border-l-[var(--pw-token-warning)]",
};

export function QualityRsiPanel({ overview, promotingSig, onPromoteCanon, language }: QualityRsiPanelProps) {
  const ctxLang = useCompanyLanguage();
  const lang = language ?? ctxLang;
  const qaSelf = overview.clusters.filter((c) => c.axis === "qa_self");
  const worker = overview.clusters.filter((c) => c.axis === "worker");

  if (overview.clusters.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-muted/40 px-4 py-8 text-center text-sm leading-6 text-pretty text-muted-foreground">
        <span aria-hidden="true" className="mx-auto mb-3 block size-2 rounded-full bg-[var(--pw-token-accent)]" />
        {L(lang, {
          en: "No recurring Plan QA rejections or QA blind spots detected yet. New patterns will auto-graduate into Wiki lessons at 2+ occurrences.",
          ko: "아직 반복되는 Plan QA 반려나 QA 미탐 패턴이 없습니다. 같은 패턴이 2회 이상 쌓이면 사람 승인 없이 자동으로 Wiki 교훈에 반영됩니다.",
        })}
      </div>
    );
  }

  const renderSection = (title: string, subtitle: string, list: QualityRsiCluster[]) => {
    if (list.length === 0) return null;
    return (
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">{title}</h2>
            <p className="mt-1 text-[12px] leading-5 text-pretty text-muted-foreground">{subtitle}</p>
          </div>
          <span className="rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[10px] font-semibold text-muted-foreground tabular-nums">
            {list.length}
          </span>
        </div>
        <div className="space-y-2">
          {list.map((c) => (
            <div
              key={c.signature}
              className={`space-y-2.5 rounded-xl border border-border border-l-[3px] bg-card p-3 shadow-xs ${AXIS_ACCENT[c.axis]}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold tracking-tight text-foreground">{c.title}</span>
                  <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground tabular-nums">
                    {L(lang, { en: `${c.count}x`, ko: `${c.count}회` })}
                  </span>
                  <StatusBadge status={c.rsiStatus} lang={lang} />
                </div>
                {c.rsiStatus !== "canon" && onPromoteCanon && (
                  <button
                    type="button"
                    disabled={promotingSig === c.signature}
                    onClick={() => onPromoteCanon(c.signature)}
                    className="rounded-md border border-[var(--pw-token-warning)]/45 bg-[var(--pw-token-warning-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--pw-token-warning-text)] transition-colors duration-150 hover:bg-[var(--pw-token-warning)]/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pw-token-warning)]/45 disabled:opacity-50"
                  >
                    {promotingSig === c.signature
                      ? L(lang, { en: "Promoting...", ko: "등록 중..." })
                      : L(lang, { en: "Pin as ★ Standard Rule", ko: "★ 표준 규약으로 고정" })}
                  </button>
                )}
              </div>
              <p className="min-w-0 break-words text-xs leading-5 text-pretty text-muted-foreground">{c.summary}</p>
              {c.samples.length > 0 && (
                <div className="min-w-0 space-y-1.5 rounded-[10px] border border-border/80 bg-muted/40 px-2.5 py-2">
                  {c.samples.map((s, idx) => (
                    <div key={`${c.signature}:${idx}`} className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-[11px] leading-4 text-muted-foreground">
                      <span className="font-semibold text-foreground">{s.missionTitle}</span>
                      {" — "}
                      <span>{s.detail}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>
    );
  };

  return (
    <div className="space-y-5">
      {renderSection(
        L(lang, { en: "QA Self-Improvement (Blind Spots)", ko: "QA 자체 개선 (미탐·구멍 보강)" }),
        L(lang, {
          en: "Missions that passed Plan QA but later failed or were cancelled. Auto-injected into Plan QA prompts at 2+ occurrences.",
          ko: "Plan QA를 통과했지만 이후 취소·후속 실패로 이어진 패턴입니다. 2회 이상 누적되면 Plan QA 체크리스트 교훈으로 자동 주입됩니다.",
        }),
        qaSelf,
      )}
      {renderSection(
        L(lang, { en: "Worker Self-Improvement (Recurring Rejections)", ko: "작업자 개선 (반복 반려 패턴)" }),
        L(lang, {
          en: "Diagnostics repeatedly caught by Plan QA. Auto-injected into worker heartbeats at 2+ occurrences to prevent rework.",
          ko: "Plan QA에서 반복적으로 반려되는 원인입니다. 2회 이상 누적되면 작업자 프롬프트에 자동 주입되어 재작업을 줄입니다.",
        }),
        worker,
      )}
    </div>
  );
}
