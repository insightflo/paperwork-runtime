import { useEffect, useState } from "react";
import { ArrowRight, Bot, Check, Clock, Lock, ShieldCheck, X } from "lucide-react";

export interface ApprovalQueueItem {
  id: string;
  channelId: string;
  botId: string;
  botName: string;
  fromUserName: string;
  toTerminalId: string;
  toTerminalName: string;
  toOwnerName: string;
  toOwnerUserId?: string | null;
  capabilityKey?: string | null;
  action: string;
  requestedAt: string;
}

export interface ApprovalQueueDrawerProps {
  open: boolean;
  approvals: ApprovalQueueItem[];
  canAdmin?: boolean;
  viewerId?: string;
  viewerName?: string;
  busyApprovalId?: string | null;
  now?: number;
  onClose: () => void;
  onDecision?: (
    approvalId: string,
    decision: "approve" | "deny",
    note?: string,
  ) => Promise<unknown> | void;
}

function formatAge(requestedAt: string, nowMs: number): string {
  const parsed = Date.parse(requestedAt);
  if (Number.isNaN(parsed)) return "just now";
  const sec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

export function canDecideOwnerApproval(
  item: ApprovalQueueItem,
  opts: { canAdmin?: boolean; viewerId?: string; viewerName?: string },
): boolean {
  if (opts.canAdmin) return true;
  if (item.toOwnerUserId) return Boolean(opts.viewerId) && item.toOwnerUserId === opts.viewerId;
  return Boolean(opts.viewerName && item.toOwnerName && item.toOwnerName === opts.viewerName);
}

export function ApprovalQueueDrawer({
  open,
  approvals,
  canAdmin = false,
  viewerId,
  viewerName,
  busyApprovalId = null,
  now,
  onClose,
  onDecision,
}: ApprovalQueueDrawerProps) {
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const nowMs = now ?? Date.now();

  useEffect(() => {
    if (approvals.length === 0) {
      setFocusedIndex(0);
    } else if (focusedIndex >= approvals.length) {
      setFocusedIndex(approvals.length - 1);
    }
  }, [approvals.length, focusedIndex]);

  const submitDecision = (item: ApprovalQueueItem, decision: "approve" | "deny") => {
    if (!onDecision || busyApprovalId !== null) return;
    if (!canDecideOwnerApproval(item, { canAdmin, viewerId, viewerName })) return;
    const trimmed = notes[item.id]?.trim();
    if (trimmed) void onDecision(item.id, decision, trimmed);
    else void onDecision(item.id, decision);
  };

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
      if (approvals.length === 0) return;

      if (e.key === "ArrowDown" || e.key === "j") {
        e.preventDefault();
        setFocusedIndex((idx) => (idx + 1) % approvals.length);
        return;
      }
      if (e.key === "ArrowUp" || e.key === "k") {
        e.preventDefault();
        setFocusedIndex((idx) => (idx - 1 + approvals.length) % approvals.length);
        return;
      }

      const active = approvals[focusedIndex];
      if (!active) return;

      if (e.key === "a" || e.key === "A") {
        e.preventDefault();
        submitDecision(active, "approve");
      } else if (e.key === "d" || e.key === "D") {
        e.preventDefault();
        submitDecision(active, "deny");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  if (!open) return null;

  return (
    <div
      data-approval-drawer-backdrop
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-foreground/45 backdrop-blur-[2px] md:items-stretch md:justify-end"
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Pending Owner Approvals"
        className="tactile-card flex max-h-[85dvh] w-full flex-col rounded-t-2xl rounded-b-none border-t border-border bg-card pb-[env(safe-area-inset-bottom)] text-card-foreground shadow-2xl md:h-dvh md:max-h-none md:max-w-md md:rounded-none md:border-t-0 md:border-l"
      >
        <div className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-border md:hidden" aria-hidden="true" />
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldCheck className="size-4 shrink-0 text-[var(--pw-token-warning)]" aria-hidden="true" />
            <h2 className="truncate text-balance text-sm font-semibold text-foreground">
              Pending Owner Approvals
            </h2>
            <span className="rounded-full border border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-[var(--pw-token-warning-text)]">
              {approvals.length}
            </span>
          </div>
          <button
            type="button"
            aria-label="Close approvals drawer"
            onClick={onClose}
            className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain p-4">
          {approvals.length === 0 ? (
            <div className="rounded-xl border border-border bg-muted/60 p-4 text-center text-pretty text-xs text-muted-foreground">
              No pending bot_channel_owner_approval requests.
            </div>
          ) : (
            approvals.map((item, idx) => {
              const focused = idx === focusedIndex;
              const allowed = canDecideOwnerApproval(item, { canAdmin, viewerId, viewerName });
              const isBusy = busyApprovalId !== null;
              const capability = item.capabilityKey || item.action;

              return (
                <article
                  key={item.id}
                  data-approval-card={item.id}
                  data-focused={focused || undefined}
                  onClick={() => setFocusedIndex(idx)}
                  className={`tactile-card space-y-2.5 rounded-xl border p-3 text-xs transition-colors ${
                    focused
                      ? "border-[var(--pw-token-accent)]/50 bg-[var(--pw-token-accent-soft)] ring-1 ring-[var(--pw-token-accent)]/25"
                      : "border-border bg-muted/45 hover:border-foreground/25"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Bot className="size-3.5 shrink-0 text-[var(--pw-token-accent)]" aria-hidden="true" />
                      <span className="truncate font-semibold text-foreground">{item.botName}</span>
                    </div>
                    <span
                      title={item.requestedAt}
                      className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-muted-foreground"
                    >
                      <Clock className="size-3" aria-hidden="true" />
                      {formatAge(item.requestedAt, nowMs)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="font-medium text-foreground">{item.fromUserName}</span>
                    <ArrowRight className="size-3 text-muted-foreground" aria-hidden="true" />
                    <span className="font-medium text-[var(--pw-token-accent-text)]">{item.toTerminalName}</span>
                    <span className="text-muted-foreground">({item.toOwnerName})</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <code className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      {capability}
                    </code>
                  </div>

                  <input
                    type="text"
                    aria-label={`Decision note for ${item.botName}`}
                    value={notes[item.id] ?? ""}
                    onChange={(e) => setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                    onClick={(e) => e.stopPropagation()}
                    disabled={!allowed || isBusy}
                    placeholder="Optional note..."
                    className="min-h-9 w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  />

                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    {allowed ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={!onDecision || isBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            submitDecision(item, "approve");
                          }}
                          className="inline-flex min-h-9 cursor-pointer items-center gap-1 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <Check className="size-3.5" aria-hidden="true" />
                          Approve
                        </button>
                        <button
                          type="button"
                          disabled={!onDecision || isBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            submitDecision(item, "deny");
                          }}
                          className="inline-flex min-h-9 cursor-pointer items-center gap-1 rounded-lg border border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] px-3 text-xs font-medium text-[var(--pw-token-danger-text)] transition-colors hover:border-[var(--pw-token-danger)]/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <X className="size-3.5" aria-hidden="true" />
                          Deny
                        </button>
                      </div>
                    ) : (
                      <span
                        data-permission-locked
                        className="inline-flex items-center gap-1 text-[11px] text-[var(--pw-token-warning-text)]"
                      >
                        <Lock className="size-3" aria-hidden="true" />
                        Owner or admin required
                      </span>
                    )}
                  </div>
                </article>
              );
            })
          )}
        </div>

        <footer className="flex items-center justify-between border-t border-border px-4 py-2.5 text-[11px] text-muted-foreground">
          <span className="font-mono">Esc close · A approve · D deny</span>
          <span className="font-mono tabular-nums">
            {approvals.length > 0 ? `${focusedIndex + 1}/${approvals.length}` : "0/0"}
          </span>
        </footer>
      </aside>
    </div>
  );
}
