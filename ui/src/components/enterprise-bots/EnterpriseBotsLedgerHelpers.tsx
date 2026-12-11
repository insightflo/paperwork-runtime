import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Bot, Cpu, MessageSquare, MoreHorizontal, Plus, Terminal, Trash2, X } from "lucide-react";
import type { EnterpriseBotTeam } from "../../api/enterprise-bots";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { BOT_CTA, BOT_EMPTY_COPY } from "../../lib/bot-copy";
import { ACTION_BTN_CLASS, DANGER_BTN_CLASS, PANEL_CLASS, PRIMARY_BTN_CLASS, type BotKind, type CockpitTab, type TerminalKind } from "./enterprise-bots-view-types";

const EMPTY_PRIMARY_CTA: Readonly<Record<CockpitTab, string>> = { bots: "첫 팀 봇 만들기", terminals: "워커 노드 등록", channels: "협업 채널 연결" };
const BOT_STARTER_PRESETS = ["리서치 봇", "배포 승인 봇", "고객 응답 봇"] as const;

export function useIsDesktopXl(): boolean {
  const query = "(min-width: 1280px)";
  const read = () => (typeof window === "undefined" || typeof window.matchMedia !== "function" ? true : window.matchMedia(query).matches);
  const [desktop, setDesktop] = useState<boolean>(read);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(query);
    setDesktop(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setDesktop(e.matches);
    mql.addEventListener?.("change", onChange);
    return () => mql.removeEventListener?.("change", onChange);
  }, []);
  return desktop;
}

export function useLedgerKeyNav(opts: { enabled: boolean; ids: string[]; currentId?: string; listRef: RefObject<HTMLDivElement | null>; onPick: (id: string) => void }) {
  const { enabled, ids, currentId, listRef, onPick } = opts;
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  useEffect(() => {
    if (!enabled || ids.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || (e.key !== "j" && e.key !== "k")) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;
      e.preventDefault();
      const idx = ids.indexOf(currentId ?? "");
      const nextIdx = e.key === "j" ? Math.min(ids.length - 1, (idx < 0 ? 0 : idx) + 1) : Math.max(0, (idx < 0 ? 0 : idx) - 1);
      const nextId = ids[nextIdx];
      if (!nextId) return;
      pickRef.current(nextId);
      listRef.current?.querySelector<HTMLButtonElement>(`[data-ledger-row="${nextId}"]`)?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, ids, currentId, listRef]);
}

export function BotKindIcon({ kind, className = "size-4 shrink-0 text-primary" }: { kind: BotKind | TerminalKind | "channel"; className?: string }) {
  if (kind === "personal_terminal") return <Terminal className={className} aria-hidden />;
  if (kind === "worker_node" || kind === "company") return <Cpu className={className} aria-hidden />;
  if (kind === "team" || kind === "channel") return <MessageSquare className={className} aria-hidden />;
  return <Bot className={className} aria-hidden />;
}

export interface EnterpriseBotsEmptyLedgerProps {
  tab: CockpitTab; hasQuery: boolean; onPrimaryAction: () => void; onSelectPreset?: (presetName: string) => void; onResetSearch?: () => void;
}

