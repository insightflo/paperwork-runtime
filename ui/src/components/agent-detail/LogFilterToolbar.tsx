import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, Pause, Play, Search, X } from "lucide-react";
import type { HeartbeatRunEvent } from "@paperwork/shared";
import { cn } from "../../lib/utils";
import * as ToastContextModule from "../../context/ToastContext";
import { redactPathText, redactPathValue } from "../../pages/agent-detail-redaction";
import type { TranscriptMode } from "../transcript/RunTranscriptView";

export type LogStreamFilter = "all" | "stdout" | "stderr" | "system";
export type LogSeverityFilter = "all" | "error" | "warn";
export type RawLogLine = { ts: string; stream: "stdout" | "stderr" | "system"; chunk: string };

const STREAM_OPTIONS: readonly LogStreamFilter[] = ["all", "stdout", "stderr", "system"];
const SEVERITY_OPTIONS: readonly LogSeverityFilter[] = ["all", "error", "warn"];
const OPEN_MODAL_SELECTOR = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"]';
const WARN_RE = /\b(warn|warning|deprecated)\b/i;
const ERROR_RE = /\b(error|err|fatal|exception|panic|failed|traceback)\b/i;
const PILL_GROUP = "inline-flex items-center rounded-lg border border-border bg-muted/40 p-0.5";
const PILL_BASE = "rounded-md px-2 py-0.5 text-[11px] font-medium capitalize transition-colors";
const ACTION_BTN = "inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50";

function isEditableTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return true;
  return target instanceof Element && target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
}

export function inferLogSeverity(stream: string | null | undefined, text: string): "error" | "warn" | "info" {
  if (WARN_RE.test(text) && !ERROR_RE.test(text)) return "warn";
  if (ERROR_RE.test(text) || stream === "stderr") return "error";
  return "info";
}

function eventBodyText(evt: HeartbeatRunEvent, censorUsername: boolean): string {
  if (evt.message) return redactPathText(evt.message, censorUsername);
  return evt.payload ? JSON.stringify(redactPathValue(evt.payload, censorUsername)) : "";
}

export function filterLogLines(
  lines: RawLogLine[], stream: LogStreamFilter, severity: LogSeverityFilter, query: string, censorUsername: boolean,
): RawLogLine[] {
  const needle = query.trim().toLowerCase();
  return lines.filter((line) => {
    if (stream !== "all" && line.stream !== stream) return false;
    const text = redactPathText(line.chunk, censorUsername);
    if (severity !== "all" && inferLogSeverity(line.stream, text) !== severity) return false;
    return !needle || text.toLowerCase().includes(needle) || line.stream.includes(needle);
  });
}

export function filterRunEvents(
  events: HeartbeatRunEvent[], stream: LogStreamFilter, severity: LogSeverityFilter, query: string, censorUsername: boolean,
): HeartbeatRunEvent[] {
  const needle = query.trim().toLowerCase();
  return events.filter((evt) => {
    if (stream !== "all" && evt.stream !== stream) return false;
    const body = eventBodyText(evt, censorUsername);
    if (severity !== "all" && (evt.level ?? inferLogSeverity(evt.stream, body)) !== severity) return false;
    return !needle || `${evt.eventType} ${evt.stream ?? ""} ${evt.level ?? ""} ${body}`.toLowerCase().includes(needle);
  });
}

export function formatFilteredLogExcerpt(lines: RawLogLine[], events: HeartbeatRunEvent[], censorUsername: boolean): string {
  const out = lines.map((l) => `[${l.ts}] [${l.stream}] ${redactPathText(l.chunk, censorUsername)}`);
  for (const evt of events) {
    const tag = evt.level ? `${evt.stream ?? "event"}/${evt.level}` : (evt.stream ?? "event");
    out.push(`[${new Date(evt.createdAt).toISOString()}] [${tag}] ${eventBodyText(evt, censorUsername) || evt.eventType}`);
  }
  return out.join("\n");
}

export interface LogFilterToolbarProps {
  runId: string; transcriptCount: number; matchedCount: number; totalCount: number;
  transcriptMode: TranscriptMode; onTranscriptModeChange: (mode: TranscriptMode) => void;
  searchQuery: string; onSearchQueryChange: (value: string) => void;
  streamFilter: LogStreamFilter; onStreamFilterChange: (stream: LogStreamFilter) => void;
  severityFilter: LogSeverityFilter; onSeverityFilterChange: (severity: LogSeverityFilter) => void;
  isLive: boolean; isFollowing: boolean; onToggleAutoFollow: () => void; exportText: string;
}

function useSafeToast() {
  return Object.prototype.hasOwnProperty.call(ToastContextModule, "useOptionalToast")
    ? ToastContextModule.useOptionalToast()
    : null;
}

