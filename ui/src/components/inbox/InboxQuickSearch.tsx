import { useEffect, useRef } from "react";
import { Search, X } from "lucide-react";

const MODAL_SELECTOR = '[role="dialog"][data-state="open"], [aria-modal="true"]';

/** True when global Inbox shortcuts must pause (open modal or editable target). */
export function isInboxShortcutBlocked(target: EventTarget | null): boolean {
  if (typeof document !== "undefined" && document.querySelector(MODAL_SELECTOR)) return true;
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable || el.getAttribute?.("contenteditable") === "true") return true;
  if (typeof el.tagName === "string" && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
  return Boolean(el.closest?.('[contenteditable="true"]'));
}

/** Case-insensitive token match across a triage item's searchable text fields. */
export function matchesInboxSearch(textFields: (string | null | undefined)[], query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  const haystack = textFields.filter((f): f is string => typeof f === "string" && f.length > 0).join(" ").toLowerCase();
  return normalized.split(/\s+/).every((term) => haystack.includes(term));
}

interface InboxQuickSearchProps {
  value: string;
  onChange: (value: string) => void;
  matchCount: number;
  totalCount: number;
}

export function InboxQuickSearch({ value, onChange, matchCount, totalCount }: InboxQuickSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (event.key !== "/" || isInboxShortcutBlocked(event.target)) return;
      event.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            if (value.length > 0) onChange("");
            event.currentTarget.blur();
          }}
          aria-label="Filter inbox"
          placeholder="Filter inbox…"
          className="h-7 w-40 rounded-md border border-border/80 bg-background/80 pl-7 pr-6 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:w-48"
        />
        {value.length > 0 ? (
          <button
            type="button"
            onClick={() => { onChange(""); inputRef.current?.focus(); }}
            aria-label="Clear inbox filter"
            className="absolute right-1 inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        ) : (
          <kbd aria-hidden="true" className="pointer-events-none absolute right-1.5 rounded border border-border/80 bg-muted/60 px-1 font-mono text-[10px] leading-4 text-muted-foreground">/</kbd>
        )}
      </div>
      {value.trim().length > 0 && (
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums" aria-live="polite">{matchCount}/{totalCount}</span>
      )}
    </div>
  );
}
