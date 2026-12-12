import { useEffect, useRef, useState } from "react";
import { ArrowRight, Bot, Check, Clock, Copy, Lock, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { CAPABILITY_CATALOG } from "../../lib/bot-copy";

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
  onDecision?: (approvalId: string, decision: "approve" | "deny", note?: string) => Promise<unknown> | void;
}

export type ApprovalRiskLevel = "high" | "medium" | "low";

const CATALOG_BY_KEY = new Map(CAPABILITY_CATALOG.map((item) => [item.key, item]));
const RISK_META: Readonly<Record<ApprovalRiskLevel, { label: string; className: string }>> = {
  high: { label: "높음", className: "border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]" },
  medium: { label: "보통", className: "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]" },
  low: { label: "낮음", className: "border-border bg-muted text-muted-foreground" },
};

export function classifyApprovalRisk(capabilityKey?: string | null, action = ""): ApprovalRiskLevel {
  const signal = `${capabilityKey ?? ""} ${action}`.toLowerCase();
  if (/(exec|write|shell|delete)/.test(signal)) return "high";
  if (/(send|update|triage|sync)/.test(signal)) return "medium";
  return "low";
}

function resolveCapabilityDisplay(item: ApprovalQueueItem) {
  const rawKey = item.capabilityKey?.trim() || null;
  const catalog = (rawKey ? CATALOG_BY_KEY.get(rawKey) : undefined)
    ?? CAPABILITY_CATALOG.find((c) => item.action.includes(c.key));
  return { title: catalog?.label ?? rawKey ?? item.action, key: rawKey ?? catalog?.key ?? null, description: catalog?.description ?? null };
}

