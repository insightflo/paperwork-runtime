import { CheckCircle2, XCircle, Clock } from "lucide-react";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { Identity } from "./Identity";
import { approvalLabel, typeIcon, defaultTypeIcon, ApprovalPayloadRenderer } from "./ApprovalPayload";
import { timeAgo } from "../lib/timeAgo";
import type { Approval, Agent } from "@paperwork/shared";
import { HumanReviewPacket } from "./HumanReviewPacket";
import { CardHumanSummary } from "./CardHumanSummary";
import type { HumanSummaryView } from "@/api/approvals";
import { approvalHumanReview } from "../lib/humanReview";
import { canApproveApproval, canRejectApproval } from "../lib/approval-decision-target";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { humanLabel } from "../lib/humanLabels";
import { cn } from "../lib/utils";

function statusIcon(status: string) {
  if (status === "approved") return <CheckCircle2 aria-hidden="true" className="size-3.5" />;
  if (status === "rejected") return <XCircle aria-hidden="true" className="size-3.5" />;
  if (status === "revision_requested" || status === "pending") return <Clock aria-hidden="true" className="size-3.5" />;
  return null;
}

function statusPillClass(status: string) {
  if (status === "approved") {
    return "border-emerald-600/25 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/35 dark:bg-emerald-400/10 dark:text-emerald-300";
  }
  if (status === "rejected") {
    return "border-rose-600/25 bg-rose-500/10 text-rose-700 dark:border-rose-400/35 dark:bg-rose-400/10 dark:text-rose-300";
  }
  if (status === "revision_requested" || status === "pending") {
    return "border-amber-600/25 bg-amber-500/10 text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-300";
  }
  return "border-border bg-muted text-muted-foreground";
}

export function ApprovalCard({
  approval,
  requesterAgent,
  onApprove,
  onReject,
  onOpen,
  detailLink,
  isPending,
}: {
  approval: Approval & { humanSummary?: HumanSummaryView | null };
  requesterAgent: Agent | null;
  onApprove: () => void;
  onReject: () => void;
  onOpen?: () => void;
  detailLink?: string;
  isPending: boolean;
}) {
  const lang = useCompanyLanguage();
  const Icon = typeIcon[approval.type] ?? defaultTypeIcon;
  const label = approvalLabel(approval.type, approval.payload as Record<string, unknown> | null, lang);
  const showResolutionButtons = canRejectApproval(approval);
  const canApprove = canApproveApproval(approval);
  const reviewPacket = approvalHumanReview(approval);

  return (
    <div className="tactile-card relative overflow-hidden rounded-xl border border-border/80 bg-card/90 p-4 space-y-0 tabular-nums text-foreground transition-[border-color,background-color,box-shadow] duration-150 focus-within:ring-1 focus-within:ring-ring/45">
      <div className="flex items-start justify-between gap-3 border-b border-border/70 pb-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-[var(--pw-cobalt)]">
            <Icon aria-hidden="true" className="size-4 shrink-0" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-sm font-medium text-foreground">{label}</span>
              {requesterAgent && (
                <span className="text-xs text-muted-foreground">
                  {L(lang, { en: "requested by", ko: "요청:" })} <Identity name={requesterAgent.name} size="sm" className="inline-flex" />
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span aria-live="polite" className={cn("inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold uppercase tabular-nums", statusPillClass(approval.status))}>
            {statusIcon(approval.status)}
            <span title={approval.status}>{humanLabel(lang, "approvalStatus", approval.status).label}</span>
          </span>
          <span className="text-[11px] text-muted-foreground tabular-nums">{timeAgo(approval.createdAt)}</span>
        </div>
      </div>

      <CardHumanSummary approvalId={approval.id} companyId={approval.companyId} summary={approval.humanSummary} />
      <ApprovalPayloadRenderer type={approval.type} payload={approval.payload} />
      <HumanReviewPacket packet={reviewPacket} />

      {approval.decisionNote && (
        <div className="mt-3 border-t border-border/70 pt-2 text-xs italic text-pretty text-muted-foreground">
          {L(lang, { en: "Note:", ko: "결정 메모:" })} {approval.decisionNote}
        </div>
      )}

      {showResolutionButtons && (
        <div className="mt-4 flex gap-2 border-t border-border/70 pt-3">
          <Button
            type="button"
            aria-label={L(lang, { en: "Approve", ko: "승인" })}
            size="sm"
            className="border border-emerald-700/25 bg-emerald-700 text-white hover:bg-emerald-600 focus-visible:ring-2 focus-visible:ring-ring dark:border-emerald-400/40 dark:bg-emerald-500 dark:text-emerald-950 dark:hover:bg-emerald-400"
            onClick={onApprove}
            disabled={isPending || !canApprove}
            title={!reviewPacket ? L(lang, { en: "Review information and source locations are required before approval.", ko: "판단 정보와 원본 위치를 보완해야 승인할 수 있습니다." }) : undefined}
          >
            {L(lang, { en: "Approve", ko: "승인" })}
          </Button>
          <Button
            type="button"
            aria-label={L(lang, { en: "Reject", ko: "거절" })}
            variant="destructive"
            size="sm"
            className="focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onReject}
            disabled={isPending}
          >
            {L(lang, { en: "Reject", ko: "거절" })}
          </Button>
        </div>
      )}
      <div className="mt-3">
        {detailLink ? (
          <Button variant="ghost" size="sm" className="px-0 text-xs text-[var(--pw-cobalt)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" asChild>
            <Link to={detailLink}>{L(lang, { en: "View details", ko: "자세히 보기" })}</Link>
          </Button>
        ) : (
          <Button type="button" aria-label={L(lang, { en: "View details", ko: "자세히 보기" })} variant="ghost" size="sm" className="px-0 text-xs text-[var(--pw-cobalt)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={onOpen}>
            {L(lang, { en: "View details", ko: "자세히 보기" })}
          </Button>
        )}
      </div>
    </div>
  );
}
