import type { ComponentType, ReactNode } from "react";
import { ArrowDownLeft, ArrowUpRight, Coins, ReceiptText } from "lucide-react";
import { cn, formatCents } from "../../lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { TACTILE_CARD_CLASS } from "./costsShared";

export function MetricTile({
  label,
  value,
  subtitle,
  icon: Icon,
}: {
  label: string;
  value: string;
  subtitle: string;
  icon: ComponentType<{ className?: string }>;
}) {
  return (
    <div className="rounded-xl border border-border bg-muted/50 p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">{label}</div>
          <div className="mt-2 text-2xl font-semibold tabular-nums text-foreground">{value}</div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">{subtitle}</div>
        </div>
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card">
          <Icon className="size-4 text-muted-foreground" />
        </div>
      </div>
    </div>
  );
}

/** One cell of the 1-row cost telemetry strip. Any mini bar/sparkline sits in the header row (shrink-0, right) so it never overlaps value/subtext. */
export function TelemetryCell({ label, value, sub, dot, visual }: { label: string; value: string; sub: string; dot: string; visual?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5 text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          <span aria-hidden className={`size-2 shrink-0 rounded-full ${dot}`} />
          <span className="truncate">{label}</span>
        </span>
        {visual && <span className="shrink-0">{visual}</span>}
      </div>
      <span className="truncate text-xl font-bold leading-tight tabular-nums text-foreground">{value}</span>
      <span className="truncate text-xs tabular-nums text-muted-foreground">{sub}</span>
    </div>
  );
}

/** Combo 1 tactile cockpit breakdown card using warm-paper semantic tokens. */
export function CockpitCard({ title, description, action, children }: { title: string; description: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className={cn(TACTILE_CARD_CLASS, "flex min-w-0 flex-col overflow-hidden")}>
      <header className="flex items-center justify-between gap-3 border-b border-border bg-muted/50 px-4 py-2.5">
        <div className="min-w-0">
          <h2 className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">{title}</h2>
          <p className="truncate text-xs text-muted-foreground">{description}</p>
        </div>
        {action}
      </header>
      <div className="divide-y divide-border">{children}</div>
    </section>
  );
}

export function FinanceSummaryCard({
  debitCents,
  creditCents,
  netCents,
  estimatedDebitCents,
  eventCount,
}: {
  debitCents: number;
  creditCents: number;
  netCents: number;
  estimatedDebitCents: number;
  eventCount: number;
}) {
  return (
    <Card className={TACTILE_CARD_CLASS}>
      <CardHeader className="px-5 pt-5 pb-2">
        <CardTitle className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">Finance ledger</CardTitle>
        <CardDescription>
          Account-level charges that do not map to a single inference request.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 px-5 pb-5 pt-2 sm:grid-cols-2 xl:grid-cols-4">
        <MetricTile label="Debits" value={formatCents(debitCents)} subtitle={`${eventCount} total event${eventCount === 1 ? "" : "s"} in range`} icon={ArrowUpRight} />
        <MetricTile label="Credits" value={formatCents(creditCents)} subtitle="Refunds, offsets, and credit returns" icon={ArrowDownLeft} />
        <MetricTile label="Net" value={formatCents(netCents)} subtitle="Debit minus credit for the selected period" icon={ReceiptText} />
        <MetricTile label="Estimated" value={formatCents(estimatedDebitCents)} subtitle="Estimated debits that are not yet invoice-authoritative" icon={Coins} />
      </CardContent>
    </Card>
  );
}