export function LogFilterToolbar({
  runId, transcriptCount, matchedCount, totalCount, transcriptMode, onTranscriptModeChange,
  searchQuery, onSearchQueryChange, streamFilter, onStreamFilterChange, severityFilter,
  onSeverityFilterChange, isLive, isFollowing, onToggleAutoFollow, exportText,
}: LogFilterToolbarProps) {
  const toast = useSafeToast();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const hasExport = exportText.trim().length > 0;

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target) || document.querySelector(OPEN_MODAL_SELECTOR)) return;
      e.preventDefault();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handleCopy = async () => {
    if (!hasExport || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(exportText);
      setCopied(true);
      setStatusMessage("Copied filtered log excerpt");
      toast?.pushToast({ title: "Copied filtered log excerpt", tone: "success" });
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setStatusMessage("Failed to copy log excerpt");
      toast?.pushToast({ title: "Failed to copy log excerpt", tone: "error" });
    }
  };

  const handleDownload = () => {
    if (!hasExport || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
    const url = URL.createObjectURL(new Blob([exportText], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `run-${runId.slice(0, 8)}-logs.txt`;
    link.click();
    URL.revokeObjectURL(url);
    setStatusMessage("Downloaded filtered log excerpt");
    toast?.pushToast({ title: "Downloaded filtered log excerpt", tone: "info" });
  };

  return (
    <div className="space-y-2 rounded-xl border border-border bg-card/80 p-2.5 tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">Transcript ({transcriptCount})</span>
          <span className="rounded-md bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums" aria-live="polite" data-testid="log-match-count">
            {matchedCount} / {totalCount} matches
          </span>
          {isLive && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium" style={{ color: "var(--pw-token-success-text)" }}>
              <span className="pw-live-dot" aria-hidden="true" />Live
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <div className={PILL_GROUP} role="group" aria-label="Transcript view mode">
            {(["nice", "raw"] as const).map((mode) => (
              <button key={mode} type="button" aria-pressed={transcriptMode === mode}
                className={cn(PILL_BASE, transcriptMode === mode ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")}
                onClick={() => onTranscriptModeChange(mode)}>{mode}</button>
            ))}
          </div>
          <button type="button" aria-pressed={isFollowing} aria-label={isFollowing ? "Pause auto-follow" : "Resume auto-follow"}
            className={cn(ACTION_BTN, isFollowing && "border-transparent font-semibold")}
            style={isFollowing ? { backgroundColor: "var(--pw-token-success-soft)", color: "var(--pw-token-success-text)" } : undefined}
            onClick={onToggleAutoFollow}>
            {isFollowing ? <Pause className="size-3" aria-hidden="true" /> : <Play className="size-3" aria-hidden="true" />}
            <span>{isFollowing ? "Following" : "Paused"}</span>
          </button>
          <button type="button" aria-label="Copy filtered log excerpt" className={ACTION_BTN} disabled={!hasExport} onClick={() => void handleCopy()}>
            {copied ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
          <button type="button" aria-label="Download filtered log excerpt" className={ACTION_BTN} disabled={!hasExport} onClick={handleDownload}>
            <Download className="size-3" aria-hidden="true" /><span>Download</span>
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-44 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input ref={searchInputRef} type="search" value={searchQuery} aria-label="Search logs" aria-keyshortcuts="/"
            placeholder="Search logs..." onChange={(e) => onSearchQueryChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { if (searchQuery) onSearchQueryChange(""); else e.currentTarget.blur(); } }}
            className="h-7 w-full rounded-md border border-border bg-background pl-7 pr-8 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
          {searchQuery ? (
            <button type="button" aria-label="Clear log search" onClick={() => onSearchQueryChange("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground">
              <X className="size-3" aria-hidden="true" />
            </button>
          ) : (
            <kbd aria-hidden="true" className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 rounded border border-border bg-muted/60 px-1 font-mono text-[10px] text-muted-foreground">/</kbd>
          )}
        </div>
        <div className={PILL_GROUP} role="group" aria-label="Filter by stream">
          {STREAM_OPTIONS.map((opt) => (
            <button key={opt} type="button" aria-pressed={streamFilter === opt} aria-label={`Stream ${opt}`}
              className={cn(PILL_BASE, streamFilter === opt ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")}
              onClick={() => onStreamFilterChange(opt)}>{opt}</button>
          ))}
        </div>
        <div className={PILL_GROUP} role="group" aria-label="Filter by severity">
          {SEVERITY_OPTIONS.map((opt) => {
            const active = severityFilter === opt;
            const toneStyle = active && opt === "error"
              ? { backgroundColor: "var(--pw-token-danger-soft)", color: "var(--pw-token-danger-text)" }
              : active && opt === "warn" ? { backgroundColor: "var(--pw-token-warning-soft)", color: "var(--pw-token-warning-text)" } : undefined;
            return (
              <button key={opt} type="button" aria-pressed={active} aria-label={`Severity ${opt}`}
                className={cn(PILL_BASE, active && opt === "all" ? "bg-card text-foreground shadow-xs" : !active && "text-muted-foreground hover:text-foreground")}
                style={toneStyle} onClick={() => onSeverityFilterChange(opt)}>{opt}</button>
            );
          })}
        </div>
      </div>
      <span className="sr-only" role="status" aria-live="polite">{statusMessage}</span>
    </div>
  );
}
