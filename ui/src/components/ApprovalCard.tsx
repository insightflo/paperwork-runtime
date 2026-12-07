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
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { humanLabel } from "../lib/humanLabels";
import { cn } from "../lib/utils";

function statusIcon(status: string) {
  if (status === "approved") return <CheckCircle2 className="h-3.5 w-3.5" />;
  if (status === "rejected") return <XCircle className="h-3.5 w-3.5" />;
  if (status === "revision_requested") return <Clock className="h-3.5 w-3.5" />;
  if (status === "pending") return <Clock className="h-3.5 w-3.5" />;
  return null;
}

function statusPillClass(status: string) {
  if (status === "approved") {
    return "border-emerald-600/25 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/35 dark:bg-emerald-400/10 dark:text-emerald-300";
  }
  if (status === "rejected") {
    return "border-red-600/25 bg-red-500/10 text-red-700 dark:border-red-400/35 dark:bg-red-400/10 dark:text-red-300";
  }
  if (status === "revision_requested" || status === "pending") {
    return "border-amber-600/25 bg-amber-500/10 text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-300";
  }
  return "border-slate-400/40 bg-slate-500/10 text-slate-600 dark:border-slate-400/30 dark:bg-slate-400/10 dark:text-slate-300";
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
  const showResolutionButtons =
    approval.type !== "budget_override_required" &&
    (approval.status === "pending" || approval.status === "revision_requested");
  const reviewPacket = approvalHumanReview(approval);

  return (
    <div className="tactile-card relative overflow-hidden rounded-xl border border-border/80 bg-card/90 p-4 space-y-0 tabular-nums text-foreground transition-[border-color,background-color,box-shadow] duration-150">
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-slate-900/10 to-transparent dark:via-white/15" />
      <div aria-hidden className="pointer-events-none absolute bottom-4 left-0 top-4 w-px bg-gradient-to-b from-[var(--pw-cobalt)] via-[var(--pw-cobalt-soft)] to-transparent" />

      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-border/70 pb-3 dark:border-border">
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40 text-[var(--pw-cobalt)]">
            <Icon className="h-4 w-4 shrink-0" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium text-sm text-foreground">{label}</span>
              {requesterAgent && (
                <span className="text-xs text-muted-foreground">
                  {L(lang, { en: "requested by", ko: "요청:" })} <Identity name={requesterAgent.name} size="sm" className="inline-flex" />
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span aria-live="polite" className={cn("inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider tabular-nums", statusPillClass(approval.status))}>
            {statusIcon(approval.status)}
            <span title={approval.status}>{humanLabel(lang, "approvalStatus", approval.status).label}</span>
          </span>
          <span className="text-[11px] text-muted-foreground tabular-nums">{timeAgo(approval.createdAt)}</span>
        </div>
      </div>

      {/* 초보자 해석 (표시 전용 — 원문 아래 유지, 실패 시 자동 숨김) */}
      <CardHumanSummary approvalId={approval.id} companyId={approval.companyId} summary={approval.humanSummary} />

      {/* Payload */}
      <ApprovalPayloadRenderer type={approval.type} payload={approval.payload} />
      <HumanReviewPacket packet={reviewPacket} />

      {/* Decision note */}
      {approval.decisionNote && (
        <div className="mt-3 text-xs text-muted-foreground italic border-t border-border/70 pt-2">
          {L(lang, { en: "Note:", ko: "결정 메모:" })} {approval.decisionNote}
        </div>
      )}

      {/* Actions */}
      {showResolutionButtons && (
        <div className="flex gap-2 mt-4 pt-3 border-t border-border/70 dark:border-border">
          <Button
            type="button"
            aria-label={L(lang, { en: "Approve", ko: "승인" })}
            size="sm"
            className="border border-emerald-700/25 bg-emerald-700 text-white hover:bg-emerald-600 dark:border-emerald-400/40 dark:bg-emerald-500 dark:text-emerald-950 dark:hover:bg-emerald-400"
            onClick={onApprove}
            disabled={isPending || !reviewPacket || (approval.type === "workflow_replacement" && approval.status !== "pending")}
            title={!reviewPacket ? L(lang, { en: "Review information and source locations are required before approval.", ko: "판단 정보와 원본 위치를 보완해야 승인할 수 있습니다." }) : undefined}
          >
            {L(lang, { en: "Approve", ko: "승인" })}
          </Button>
          <Button
            type="button"
            aria-label={L(lang, { en: "Reject", ko: "거절" })}
            variant="destructive"
            size="sm"
            onClick={onReject}
            disabled={isPending}
          >
            {L(lang, { en: "Reject", ko: "거절" })}
          </Button>
        </div>
      )}
      <div className="mt-3">
        {detailLink ? (
          <Button variant="ghost" size="sm" className="text-xs px-0 text-[var(--pw-cobalt)] hover:text-foreground" asChild>
            <Link to={detailLink}>{L(lang, { en: "View details", ko: "자세히 보기" })}</Link>
          </Button>
        ) : (
          <Button type="button" aria-label={L(lang, { en: "View details", ko: "자세히 보기" })} variant="ghost" size="sm" className="text-xs px-0 text-[var(--pw-cobalt)] hover:text-foreground" onClick={onOpen}>
            {L(lang, { en: "View details", ko: "자세히 보기" })}
          </Button>
        )}
      </div>
    </div>
  );
}