function formatAge(requestedAt: string, nowMs: number): string {
  const parsed = Date.parse(requestedAt);
  if (Number.isNaN(parsed)) return "방금 전";
  const sec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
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
  open, approvals, canAdmin = false, viewerId, viewerName,
  busyApprovalId = null, now, onClose, onDecision,
}: ApprovalQueueDrawerProps) {
  const drawerRef = useRef<HTMLElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const nowMs = now ?? Date.now();

  useFocusTrap({ open, containerRef: drawerRef, onClose, initialFocusRef: closeBtnRef });

  useEffect(() => {
    if (approvals.length === 0) setFocusedIndex(0);
    else if (focusedIndex >= approvals.length) setFocusedIndex(approvals.length - 1);
  }, [approvals.length, focusedIndex]);

  useEffect(() => () => { if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current); }, []);

  const submitDecision = (item: ApprovalQueueItem, decision: "approve" | "deny") => {
    if (!onDecision || busyApprovalId !== null) return;
    if (!canDecideOwnerApproval(item, { canAdmin, viewerId, viewerName })) return;
    const trimmed = notes[item.id]?.trim();
    if (trimmed) void onDecision(item.id, decision, trimmed);
    else void onDecision(item.id, decision);
  };

  const shortcutRef = useRef({ approvals, focusedIndex, submitDecision });
  shortcutRef.current = { approvals, focusedIndex, submitDecision };

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
      const { approvals: list, focusedIndex: idx, submitDecision: submit } = shortcutRef.current;
      if (list.length === 0) return;
      if (e.key === "ArrowDown" || e.key === "j") { e.preventDefault(); setFocusedIndex((cur) => (cur + 1) % list.length); return; }
      if (e.key === "ArrowUp" || e.key === "k") { e.preventDefault(); setFocusedIndex((cur) => (cur - 1 + list.length) % list.length); return; }
      const active = list[idx];
      if (!active) return;
      if (e.key === "a" || e.key === "A") { e.preventDefault(); submit(active, "approve"); }
      else if (e.key === "d" || e.key === "D") { e.preventDefault(); submit(active, "deny"); }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open]);

  const copyApprovalInfo = async (item: ApprovalQueueItem) => {
    const cap = resolveCapabilityDisplay(item);
    const summary = `[승인 요청] ${item.botName} · ${cap.title} | 요청자: ${item.fromUserName} → 대상 단말: ${item.toTerminalName} (소유자: ${item.toOwnerName}) | 내용: ${item.action}`;
    try { await navigator.clipboard?.writeText(summary); } catch { /* noop */ }
    setCopiedId(item.id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 2000);
  };

  if (!open) return null;

  return (
    <div
      data-approval-drawer-backdrop
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-foreground/45 backdrop-blur-[2px] md:items-stretch md:justify-end"
    >
      <aside
        ref={drawerRef} role="dialog" aria-modal="true" aria-label="Pending Owner Approvals"
        className="tactile-card flex max-h-[85dvh] w-full flex-col rounded-t-2xl rounded-b-none border-t border-border bg-card pb-[env(safe-area-inset-bottom)] text-card-foreground shadow-2xl md:h-dvh md:max-h-none md:max-w-md md:rounded-none md:border-t-0 md:border-l"
      >
        <div className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-border md:hidden" aria-hidden="true" />
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldCheck className="size-4 shrink-0 text-[var(--pw-token-warning)]" aria-hidden="true" />
            <h2 className="truncate text-balance text-sm font-semibold text-foreground">Pending Owner Approvals</h2>
            <span className="rounded-full border border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-[var(--pw-token-warning-text)]">
              {approvals.length}
            </span>
          </div>
          <button
            ref={closeBtnRef} type="button" aria-label="Close approvals drawer" onClick={onClose}
            className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain p-4">
          {approvals.length === 0 ? (
            <div className="rounded-xl border border-border bg-muted/60 p-4 text-center text-pretty text-xs text-muted-foreground">
              현재 처리 대기 중인 승인 요청이 없습니다.
            </div>
          ) : (
            approvals.map((item, idx) => {
              const focused = idx === focusedIndex;
              const allowed = canDecideOwnerApproval(item, { canAdmin, viewerId, viewerName });
              const isBusy = busyApprovalId !== null;
              const cap = resolveCapabilityDisplay(item);
              const risk = classifyApprovalRisk(item.capabilityKey, item.action);
              const riskMeta = RISK_META[risk];

              return (
                <article
                  key={item.id} data-approval-card={item.id} data-focused={focused || undefined}
                  onClick={() => setFocusedIndex(idx)}
                  className={`tactile-card space-y-2.5 rounded-2xl border p-3 text-xs transition-colors ${
                    focused ? "border-primary/50 bg-primary/5 ring-1 ring-primary/25" : "border-border bg-muted/45 hover:border-foreground/25"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Bot className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                        <span className="truncate font-semibold text-foreground">{cap.title}</span>
                        <span data-risk-level={risk} className={`inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${riskMeta.className}`}>
                          <ShieldAlert className="size-2.5" aria-hidden="true" />위험 {riskMeta.label}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="font-medium text-foreground">{item.botName}</span>
                        {cap.key && <code className="rounded border border-border bg-card px-1 py-0.25 font-mono text-[10px] text-muted-foreground">{cap.key}</code>}
                      </div>
                    </div>
                    <span title={item.requestedAt} className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                      <Clock className="size-3" aria-hidden="true" />{formatAge(item.requestedAt, nowMs)}
                    </span>
                  </div>

                  <div data-approval-flow className="flex flex-wrap items-center gap-1.5 rounded-sm border border-border/80 bg-background/70 px-2.5 py-1.5 text-[11px]">
                    <span className="text-muted-foreground">요청자</span>
                    <span className="font-semibold text-foreground">{item.fromUserName}</span>
                    <ArrowRight className="size-3 text-muted-foreground" aria-hidden="true" />
                    <span className="text-muted-foreground">대상 단말</span>
                    <span className="font-semibold text-primary">{item.toTerminalName}</span>
                    <span className="text-muted-foreground">({item.toOwnerName})</span>
                  </div>

                  <div data-approval-context className="space-y-0.5 rounded-sm border border-border/70 bg-card/80 px-2.5 py-1.5 text-[11px]">
                    <p className="font-medium text-foreground text-pretty">{item.action}</p>
                    {cap.description && <p className="text-muted-foreground text-pretty">{cap.description}</p>}
                  </div>

                  <input
                    type="text" aria-label={`Decision note for ${item.botName}`} value={notes[item.id] ?? ""}
                    onChange={(e) => setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                    onClick={(e) => e.stopPropagation()} disabled={!allowed || isBusy} placeholder="승인/거절 사유 메모 (선택)..."
                    className="min-h-9 w-full rounded-sm border border-input bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  />

                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    {allowed ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button" disabled={!onDecision || isBusy}
                          onClick={(e) => { e.stopPropagation(); submitDecision(item, "approve"); }}
                          className="inline-flex min-h-9 cursor-pointer items-center gap-1 rounded-sm bg-primary px-3 text-xs font-semibold text-primary-foreground transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <Check className="size-3.5" aria-hidden="true" />Approve
                        </button>
                        <button
                          type="button" disabled={!onDecision || isBusy}
                          onClick={(e) => { e.stopPropagation(); submitDecision(item, "deny"); }}
                          className="inline-flex min-h-9 cursor-pointer items-center gap-1 rounded-sm border border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] px-3 text-xs font-medium text-[var(--pw-token-danger-text)] transition-colors hover:border-[var(--pw-token-danger)]/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <X className="size-3.5" aria-hidden="true" />Deny
                        </button>
                      </div>
                    ) : (
                      <div className="flex w-full flex-wrap items-center justify-between gap-2">
                        <span data-permission-locked className="inline-flex items-center gap-1 text-[11px] text-[var(--pw-token-warning-text)]">
                          <Lock className="size-3 shrink-0" aria-hidden="true" />소유자({item.toOwnerName})만 승인할 수 있습니다
                        </span>
                        <button
                          type="button" data-copy-approval-info={item.id}
                          onClick={(e) => { e.stopPropagation(); void copyApprovalInfo(item); }}
                          className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {copiedId === item.id ? <Check className="size-3 text-[var(--pw-token-success-text)]" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                          {copiedId === item.id ? "복사됨" : "요청 정보 복사"}
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })
          )}
        </div>

        <footer className="flex items-center justify-between border-t border-border px-4 py-2.5 text-[11px] text-muted-foreground">
          <span className="font-mono">A 승인 · D 거절 · J/K 이동 · Esc 닫기</span>
          <span className="font-mono tabular-nums">
            {approvals.length > 0 ? `${focusedIndex + 1}/${approvals.length}` : "0/0"}
          </span>
        </footer>
      </aside>
    </div>
  );
}
