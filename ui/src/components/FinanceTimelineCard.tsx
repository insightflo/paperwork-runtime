import type { FinanceEvent } from "@paperwork/shared";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  cn,
  financeDirectionDisplayName,
  financeEventKindDisplayName,
  formatCents,
  formatDateTime,
  providerDisplayName,
} from "@/lib/utils";

const TACTILE_CARD_CLASS =
  "tactile-card min-w-0 max-w-full overflow-hidden border border-border bg-card text-card-foreground shadow-xs tabular-nums";

const TIMELINE_ROW_CLASS =
  "rounded-xl border border-border bg-muted/35 p-3";

interface FinanceTimelineCardProps {
  rows: FinanceEvent[];
  emptyMessage?: string;
}

export function FinanceTimelineCard({
  rows,
  emptyMessage = "No financial events in this period.",
}: FinanceTimelineCardProps) {
  return (
    <Card className={TACTILE_CARD_CLASS}>
      <CardHeader className="px-4 pb-1 pt-4">
        <div className="flex items-center gap-2">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full bg-primary"
          />
          <CardTitle className="text-base text-foreground">Recent financial events</CardTitle>
        </div>
        <CardDescription className="text-pretty text-muted-foreground">
          Top-ups, fees, credits, commitments, and other non-request charges.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 px-4 pb-4 pt-3">
        {rows.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border bg-muted/30 px-3 py-4 text-sm text-muted-foreground">
            {emptyMessage}
          </p>
        ) : (
          rows.map((row) => (
            <div
              key={row.id}
              className={TIMELINE_ROW_CLASS}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant="outline"
                      className="border-[var(--pw-token-info-text)]/30 bg-[var(--pw-token-info-soft)] font-mono text-[11px] text-[var(--pw-token-info-text)]"
                    >
                      {financeEventKindDisplayName(row.eventKind)}
                    </Badge>
                    <Badge
                      variant="outline"
                      className={cn(
                        "font-mono text-[11px]",
                        row.direction === "credit"
                          ? "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]"
                          : "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]",
                      )}
                    >
                      {financeDirectionDisplayName(row.direction)}
                    </Badge>
                    <span className="text-xs text-muted-foreground tabular-nums">{formatDateTime(row.occurredAt)}</span>
                  </div>
                  <div className="text-sm font-medium text-foreground">
                    {providerDisplayName(row.biller)}
                    {row.provider ? ` -> ${providerDisplayName(row.provider)}` : ""}
                    {row.model ? <span className="ml-1 font-mono text-xs text-muted-foreground">{row.model}</span> : null}
                  </div>
                  {(row.description || row.externalInvoiceId || row.region || row.pricingTier) && (
                    <div className="space-y-1 text-xs text-muted-foreground">
                      {row.description ? <div>{row.description}</div> : null}
                      {row.externalInvoiceId ? <div className="font-mono">invoice {row.externalInvoiceId}</div> : null}
                      {row.region ? <div className="font-mono">region {row.region}</div> : null}
                      {row.pricingTier ? <div className="font-mono">tier {row.pricingTier}</div> : null}
                    </div>
                  )}
                </div>
                <div className="shrink-0 text-right tabular-nums">
                  <div className="font-mono text-sm font-semibold text-foreground">{formatCents(row.amountCents)}</div>
                  <div className="text-xs text-muted-foreground">{row.currency}</div>
                  {row.estimated ? (
                    <div className="text-[10.5px] font-semibold uppercase text-[var(--pw-token-warning-text)]">
                      estimated
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}
