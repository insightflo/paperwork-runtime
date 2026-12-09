import { Fragment, type ReactNode } from "react";
import { AlertTriangle, X } from "lucide-react";
import { Link } from "@/lib/router";
import { cn } from "../../lib/utils";

export const MAX_SNIPPET_CHARS = 6000;
export const MAX_SNIPPET_LINES = 240;
export const MAX_DESCRIPTION_CHARS = 4000;

export function clampText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… (truncated)` : text;
}

/** Diff/evidence block: mono, wrapped, with semantic +/- colours. */
export function EvidenceSnippet({ text, label }: { text: string; label: string }) {
  const lines = clampText(text, MAX_SNIPPET_CHARS).split("\n").slice(0, MAX_SNIPPET_LINES);
  return (
    <div className="min-w-0">
      <h4 className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </h4>
      <pre className="min-w-0 whitespace-pre-wrap rounded-[10px] border border-border/80 bg-muted/40 px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground/90 [overflow-wrap:anywhere] dark:bg-background/80">
        {lines.map((line, index) => (
          <span
            key={index}
            className={cn(
              "block",
              line.startsWith("+") && !line.startsWith("+++") && "text-emerald-600 dark:text-emerald-400",
              line.startsWith("-") && !line.startsWith("---") && "text-red-600 dark:text-red-400",
              (line.startsWith("@@") || line.startsWith("#")) && "text-muted-foreground",
            )}
          >
            {line || " "}
          </span>
        ))}
      </pre>
    </div>
  );
}

export function DetailFrom({ dotClass, children }: { dotClass: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
      <span className={cn("size-2 shrink-0 rounded-full", dotClass)} aria-hidden="true" />
      {children}
    </div>
  );
}

export function MetaGrid({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[minmax(0,5.5rem)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
      {rows.map(([label, value]) => (
        <Fragment key={label}>
          <dt className="truncate text-muted-foreground">{label}</dt>
          <dd className="min-w-0 truncate">{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

export function InboxAlertRow({
  to,
  tone,
  onDismiss,
  children,
}: {
  to: string;
  tone: "error" | "warn";
  onDismiss: () => void;
  children: ReactNode;
}) {
  return (
    <div className="group/alert relative flex items-center gap-3 px-4 py-3 transition-colors hover:bg-accent/50">
      <Link
        to={to}
        className="flex flex-1 cursor-pointer items-center gap-3 rounded-sm text-inherit no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <AlertTriangle
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0",
            tone === "error" ? "text-rose-600 dark:text-rose-400" : "text-amber-500 dark:text-amber-400",
          )}
        />
        <span className="text-sm">{children}</span>
      </Link>
      <button
        type="button"
        onClick={onDismiss}
        className="pw-hover-reveal flex items-center justify-center rounded-md p-1.5 text-muted-foreground opacity-100 transition-opacity hover:bg-accent hover:text-foreground sm:opacity-0 sm:group-hover/alert:opacity-100 sm:group-focus-within/alert:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Dismiss"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
