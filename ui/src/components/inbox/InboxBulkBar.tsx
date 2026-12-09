import { Archive, Check, CheckCheck, Loader2, Minus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "../../lib/utils";

export const INBOX_BULK_CONCURRENCY = 5;

export interface BoundedSettledResult<T> {
  succeeded: T[];
  failed: Array<{ item: T; reason: unknown }>;
}

/** Execute async work across items in bounded parallel batches using Promise.allSettled. */
export async function runBoundedSettled<T>(
  items: readonly T[],
  worker: (item: T) => Promise<void>,
  concurrency = INBOX_BULK_CONCURRENCY,
): Promise<BoundedSettledResult<T>> {
  const succeeded: T[] = [];
  const failed: Array<{ item: T; reason: unknown }> = [];
  const batchSize = Math.max(1, concurrency);
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    const settled = await Promise.allSettled(chunk.map((item) => worker(item)));
    settled.forEach((result, idx) => {
      const item = chunk[idx]!;
      if (result.status === "fulfilled") succeeded.push(item);
      else failed.push({ item, reason: result.reason });
    });
  }
  return { succeeded, failed };
}

export interface InboxSelectCheckboxProps {
  checked: boolean | "mixed";
  ariaLabel: string;
  onToggle: (shiftKey: boolean) => void;
  testId?: string;
  className?: string;
}

export function InboxSelectCheckbox({ checked, ariaLabel, onToggle, testId, className }: InboxSelectCheckboxProps) {
  const active = checked === true || checked === "mixed";
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-testid={testId}
      onClick={(event) => { event.preventDefault(); event.stopPropagation(); onToggle(event.shiftKey); }}
      className={cn(
        "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background text-transparent hover:border-ring",
        className,
      )}
    >
      {checked === "mixed" ? <Minus className="size-3" aria-hidden="true" /> : checked ? <Check className="size-3" aria-hidden="true" /> : null}
    </button>
  );
}

export interface InboxBulkBarProps {
  selectedCount: number;
  archiveableCount: number;
  unreadIssueCount: number;
  canWrite?: boolean;
  isPending?: boolean;
  errorMessage?: string | null;
  onArchiveSelected: () => void;
  onMarkReadSelected?: () => void;
  onClear: () => void;
}

export function InboxBulkBar({
  selectedCount, archiveableCount, unreadIssueCount, canWrite, isPending = false,
  errorMessage = null, onArchiveSelected, onMarkReadSelected, onClear,
}: InboxBulkBarProps) {
  if (selectedCount === 0 || canWrite === false) return null;

  return (
    <div
      role="region"
      aria-label="Inbox bulk actions"
      aria-busy={isPending || undefined}
      data-testid="inbox-bulk-bar"
      className="sticky bottom-3 z-30 mx-auto flex w-fit max-w-full flex-wrap items-center gap-2 rounded-xl border border-border bg-card/95 px-3 py-2 text-card-foreground shadow-lg backdrop-blur-sm tabular-nums pb-[max(0.5rem,env(safe-area-inset-bottom))]"
    >
      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground tabular-nums" aria-live="polite">
        {isPending && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />}
        <span>{selectedCount} selected</span>
      </span>
      <span className="h-4 w-px bg-border" aria-hidden="true" />
      <Button
        type="button" variant="outline" size="sm" data-testid="inbox-bulk-archive"
        disabled={isPending || archiveableCount === 0}
        title={archiveableCount === 0 ? "Selected items are already read" : "Archive or dismiss selected items"}
        onClick={onArchiveSelected} className="h-8 gap-1.5 text-xs sm:h-7"
      >
        <Archive className="size-3.5" aria-hidden="true" />
        <span>Archive</span>
      </Button>
      {onMarkReadSelected && (
        <Button
          type="button" variant="outline" size="sm" data-testid="inbox-bulk-mark-read"
          disabled={isPending || unreadIssueCount === 0}
          title={unreadIssueCount === 0 ? "No unread issues selected" : "Mark selected issues as read"}
          onClick={onMarkReadSelected} className="h-8 gap-1.5 text-xs sm:h-7"
        >
          <CheckCheck className="size-3.5" aria-hidden="true" />
          <span>Mark read</span>
        </Button>
      )}
      <Button
        type="button" variant="ghost" size="sm" data-testid="inbox-bulk-clear"
        disabled={isPending} aria-label="Clear selection" onClick={onClear}
        className="h-8 gap-1 text-xs text-muted-foreground hover:text-foreground sm:h-7"
      >
        <span>Clear</span>
        <kbd aria-hidden="true" className="rounded border border-border bg-muted px-1 font-mono text-[10px]">Esc</kbd>
      </Button>
      {errorMessage && <span role="alert" className="text-xs font-medium text-destructive">{errorMessage}</span>}
    </div>
  );
}
