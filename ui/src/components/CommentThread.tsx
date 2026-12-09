import { memo, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import type { IssueComment, Agent } from "@paperwork/shared";
import { Button } from "@/components/ui/button";
import { Check, Copy, Paperclip } from "lucide-react";
import { Identity } from "./Identity";
import { InlineEntitySelector, type InlineEntityOption } from "./InlineEntitySelector";
import { MarkdownBody } from "./MarkdownBody";
import { MarkdownEditor, type MarkdownEditorRef, type MentionOption } from "./MarkdownEditor";
import { StatusBadge } from "./StatusBadge";
import { AgentIcon } from "./AgentIconPicker";
import { CommentThreadSearchBar, matchesCommentThreadFilter, type CommentThreadFilterKind } from "./comment-thread/CommentThreadSearchBar";
import { cn, formatDateTime } from "../lib/utils";
import { readPaperworkStorageItem, removePaperworkStorageItem, writePaperworkStorageItem } from "../lib/storage-keys";

interface CommentWithRunMeta extends IssueComment {
  runId?: string | null;
  runAgentId?: string | null;
}

interface LinkedRunItem {
  runId: string;
  status: string;
  agentId: string;
  createdAt: Date | string;
  startedAt: Date | string | null;
}

interface CommentReassignment {
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
}

interface CommentThreadProps {
  comments: CommentWithRunMeta[];
  linkedRuns?: LinkedRunItem[];
  companyId?: string | null;
  projectId?: string | null;
  onAdd: (body: string, reopen?: boolean, reassignment?: CommentReassignment) => Promise<void>;
  issueStatus?: string;
  agentMap?: Map<string, Agent>;
  imageUploadHandler?: (file: File) => Promise<string>;
  /** Callback to attach an image file to the parent issue (not inline in a comment). */
  onAttachImage?: (file: File) => Promise<void>;
  draftKey?: string;
  liveRunSlot?: React.ReactNode;
  enableReassign?: boolean;
  reassignOptions?: InlineEntityOption[];
  currentAssigneeValue?: string;
  suggestedAssigneeValue?: string;
  mentions?: MentionOption[];
  readOnly?: boolean;
  timelineClassName?: string;
}

const DRAFT_DEBOUNCE_MS = 800;

function saveDraft(draftKey: string, value: string) {
  if (value.trim()) writePaperworkStorageItem(draftKey, value);
  else removePaperworkStorageItem(draftKey);
}

function parseReassignment(target: string): CommentReassignment | null {
  if (!target || target === "__none__") return { assigneeAgentId: null, assigneeUserId: null };
  if (target.startsWith("agent:")) {
    const assigneeAgentId = target.slice("agent:".length);
    return assigneeAgentId ? { assigneeAgentId, assigneeUserId: null } : null;
  }
  if (target.startsWith("user:")) {
    const assigneeUserId = target.slice("user:".length);
    return assigneeUserId ? { assigneeAgentId: null, assigneeUserId } : null;
  }
  return null;
}

function CopyMarkdownButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      title="Copy as markdown" aria-label={copied ? "Copied" : "Copy as markdown"} aria-live="polite"
      onClick={() => {
        navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        });
      }}
    >
      {copied ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
    </button>
  );
}

type TimelineItem =
  | { kind: "comment"; id: string; createdAtMs: number; comment: CommentWithRunMeta }
  | { kind: "run"; id: string; createdAtMs: number; run: LinkedRunItem };