export function EnterpriseBotsEmptyLedger({ tab, hasQuery, onPrimaryAction, onSelectPreset, onResetSearch }: EnterpriseBotsEmptyLedgerProps) {
  return (
    <div data-testid="enterprise-bots-empty-ledger" className="flex flex-col items-center justify-center gap-3 px-4 py-10 text-center">
      <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-muted/50 text-primary">
        <BotKindIcon kind={tab === "bots" ? "personal" : tab === "terminals" ? "worker_node" : "channel"} className="size-5" />
      </div>
      <p className="max-w-sm text-xs leading-5 text-muted-foreground text-pretty">
        {hasQuery ? "조건에 맞는 항목이 없습니다. 검색어를 바꾸거나 필터를 초기화해 보세요." : BOT_EMPTY_COPY[tab]}
      </p>
      {hasQuery && onResetSearch ? (
        <button type="button" onClick={onResetSearch} className={ACTION_BTN_CLASS}>검색어 초기화</button>
      ) : (
        <div className="flex flex-col items-center gap-2.5">
          <button type="button" data-empty-primary-cta onClick={onPrimaryAction} className={`${PRIMARY_BTN_CLASS} min-h-11 sm:min-h-8`}>
            <Plus className="size-3.5" aria-hidden />{EMPTY_PRIMARY_CTA[tab]}
          </button>
          {tab === "bots" && (
            <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1" role="group" aria-label="추천 시작 템플릿">
              {BOT_STARTER_PRESETS.map((preset) => (
                <button key={preset} type="button" data-starter-preset={preset} onClick={() => (onSelectPreset ? onSelectPreset(preset) : onPrimaryAction())} className="inline-flex min-h-8 cursor-pointer items-center rounded-full border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {preset}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface TeamOverflowDeleteDialogProps {
  team: EnterpriseBotTeam; busy: boolean; onConfirmDelete: (teamId: string) => void;
}

export function TeamOverflowDeleteDialog({ team, busy, onConfirmDelete }: TeamOverflowDeleteDialogProps) {
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useEffect(() => { setOpen(false); }, [team.id]);
  useFocusTrap({ open, containerRef: dialogRef, onClose: () => setOpen(false), initialFocusRef: cancelRef });

  return (
    <>
      <button type="button" data-team-overflow={team.id} data-delete-team={team.id} aria-haspopup="dialog" aria-expanded={open} disabled={busy} onClick={() => setOpen(true)} className={`${ACTION_BTN_CLASS} shrink-0`}>
        <MoreHorizontal className="size-3.5" aria-hidden />팀 관리
      </button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <button type="button" aria-label="팀 관리 대화상자 닫기" onClick={() => setOpen(false)} className="fixed inset-0 bg-foreground/45" />
          <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} data-team-delete-dialog={team.id} className={`${PANEL_CLASS} relative z-10 w-full max-w-sm space-y-3.5 p-5 shadow-lg`}>
            <div className="flex items-start justify-between gap-2 border-b border-border pb-2.5">
              <h2 id={titleId} className="text-sm font-semibold text-foreground text-balance">팀 삭제 확인</h2>
              <button type="button" aria-label="팀 삭제 대화상자 닫기" onClick={() => setOpen(false)} className={ACTION_BTN_CLASS}><X className="size-3.5" aria-hidden /></button>
            </div>
            <p className="text-xs leading-5 text-muted-foreground text-pretty">
              <span className="font-semibold text-foreground">"{team.name}"</span> 팀을 삭제하면 팀 필터 목록에서 제거되며 복구할 수 없습니다.
            </p>
            <div className="flex justify-end gap-2 border-t border-border pt-3">
              <button ref={cancelRef} type="button" onClick={() => setOpen(false)} className={ACTION_BTN_CLASS}>{BOT_CTA.cancel}</button>
              <button type="button" data-confirm-delete-team disabled={busy} onClick={() => { setOpen(false); onConfirmDelete(team.id); }} className={DANGER_BTN_CLASS}>
                <Trash2 className="size-3.5" aria-hidden />팀 삭제
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export interface MobileInspectorDrawerProps {
  open: boolean; title: string; ariaLabel: string; onClose: () => void; children: ReactNode;
}

export function MobileInspectorDrawer({ open, title, ariaLabel, onClose, children }: MobileInspectorDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useFocusTrap({ open, containerRef: panelRef, onClose, initialFocusRef: closeRef });
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end xl:hidden">
      <button type="button" aria-label="상세 패널 닫기" onClick={onClose} className="fixed inset-0 bg-foreground/45" />
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label={ariaLabel} data-testid="mobile-inspector-drawer" className="relative z-10 flex h-dvh w-full max-w-lg flex-col border-l border-border bg-card shadow-lg">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <span className="min-w-0 truncate text-sm font-semibold text-foreground text-balance">{title}</span>
          <button ref={closeRef} type="button" aria-label="상세 패널 닫기" onClick={onClose} className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-background text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <section aria-label={ariaLabel} className="min-h-0 flex-1 overflow-y-auto p-4">{children}</section>
      </div>
    </div>
  );
}
