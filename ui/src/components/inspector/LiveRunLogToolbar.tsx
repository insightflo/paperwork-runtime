import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, Check, Copy, Search, X } from "lucide-react";
import { useOptionalToast } from "../../context/ToastContext";
import { cn } from "../../lib/utils";

export const INSPECT_LIVE_RUN_EVENT = "paperwork:inspect-live-run";
const INSPECTOR_TOGGLE_EVENT = "paperwork:toggle-inspector";
const PENDING_INSPECT_TTL_MS = 2_000;
let pendingInspectRun: { runId: string; ts: number } | null = null;

export function requestInspectLiveRun(runId: string) {
  if (!runId || typeof window === "undefined") return;
  pendingInspectRun = { runId, ts: Date.now() };
  const event = new CustomEvent(INSPECT_LIVE_RUN_EVENT, { detail: { runId }, cancelable: true });
  window.dispatchEvent(event);
  if (event.defaultPrevented) pendingInspectRun = null;
  else window.dispatchEvent(new CustomEvent(INSPECTOR_TOGGLE_EVENT));
}

export function consumePendingInspectRun(): string | null {
  const current = pendingInspectRun;
  pendingInspectRun = null;
  return current && Date.now() - current.ts <= PENDING_INSPECT_TTL_MS ? current.runId : null;
}

export function clearPendingInspectRun() {
  pendingInspectRun = null;
}

export type LiveLogLevelFilter = "all" | "error" | "warn";
const LEVEL_OPTIONS: ReadonlyArray<{ id: LiveLogLevelFilter; label: string; ariaLabel: string }> = [
  { id: "all", label: "All", ariaLabel: "전체 로그 필터" },
  { id: "error", label: "Error", ariaLabel: "에러 로그만 보기" },
  { id: "warn", label: "Warn", ariaLabel: "경고 로그만 보기" },
];
const ERROR_LINE_RE = /\b(?:error|err|fatal|exception|fail(?:ed)?|stderr|traceback|panic)\b/i;
const WARN_LINE_RE = /\b(?:warn(?:ing)?|deprecated|caution)\b/i;

export interface FilteredLiveLogResult {
  text: string;
  totalLines: number;
  matchedLines: number;
  isFiltered: boolean;
}

export function filterLiveLogText(content: string, searchQuery: string, level: LiveLogLevelFilter): FilteredLiveLogResult {
  const query = searchQuery.trim().toLowerCase();
  const isFiltered = level !== "all" || query.length > 0;
  if (!content) return { text: "", totalLines: 0, matchedLines: 0, isFiltered };
  const lines = content.split(/\r?\n/);
  if (!isFiltered) return { text: content, totalLines: lines.length, matchedLines: lines.length, isFiltered: false };
  const matched = lines.filter((line) => {
    if (level === "error" && !ERROR_LINE_RE.test(line)) return false;
    if (level === "warn" && !WARN_LINE_RE.test(line)) return false;
    return !query || line.toLowerCase().includes(query);
  });
  return { text: matched.join("\n"), totalLines: lines.length, matchedLines: matched.length, isFiltered: true };
}

export interface LiveRunLogToolbarProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  levelFilter: LiveLogLevelFilter;
  onLevelFilterChange: (level: LiveLogLevelFilter) => void;
  matchedLines: number;
  totalLines: number;
  isFiltered: boolean;
  autoFollow: boolean;
  onAutoFollowChange: (next: boolean) => void;
  onJumpToBottom: () => void;
  copyText: string;
}

export function LiveRunLogToolbar({
  searchQuery, onSearchChange, levelFilter, onLevelFilterChange,
  matchedLines, totalLines, isFiltered, autoFollow, onAutoFollowChange, onJumpToBottom, copyText,
}: LiveRunLogToolbarProps) {
  const toast = useOptionalToast();
  const [copied, setCopied] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
  }, []);

  const handleCopy = async () => {
    if (!copyText) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      setStatusMessage("로그를 복사했습니다.");
      toast?.pushToast({ title: "로그를 복사했습니다", tone: "success" });
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => { setCopied(false); resetTimerRef.current = null; }, 1800);
    } catch {
      setCopied(false);
      setStatusMessage("로그 복사에 실패했습니다.");
      toast?.pushToast({ title: "로그 복사에 실패했습니다", tone: "error" });
    }
  };

  const pillClass = (id: LiveLogLevelFilter, active: boolean) => cn(
    "rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold transition-colors duration-150",
    !active && "border-border bg-background/60 text-muted-foreground hover:bg-accent/60 hover:text-foreground",
    active && id === "error" && "border-destructive/40 bg-destructive/10 text-destructive",
    active && id === "warn" && "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-[var(--pw-amber)]",
    active && id === "all" && "border-primary/40 bg-primary/10 text-primary",
  );
  const iconBtnClass =
    "inline-flex size-6 items-center justify-center rounded-md border border-border bg-background/60 text-muted-foreground transition-colors duration-150 hover:bg-accent/60 hover:text-foreground disabled:opacity-50";

  return (
    <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-2 tabular-nums">
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" aria-hidden="true" />
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          aria-label="실시간 로그 검색"
          placeholder="로그 검색…"
          className="h-7 w-full rounded-md border border-input bg-background pl-7 pr-7 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        {searchQuery && (
          <button
            type="button"
            onClick={() => onSearchChange("")}
            aria-label="검색어 지우기"
            className="absolute right-1 inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div role="group" aria-label="로그 레벨 필터" className="flex items-center gap-1">
          {LEVEL_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              data-level-filter={opt.id}
              aria-pressed={levelFilter === opt.id}
              aria-label={opt.ariaLabel}
              onClick={() => onLevelFilterChange(opt.id)}
              className={pillClass(opt.id, levelFilter === opt.id)}
            >
              {opt.label}
            </button>
          ))}
          <span
            data-testid="live-log-match-count"
            aria-label={`일치 로그 ${matchedLines}줄 / 전체 ${totalLines}줄`}
            className="ml-1 font-mono text-[10px] tabular-nums text-muted-foreground"
          >
            {isFiltered ? `${matchedLines}/${totalLines}` : `${totalLines}줄`}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-pressed={autoFollow}
            aria-label="자동 스크롤 추적"
            onClick={() => onAutoFollowChange(!autoFollow)}
            className={cn(
              "rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium transition-colors duration-150",
              autoFollow ? "border-primary/40 bg-primary/10 text-primary" : "border-border bg-background/60 text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            자동 추적
          </button>
          <button type="button" onClick={onJumpToBottom} aria-label="로그 맨 아래로 이동" title="맨 아래로 이동" className={iconBtnClass}>
            <ArrowDownToLine className="size-3" aria-hidden="true" />
          </button>
          <button type="button" onClick={() => void handleCopy()} disabled={!copyText} aria-label="로그 복사" title="로그 복사" className={iconBtnClass}>
            {copied ? <Check className="size-3 text-emerald-600 dark:text-[var(--pw-lime)]" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
          </button>
        </div>
      </div>

      <span role="status" aria-live="polite" className="sr-only">{statusMessage}</span>
    </div>
  );
}