const RUN_LINK_CLASS = "inline-flex items-center rounded-md border border-border bg-muted/60 px-2 py-1 font-mono tabular-nums text-muted-foreground transition-colors hover:border-primary/40 hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const TimelineList = memo(function TimelineList({
  timeline,
  agentMap,
  highlightCommentId,
  isFiltered,
  onClearFilters,
}: {
  timeline: TimelineItem[];
  agentMap?: Map<string, Agent>;
  highlightCommentId?: string | null;
  isFiltered?: boolean;
  onClearFilters?: () => void;
}) {
  if (timeline.length === 0) {
    return (
      <div className="tactile-card flex flex-wrap items-center justify-between gap-2 p-3 text-sm text-muted-foreground">
        <p>{isFiltered ? "No matching comments or runs." : "No comments or runs yet."}</p>
        {isFiltered && onClearFilters && (
          <button
            type="button"
            onClick={onClearFilters}
            className="rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Clear filters
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {timeline.map((item) => {
        if (item.kind === "run") {
          const run = item.run;
          return (
            <div key={`run:${run.runId}`} className="tactile-card p-3 overflow-hidden min-w-0">
              <div className="flex items-center justify-between mb-2">
                <Link to={`/agents/${run.agentId}`} className="rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <Identity name={agentMap?.get(run.agentId)?.name ?? run.agentId.slice(0, 8)} size="sm" />
                </Link>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {formatDateTime(run.startedAt ?? run.createdAt)}
                </span>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Run</span>
                <Link to={`/agents/${run.agentId}/runs/${run.runId}`} className={RUN_LINK_CLASS}>
                  {run.runId.slice(0, 8)}
                </Link>
                <StatusBadge status={run.status} />
              </div>
            </div>
          );
        }

        const comment = item.comment;
        const isHighlighted = highlightCommentId === comment.id;
        return (
          <div
            key={comment.id}
            id={`comment-${comment.id}`}
            className={cn(
              "tactile-card p-3 overflow-hidden min-w-0 transition-colors duration-200",
              isHighlighted && "border-primary/50 bg-primary/5",
            )}
          >
            <div className="flex items-center justify-between mb-1">
              {comment.authorAgentId ? (
                <Link to={`/agents/${comment.authorAgentId}`} className="rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <Identity name={agentMap?.get(comment.authorAgentId)?.name ?? comment.authorAgentId.slice(0, 8)} size="sm" />
                </Link>
              ) : (
                <Identity name="You" size="sm" />
              )}
              <span className="flex items-center gap-1.5">
                <a
                  href={`#comment-${comment.id}`}
                  className="rounded text-xs tabular-nums text-muted-foreground transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {formatDateTime(comment.createdAt)}
                </a>
                <CopyMarkdownButton text={comment.body} />
              </span>
            </div>
            <MarkdownBody className="text-sm">{comment.body}</MarkdownBody>
            {comment.runId && (
              <div className="mt-2 pt-2 border-t border-border/60">
                {comment.runAgentId ? (
                  <Link to={`/agents/${comment.runAgentId}/runs/${comment.runId}`} className={cn(RUN_LINK_CLASS, "text-[10px]")}>
                    run {comment.runId.slice(0, 8)}
                  </Link>
                ) : (
                  <span className="inline-flex items-center rounded-md border border-border bg-muted/60 px-2 py-1 text-[10px] font-mono tabular-nums text-muted-foreground">
                    run {comment.runId.slice(0, 8)}
                  </span>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});

export function CommentThread({
  comments,
  linkedRuns = [],
  onAdd,
  agentMap,
  imageUploadHandler,
  onAttachImage,
  draftKey,
  liveRunSlot,
  enableReassign = false,
  reassignOptions = [],
  currentAssigneeValue = "",
  suggestedAssigneeValue,
  mentions: providedMentions,
  readOnly = false,
  timelineClassName,
}: CommentThreadProps) {
  const [body, setBody] = useState("");
  const [reopen, setReopen] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterKind, setFilterKind] = useState<CommentThreadFilterKind>("all");
  const effectiveSuggestedAssigneeValue = suggestedAssigneeValue ?? currentAssigneeValue;
  const [reassignTarget, setReassignTarget] = useState(effectiveSuggestedAssigneeValue);
  const [highlightCommentId, setHighlightCommentId] = useState<string | null>(null);
  const editorRef = useRef<MarkdownEditorRef>(null);
  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const location = useLocation();
  const hasScrolledRef = useRef(false);

  const timeline = useMemo<TimelineItem[]>(() => {
    const commentItems: TimelineItem[] = comments.map((comment) => ({
      kind: "comment", id: comment.id, createdAtMs: new Date(comment.createdAt).getTime(), comment,
    }));
    const runItems: TimelineItem[] = linkedRuns.map((run) => ({
      kind: "run", id: run.runId, createdAtMs: new Date(run.startedAt ?? run.createdAt).getTime(), run,
    }));
    return [...commentItems, ...runItems].sort((a, b) => {
      if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
      if (a.kind === b.kind) return a.id.localeCompare(b.id);
      return a.kind === "comment" ? -1 : 1;
    });
  }, [comments, linkedRuns]);

  const filteredTimeline = useMemo(() => timeline.filter((item) => {
    const text = item.kind === "comment"
      ? `${item.comment.body} ${item.comment.authorAgentId ? (agentMap?.get(item.comment.authorAgentId)?.name ?? item.comment.authorAgentId) : "you"} ${item.comment.runId ?? ""}`
      : `${item.run.runId} ${item.run.status} ${agentMap?.get(item.run.agentId)?.name ?? item.run.agentId}`;
    return matchesCommentThreadFilter(item.kind, text, filterKind, searchQuery);
  }), [timeline, filterKind, searchQuery, agentMap]);

  const mentions = useMemo<MentionOption[]>(() => {
    if (providedMentions) return providedMentions;
    if (!agentMap) return [];
    return Array.from(agentMap.values())
      .filter((a) => a.status !== "terminated")
      .map((a) => ({ id: a.id, name: a.name }));
  }, [agentMap, providedMentions]);

  useEffect(() => {
    if (!draftKey) return;
    setBody(readPaperworkStorageItem(draftKey) ?? "");
  }, [draftKey]);

  useEffect(() => {
    if (!draftKey) return;
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => saveDraft(draftKey, body), DRAFT_DEBOUNCE_MS);
  }, [body, draftKey]);

  useEffect(() => () => { if (draftTimer.current) clearTimeout(draftTimer.current); }, []);
  useEffect(() => { setReassignTarget(effectiveSuggestedAssigneeValue); }, [effectiveSuggestedAssigneeValue]);

  useEffect(() => {
    const hash = location.hash;
    if (!hash.startsWith("#comment-") || comments.length === 0 || hasScrolledRef.current) return;
    const commentId = hash.slice("#comment-".length);
    const el = document.getElementById(`comment-${commentId}`);
    if (el) {
      hasScrolledRef.current = true;
      setHighlightCommentId(commentId);
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      const timer = setTimeout(() => setHighlightCommentId(null), 3000);
      return () => clearTimeout(timer);
    }
  }, [location.hash, comments]);

  async function handleSubmit() {
    const trimmed = body.trim();
    if (!trimmed) return;
    const hasReassignment = enableReassign && reassignTarget !== currentAssigneeValue;
    const reassignment = hasReassignment ? parseReassignment(reassignTarget) : null;

    setSubmitting(true);
    setSubmitError(null);
    try {
      await onAdd(trimmed, reopen ? true : undefined, reassignment ?? undefined);
      setBody("");
      if (draftKey) removePaperworkStorageItem(draftKey);
      setReopen(true);
      setReassignTarget(effectiveSuggestedAssigneeValue);
    } catch (err) {
      setSubmitError(err instanceof Error && err.message ? err.message : "Failed to post comment. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAttachFile(evt: ChangeEvent<HTMLInputElement>) {
    const file = evt.target.files?.[0];
    if (!file) return;
    setAttaching(true);
    try {
      if (imageUploadHandler) {
        const url = await imageUploadHandler(file);
        const safeName = file.name.replace(/[[\]]/g, "\\$&");
        const markdown = `![${safeName}](${url})`;
        setBody((prev) => prev ? `${prev}\n\n${markdown}` : markdown);
      } else if (onAttachImage) {
        await onAttachImage(file);
      }
    } finally {
      setAttaching(false);
      if (attachInputRef.current) attachInputRef.current.value = "";
    }
  }

  const canSubmit = !submitting && !!body.trim();
  const isFiltered = searchQuery.trim().length > 0 || filterKind !== "all";
  const clearFilters = () => { setSearchQuery(""); setFilterKind("all"); };
  const renderAssigneeLabel = (option: InlineEntityOption) => {
    const agentId = option.id.startsWith("agent:") ? option.id.slice("agent:".length) : null;
    const agent = agentId ? agentMap?.get(agentId) : null;
    return (
      <>
        {agent ? <AgentIcon icon={agent.icon} className="size-3.5 shrink-0 text-muted-foreground" /> : null}
        <span className="truncate">{option.label}</span>
      </>
    );
  };

  return (
    <div className="space-y-4">
      <h3 aria-live="polite" className="flex items-center gap-2 text-sm font-semibold">
        <span>Comments &amp; Runs</span>
        <span className="rounded-full border border-border bg-muted px-2 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">{timeline.length}</span>
      </h3>

      {timeline.length > 0 && (
        <CommentThreadSearchBar
          query={searchQuery} onQueryChange={setSearchQuery} kind={filterKind} onKindChange={setFilterKind}
          totalCount={timeline.length} matchedCount={filteredTimeline.length}
          commentCount={comments.length} runCount={linkedRuns.length} onClear={clearFilters}
        />
      )}

      <div className={cn("space-y-4", timelineClassName)}>
        <TimelineList timeline={filteredTimeline} agentMap={agentMap} highlightCommentId={highlightCommentId} isFiltered={isFiltered} onClearFilters={clearFilters} />
        {liveRunSlot}
      </div>

      {readOnly ? null : (
      <div className="tactile-card space-y-2 p-3">
        <MarkdownEditor
          ref={editorRef} value={body}
          onChange={(next) => { setBody(next); if (submitError) setSubmitError(null); }}
          placeholder="Leave a comment..." mentions={mentions} onSubmit={handleSubmit}
          imageUploadHandler={imageUploadHandler} contentClassName="min-h-[60px] text-sm"
        />
        {submitError && (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">{submitError}</div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-3">
          {(imageUploadHandler || onAttachImage) && (
            <div className="mr-auto flex items-center gap-3">
              <input ref={attachInputRef} type="file" aria-label="Attach image" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={handleAttachFile} />
              <Button variant="ghost" size="icon-sm" onClick={() => attachInputRef.current?.click()} disabled={attaching} title="Attach image" type="button" aria-label={attaching ? "Attaching image..." : "Attach image"} aria-live="polite">
                <Paperclip className="size-4" aria-hidden="true" />
              </Button>
            </div>
          )}
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
            <input type="checkbox" checked={reopen} onChange={(e) => setReopen(e.target.checked)} className="rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
            Re-open
          </label>
          {enableReassign && reassignOptions.length > 0 && (
            <InlineEntitySelector
              value={reassignTarget} options={reassignOptions} placeholder="Assignee" noneLabel="No assignee"
              searchPlaceholder="Search assignees..." emptyMessage="No assignees found." onChange={setReassignTarget} className="text-xs h-8"
              renderTriggerValue={(option) => option ? renderAssigneeLabel(option) : <span className="text-muted-foreground">Assignee</span>}
              renderOption={(option) => option.id ? renderAssigneeLabel(option) : <span className="truncate">{option.label}</span>}
            />
          )}
          <span className="text-[11px] text-muted-foreground select-none" aria-hidden="true">⌘Enter</span>
          <Button type="button" aria-label={submitting ? "Posting..." : "Comment"} aria-live="polite" size="sm" disabled={!canSubmit} onClick={handleSubmit}>
            {submitting ? "Posting..." : "Comment"}
          </Button>
        </div>
      </div>
      )}
    </div>
  );
}
