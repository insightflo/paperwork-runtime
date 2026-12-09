import { useId, useState } from "react";
import type { BudgetIncident } from "@paperwork/shared";
import { AlertOctagon, ArrowUpRight, PauseCircle } from "lucide-react";
import { Link } from "@/lib/router";
import { formatCents } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { humanLabel } from "../lib/humanLabels";

const TACTILE_ALERT_CARD_CLASS =
  "tactile-card overflow-hidden border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] text-foreground tabular-nums";
const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function centsInputValue(value: number) {
  return (value / 100).toFixed(2);
}

function parseDollarInput(value: string) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

export function BudgetIncidentCard({
  incident,
  onRaiseAndResume,
  onKeepPaused,
  isMutating,
}: {
  incident: BudgetIncident;
  onRaiseAndResume: (amountCents: number) => void;
  onKeepPaused: () => void;
  isMutating?: boolean;
}) {
  const lang = useCompanyLanguage();
  const inputId = useId();
  const errorId = useId();
  const scope = humanLabel(lang, "budgetScope", incident.scopeType).label;
  const [draftAmount, setDraftAmount] = useState(
    centsInputValue(Math.max(incident.amountObserved + 1000, incident.amountLimit)),
  );
  const parsed = parseDollarInput(draftAmount);
  const isTooLow = parsed !== null && parsed <= incident.amountObserved;
  const canSubmit = !isMutating && parsed !== null && parsed > incident.amountObserved;

  return (
    <Card className={TACTILE_ALERT_CARD_CLASS}>
      <CardHeader className="px-5 pb-3 pt-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[10.5px] font-semibold uppercase text-[var(--pw-token-danger-text)]">
              {L(lang, { en: `${scope} budget hard stop`, ko: `${scope} 예산 초과 자동 정지` })}
            </div>
            <CardTitle className="mt-1 text-base text-foreground">{incident.scopeName}</CardTitle>
            <CardDescription className="mt-1 text-muted-foreground tabular-nums">
              {L(lang, {
                en: `Spending reached ${formatCents(incident.amountObserved)} against a limit of ${formatCents(incident.amountLimit)}.`,
                ko: `지출 ${formatCents(incident.amountObserved)}이 상한 ${formatCents(incident.amountLimit)}에 도달해 작업이 자동으로 멈췄습니다.`,
              })}
            </CardDescription>
          </div>
          <div className="rounded-lg border border-[var(--pw-token-danger)]/35 bg-card p-2 text-[var(--pw-token-danger-text)]">
            <AlertOctagon className="h-4 w-4" aria-hidden="true" />
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4 px-5 pb-5 pt-0">
        <div className="flex items-start gap-2 rounded-xl border border-[var(--pw-token-danger)]/25 bg-card/85 px-3 py-2 text-sm text-foreground">
          <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--pw-token-danger-text)]" aria-hidden="true" />
          <div className="text-pretty">
            {incident.scopeType === "project"
              ? L(lang, { en: "Work-context execution is paused. New work in this context will not start until you resolve the budget incident.", ko: "이 프로젝트의 작업 실행이 정지되었습니다. 예산 초과를 해결하기 전에는 새 작업이 시작되지 않습니다." })
              : L(lang, { en: "This scope is paused. New heartbeats will not start until you resolve the budget incident.", ko: "이 범위의 작업이 정지되었습니다. 예산 초과를 해결하기 전에는 새 정기 실행이 시작되지 않습니다." })}
          </div>
        </div>

        <div className="rounded-xl border border-border bg-card p-3 text-card-foreground">
          <label htmlFor={inputId} className="text-[10.5px] font-semibold uppercase text-muted-foreground">
            {L(lang, { en: "New budget (USD)", ko: "새 상한(달러)" })}
          </label>
          <div className="mt-2 flex flex-col gap-3 sm:flex-row">
            <Input
              id={inputId}
              value={draftAmount}
              onChange={(event) => setDraftAmount(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && canSubmit) {
                  event.preventDefault();
                  onRaiseAndResume(parsed);
                }
              }}
              inputMode="decimal"
              placeholder="0.00"
              aria-invalid={isTooLow || undefined}
              aria-describedby={isTooLow ? errorId : undefined}
              className={`border-input bg-background font-mono tabular-nums text-foreground shadow-none ${FOCUS_RING}`}
            />
            <Button
              type="button"
              className={`gap-2 font-semibold ${FOCUS_RING}`}
              disabled={!canSubmit}
              onClick={() => { if (canSubmit) onRaiseAndResume(parsed); }}
            >
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
              {isMutating ? L(lang, { en: "Applying…", ko: "적용 중…" }) : L(lang, { en: "Raise budget & resume", ko: "상한 올리고 재개" })}
            </Button>
          </div>
          {isTooLow ? (
            <p id={errorId} role="alert" className="mt-2 text-xs text-[var(--pw-token-danger-text)]">
              {L(lang, { en: "The new budget must exceed current observed spend.", ko: "새 상한은 현재 지출보다 커야 합니다." })}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/costs?tab=budgets" className={`rounded-sm text-xs font-medium text-primary underline-offset-4 hover:underline ${FOCUS_RING}`}>
            {L(lang, { en: "View budgets & costs", ko: "예산 · 비용 보기" })}
          </Link>
          <Button
            type="button"
            variant="ghost"
            className={`text-muted-foreground hover:bg-muted hover:text-foreground ${FOCUS_RING}`}
            disabled={isMutating}
            onClick={onKeepPaused}
          >
            {L(lang, { en: "Keep paused", ko: "정지 유지" })}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
