import { useEffect, useRef, useState } from "react";
import { Check, Copy, EyeOff, FileText, Link2, MoreHorizontal, Plus, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

function decodeEntities(text: string): string {
  if (typeof document === "undefined") return text;
  const el = document.createElement("textarea");
  el.innerHTML = text;
  return el.value;
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

export interface IssueIdBadgeProps {
  displayId: string;
  onCopied?: () => void;
  className?: string;
}

export function IssueIdBadge({ displayId, onCopied, className }: IssueIdBadgeProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const handleCopy = async () => {
    if (!(await copyText(displayId))) return;
    setCopied(true);
    onCopied?.();
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button type="button" aria-label={`Copy ID ${displayId}`} title={`Copy ${displayId}`} onClick={() => void handleCopy()}
      className={cn("inline-flex shrink-0 cursor-copy items-center gap-1 rounded px-1 py-0.5 font-mono text-xs text-muted-foreground tabular-nums transition-colors hover:bg-accent/50 hover:text-foreground", className)}>
      <span>{displayId}</span>
      {copied ? (
        <span role="status" className="inline-flex items-center gap-0.5 font-sans text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
          <Check className="size-3" aria-hidden="true" />Copied
        </span>
      ) : (
        <Copy className="size-3 opacity-60" aria-hidden="true" />
      )}
    </button>
  );
}

export interface IssueHeaderActionsProps {
  displayId: string;
  title: string;
  description?: string | null;
  canWrite: boolean;
  writeRequiredTitle: string;
  panelVisible: boolean;
  onCreateSubItem: () => void;
  onOpenMobileProps: () => void;
  onShowPanel: () => void;
  onHideIssue: () => void;
  onNotify?: (message: string) => void;
  showIdBadge?: boolean;
}

const MENU_ITEM = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent/50";

export function IssueHeaderActions({
  displayId, title, description, canWrite, writeRequiredTitle, panelVisible,
  onCreateSubItem, onOpenMobileProps, onShowPanel, onHideIssue, onNotify, showIdBadge = true,
}: IssueHeaderActionsProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [copiedMd, setCopiedMd] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const copyFullMarkdown = async () => {
    const md = `# ${displayId}: ${decodeEntities(title)}\n\n${decodeEntities(description ?? "")}`.trimEnd();
    if (!(await copyText(md))) return;
    setCopiedMd(true);
    onNotify?.("Copied to clipboard");
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopiedMd(false), 2000);
  };

  const runCopy = async (text: string, message: string) => {
    if (await copyText(text)) onNotify?.(message);
    setMoreOpen(false);
  };

  return (
    <div className="ml-auto flex shrink-0 items-center gap-1.5">
      {showIdBadge && <IssueIdBadge displayId={displayId} onCopied={() => onNotify?.(`Copied ${displayId}`)} />}
      <Button type="button" aria-label="Sub-item" size="sm"
        className="h-7 shrink-0 bg-cyan-600 px-2.5 text-xs font-semibold text-white hover:bg-cyan-500 disabled:cursor-not-allowed disabled:opacity-50"
        onClick={onCreateSubItem} disabled={!canWrite}
        title={!canWrite ? "Member, admin, or owner role required to create work items" : undefined}>
        <Plus className="size-3.5 sm:mr-1" aria-hidden="true" /><span className="hidden sm:inline">Sub-item</span>
      </Button>
      <Button type="button" aria-label="Copy work item as markdown" variant="ghost" size="icon-xs"
        onClick={() => void copyFullMarkdown()} title="Copy work item as markdown">
        {copiedMd ? <Check className="size-4 text-emerald-500" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
      </Button>
      <Button type="button" aria-label="Properties" variant="ghost" size="icon-xs" className="md:hidden" onClick={onOpenMobileProps} title="Properties">
        <SlidersHorizontal className="size-4" aria-hidden="true" />
      </Button>
      <Button type="button" aria-label="Show properties" tabIndex={panelVisible ? -1 : undefined} variant="ghost" size="icon-xs"
        className={cn("hidden shrink-0 transition-opacity duration-200 md:inline-flex", panelVisible ? "pointer-events-none w-0 overflow-hidden opacity-0" : "opacity-100")}
        onClick={onShowPanel} title="Show properties">
        <SlidersHorizontal className="size-4" aria-hidden="true" />
      </Button>
      <Popover open={moreOpen} onOpenChange={setMoreOpen}>
        <PopoverTrigger asChild>
          <Button type="button" aria-label="More work item actions" variant="ghost" size="icon-xs" className="shrink-0">
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-48 p-1" align="end">
          <button type="button" className={MENU_ITEM} onClick={() => void runCopy(displayId, `Copied ${displayId}`)}>
            <Copy className="size-3.5 text-muted-foreground" aria-hidden="true" />Copy ID
          </button>
          <button type="button" className={MENU_ITEM} onClick={() => void runCopy(typeof window !== "undefined" ? window.location.href : "", "Copied link")}>
            <Link2 className="size-3.5 text-muted-foreground" aria-hidden="true" />Copy Link
          </button>
          <button type="button" className={MENU_ITEM} onClick={() => void runCopy(`[${displayId}] ${decodeEntities(title)}`, "Copied markdown")}>
            <FileText className="size-3.5 text-muted-foreground" aria-hidden="true" />Copy Markdown
          </button>
          <div role="separator" className="my-1 h-px bg-border" />
          <button type="button" className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-destructive hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50"
            onClick={() => { onHideIssue(); setMoreOpen(false); }} disabled={!canWrite} title={!canWrite ? writeRequiredTitle : undefined}>
            <EyeOff className="size-3.5" aria-hidden="true" />Hide this Work Item
          </button>
        </PopoverContent>
      </Popover>
    </div>
  );
}
