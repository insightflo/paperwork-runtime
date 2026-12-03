import type { ApprovalComment } from "@paperclipai/shared";
import { Link } from "../lib/router";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { Identity } from "./Identity";
import { MarkdownBody } from "./MarkdownBody";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

export type ApprovalCommentWithAuthor = ApprovalComment & {
  authorName?: string | null;
  authorUserName?: string | null;
};

export function resolveApprovalCommentAuthorName(
  comment: ApprovalCommentWithAuthor,
  userNameById?: ReadonlyMap<string, string>,
): string {
  const direct = comment.authorName?.trim() || comment.authorUserName?.trim();
  if (direct) return direct;
  const mapped = comment.authorUserId && comment.authorUserId !== "local-board"
    ? userNameById?.get(comment.authorUserId)?.trim()
    : null;
  return mapped || "Board";
}

export function ApprovalComments({ comments, agentNameById, userNameById, commentBody, setCommentBody, isPending, onPost }: {
  comments: ApprovalCommentWithAuthor[]; agentNameById: Map<string, string>; userNameById?: ReadonlyMap<string, string>;
  commentBody: string; setCommentBody: (value: string) => void; isPending: boolean; onPost: () => void;
}) {
  const lang = useCompanyLanguage();
  return <div className="border border-border rounded-lg p-4 space-y-3">
    <h3 aria-live="polite" className="text-sm font-medium">{L(lang, { en: "Comments", ko: "댓글" })} ({comments.length})</h3>
    <div className="space-y-2">{comments.map((comment) => (
      <div key={comment.id} className="border border-border/60 rounded-md p-3">
        <div className="flex items-center justify-between mb-1">
          {comment.authorAgentId ? <Link to={`/agents/${comment.authorAgentId}`} className="hover:underline">
            <Identity name={agentNameById.get(comment.authorAgentId) ?? comment.authorAgentId.slice(0, 8)} size="sm" />
          </Link> : <Identity name={resolveApprovalCommentAuthorName(comment, userNameById)} size="sm" />}
          <span className="text-xs text-muted-foreground">{new Date(comment.createdAt).toLocaleString()}</span>
        </div>
        <MarkdownBody className="text-sm">{comment.body}</MarkdownBody>
      </div>
    ))}</div>
    <Textarea aria-label={L(lang, { en: "Approval comment", ko: "승인 댓글" })} value={commentBody} onChange={(e) => setCommentBody(e.target.value)} placeholder={L(lang, { en: "Add a comment...", ko: "메모를 입력하세요..." })} rows={3} />
    <div aria-live="polite" className="flex justify-end"><Button type="button" aria-label={L(lang, { en: "Post comment", ko: "댓글 게시" })} size="sm" onClick={onPost} disabled={!commentBody.trim() || isPending}>
      {isPending ? L(lang, { en: "Posting…", ko: "게시 중…" }) : L(lang, { en: "Post comment", ko: "댓글 게시" })}
    </Button></div>
  </div>;
}
