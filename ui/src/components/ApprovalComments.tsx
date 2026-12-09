import { useEffect, useRef } from "react";
import type { ApprovalComment } from "@paperwork/shared";
import { Link } from "../lib/router";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { Identity } from "./Identity";
import { MarkdownBody } from "./MarkdownBody";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

const DRAFT_KEY_PREFIX = "paperwork:approval-comment-draft:";
const readDraft = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const writeDraft = (key: string, value: string) => {
  try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch { /* ignore */ }
};
const pathApprovalId = () => (typeof window === "undefined" ? undefined : window.location.pathname.match(/\/approvals\/([^/?#]+)/)?.[1]);

export type ApprovalCommentWithAuthor = ApprovalComment & { authorName?: string | null; authorUserName?: string | null };

export function resolveApprovalCommentAuthorName(
  comment: ApprovalCommentWithAuthor,
  userNameById?: ReadonlyMap<string, string>,
): string {
  const direct = comment.authorName?.trim() || comment.authorUserName?.trim();
  if (direct) return direct;
  const mapped = comment.authorUserId && comment.authorUserId !== "local-board" ? userNameById?.get(comment.authorUserId)?.trim() : null;
  return mapped || "Board";
}

export function ApprovalComments({ approvalId, comments, agentNameById, userNameById, commentBody, setCommentBody, isPending, onPost }: {
  approvalId?: string; comments: ApprovalCommentWithAuthor[]; agentNameById: Map<string, string>; userNameById?: ReadonlyMap<string, string>;
  commentBody: string; setCommentBody: (value: string) => void; isPending: boolean; onPost: () => void;
}) {
  const lang = useCompanyLanguage();
  const resolvedId = approvalId ?? comments[0]?.approvalId ?? pathApprovalId();
  const storageKey = resolvedId ? `${DRAFT_KEY_PREFIX}${resolvedId}` : null;
  const bodyRef = useRef(commentBody);
  bodyRef.current = commentBody;
  const prevKeyRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const prev = prevKeyRef.current;
    if (prev === storageKey) return;
    prevKeyRef.current = storageKey;
    if (!storageKey) return;
    const saved = readDraft(storageKey);
    if (prev) setCommentBody(saved ?? "");
    else if (saved && !bodyRef.current) setCommentBody(saved);
  }, [storageKey, setCommentBody]);

  const handleChange = (next: string) => { setCommentBody(next); if (storageKey) writeDraft(storageKey, next); };
  const handlePost = () => { if (!commentBody.trim() || isPending) return; if (storageKey) writeDraft(storageKey, ""); onPost(); };

  return (
    <div className="border border-border rounded-lg p-4 space-y-3">
      <h3 aria-live="polite" className="text-sm font-medium">
        {L(lang, { en: "Comments", ko: "댓글" })} (<span className="tabular-nums">{comments.length}</span>)
      </h3>
      <div className="space-y-2">{comments.map((comment) => (
        <div key={comment.id} className="border border-border/60 rounded-md p-3">
          <div className="flex items-center justify-between mb-1">
            {comment.authorAgentId ? <Link to={`/agents/${comment.authorAgentId}`} className="rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <Identity name={agentNameById.get(comment.authorAgentId) ?? comment.authorAgentId.slice(0, 8)} size="sm" />
            </Link> : <Identity name={resolveApprovalCommentAuthorName(comment, userNameById)} size="sm" />}
            <span className="text-xs text-muted-foreground tabular-nums">{new Date(comment.createdAt).toLocaleString()}</span>
          </div>
          <MarkdownBody className="text-sm">{comment.body}</MarkdownBody>
        </div>
      ))}</div>
      <Textarea aria-label={L(lang, { en: "Approval comment", ko: "승인 댓글" })} value={commentBody} onChange={(e) => handleChange(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault(); e.stopPropagation(); handlePost();
          }
        }}
        placeholder={L(lang, { en: "Add a comment...", ko: "메모를 입력하세요..." })} rows={3} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums">{L(lang, { en: `${commentBody.length} chars`, ko: `${commentBody.length}자` })}</span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">⌘/Ctrl+Enter</kbd>
            <span>{L(lang, { en: "to post", ko: "게시" })}</span>
          </span>
        </div>
        <div aria-live="polite"><Button type="button" aria-label={L(lang, { en: "Post comment", ko: "댓글 게시" })} size="sm" onClick={handlePost} disabled={!commentBody.trim() || isPending}>
          {isPending ? L(lang, { en: "Posting…", ko: "게시 중…" }) : L(lang, { en: "Post comment", ko: "댓글 게시" })}
        </Button></div>
      </div>
    </div>
  );
}
