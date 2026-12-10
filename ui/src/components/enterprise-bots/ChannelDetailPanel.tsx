import { Bot, Clock, Hash } from "lucide-react";
import { DetailSectionTitle, KindTag } from "./BotDetailPanel";
import {
  ChannelInvokePreview,
  type ChannelAuditEntry,
  type ChannelInvokePreviewRequest,
  type ChannelInvokePreviewResult,
} from "./ChannelInvokePreview";
import {
  ACTION_BTN_CLASS,
  PRIMARY_BTN_CLASS,
  type Channel,
  type EnterpriseBot,
  type PendingOwnerApproval,
} from "./enterprise-bots-view-types";

export interface ChannelDetailPanelProps {
  channel?: Channel;
  bots: EnterpriseBot[];
  approvals: PendingOwnerApproval[];
  auditEntries: ChannelAuditEntry[];
  busyAction: string | null;
  onPreview?: (
    request: ChannelInvokePreviewRequest,
  ) => Promise<ChannelInvokePreviewResult | void> | ChannelInvokePreviewResult | void;
  onDecision?: (approvalId: string, decision: "approve" | "deny") => void;
  onOpenApprovals?: () => void;
}

export function ChannelDetailPanel({
  channel,
  bots,
  approvals,
  auditEntries,
  busyAction,
  onPreview,
  onDecision,
  onOpenApprovals,
}: ChannelDetailPanelProps) {
  const queue = channel ? approvals.filter((p) => p.channelId === channel.id) : approvals;

  return (
    <div data-testid="enterprise-channel-detail" className="space-y-3.5">
      <div className="flex items-start gap-2.5 border-b border-border pb-3">
        <Hash className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
          {channel?.name ?? "All channels"}
        </h2>
      </div>
      {channel ? (
        <div className="space-y-2">
          <DetailSectionTitle>Members · {channel.members.length}</DetailSectionTitle>
          <div className="flex flex-wrap gap-1.5">
            {channel.members.map((m) => (
              <KindTag key={m}>{m}</KindTag>
            ))}
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">Select a channel to see its members.</p>
      )}
      {channel && (
        <ChannelInvokePreview
          channelId={channel.id}
          channelName={channel.name}
          bots={bots.map((b) => ({
            id: b.id,
            name: b.name,
            kind: b.kind,
            capabilities: b.capabilities,
          }))}
          auditEntries={auditEntries}
          busy={busyAction === `preview:${channel.id}`}
          onPreview={onPreview}
          onOpenApprovals={onOpenApprovals}
        />
      )}
      <div className="space-y-2">
        <DetailSectionTitle>Pending owner approvals · {queue.length}</DetailSectionTitle>
        {queue.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No cross-user personal bot → personal terminal invocations waiting.
          </p>
        ) : (
          queue.map((p) => (
            <div
              key={p.id}
              data-pending-approval={p.id}
              className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs dark:border-amber-400/30 dark:bg-amber-400/10"
            >
              <div className="flex items-center gap-1.5 text-foreground">
                <Bot className="h-3.5 w-3.5 text-primary" aria-hidden />
                <span className="min-w-0 flex-1 truncate font-semibold">{p.botName}</span>
                <KindTag>personal</KindTag>
              </div>
              <p className="text-muted-foreground">
                <span className="font-medium text-foreground">{p.fromUserName}</span> asks to {p.action} on{" "}
                <span className="font-medium text-primary">{p.toTerminalName}</span> ({p.toOwnerName})
              </p>
              <p className="flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                <Clock className="h-3 w-3" aria-hidden />
                {p.requestedAt}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => onDecision?.(p.id, "approve")}
                  className={PRIMARY_BTN_CLASS}
                >
                  Approve
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => onDecision?.(p.id, "deny")}
                  className={ACTION_BTN_CLASS}
                >
                  Deny
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
