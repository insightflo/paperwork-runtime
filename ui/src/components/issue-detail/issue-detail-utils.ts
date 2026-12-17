import type { ActivityEvent, Agent, Issue, IssueComment, Project } from "@paperwork/shared";
import type { RunForIssue } from "../../api/activity";
import type { MentionOption } from "../MarkdownEditor";
import { visibleRunCostUsd } from "../../lib/utils";

export const ACTION_LABELS: Record<string, string> = {
  "issue.created": "created the work item",
  "issue.updated": "updated the work item",
  "issue.checked_out": "checked out the work item",
  "issue.released": "released the work item",
  "issue.comment_added": "added a comment",
  "issue.attachment_added": "added an attachment",
  "issue.attachment_removed": "removed an attachment",
  "issue.document_created": "created a document",
  "issue.document_updated": "updated a document",
  "issue.document_deleted": "deleted a document",
  "issue.deleted": "deleted the work item",
  "agent.created": "created an agent",
  "agent.updated": "updated the agent",
  "agent.paused": "paused the agent",
  "agent.resumed": "resumed the agent",
  "agent.terminated": "terminated the agent",
  "heartbeat.invoked": "실행을 시작했습니다",
  "heartbeat.cancelled": "실행을 취소했습니다",
  "approval.created": "requested approval",
  "approval.approved": "approved",
  "approval.rejected": "rejected",
};

export function humanizeValue(value: unknown): string {
  if (typeof value !== "string") return String(value ?? "none");
  return value.replace(/_/g, " ");
}

const ISSUE_STATUS_LABELS: Record<string, string> = {
  backlog: "대기열",
  todo: "대기",
  in_progress: "진행 중",
  in_review: "검증 중",
  blocked: "차단됨",
  done: "완료",
  cancelled: "취소됨",
  canceled: "취소됨",
};

export function formatIssueStatusLabel(value: unknown): string {
  if (typeof value !== "string") return humanizeValue(value);
  return ISSUE_STATUS_LABELS[value] ?? humanizeValue(value);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function usageNumber(usage: Record<string, unknown> | null, ...keys: string[]) {
  if (!usage) return 0;
  for (const key of keys) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

export function isMarkdownFile(file: File) {
  const name = file.name.toLowerCase();
  return name.endsWith(".md") || name.endsWith(".markdown") || file.type === "text/markdown";
}

export function fileBaseName(filename: string) {
  return filename.replace(/\.[^.]+$/, "");
}

export function slugifyDocumentKey(input: string) {
  const slug = input.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "document";
}

export function titleizeFilename(input: string) {
  return input
    .split(/[-_ ]+/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function formatAction(action: string, details?: Record<string, unknown> | null): string {
  if (action === "issue.updated" && details) {
    const previous = (details._previous ?? {}) as Record<string, unknown>;
    const parts: string[] = [];
    if (details.status !== undefined) {
      const from = previous.status;
      parts.push(from
        ? `상태 변경: ${formatIssueStatusLabel(from)} → ${formatIssueStatusLabel(details.status)}`
        : `상태 변경: ${formatIssueStatusLabel(details.status)}`);
    }
    if (details.priority !== undefined) {
      const from = previous.priority;
      parts.push(from
        ? `changed the priority from ${humanizeValue(from)} to ${humanizeValue(details.priority)}`
        : `changed the priority to ${humanizeValue(details.priority)}`);
    }
    if (details.assigneeAgentId !== undefined || details.assigneeUserId !== undefined) {
      parts.push(details.assigneeAgentId || details.assigneeUserId ? "assigned the work item" : "unassigned the work item");
    }
    if (details.title !== undefined) parts.push("updated the title");
    if (details.description !== undefined) parts.push("updated the description");
    if (parts.length > 0) return parts.join(", ");
  }
  if ((action === "issue.document_created" || action === "issue.document_updated" || action === "issue.document_deleted") && details) {
    const key = typeof details.key === "string" ? details.key : "document";
    const title = typeof details.title === "string" && details.title ? ` (${details.title})` : "";
    return `${ACTION_LABELS[action] ?? action} ${key}${title}`;
  }
  return ACTION_LABELS[action] ?? action.replace(/[._]/g, " ");
}

export const isImageAttachment = (attachment: { contentType: string }) => attachment.contentType.startsWith("image/");

export function buildTimelineRuns(
  linkedRuns: RunForIssue[] | undefined,
  liveRuns: readonly { id: string }[] | undefined,
  activeRun: { id: string } | null | undefined,
) {
  const liveIds = new Set<string>();
  for (const run of liveRuns ?? []) liveIds.add(run.id);
  if (activeRun) liveIds.add(activeRun.id);
  if (liveIds.size === 0) return linkedRuns ?? [];
  return (linkedRuns ?? []).filter((run) => !liveIds.has(run.runId));
}

export function buildAgentMap(agents: readonly Agent[] | undefined) {
  const map = new Map<string, Agent>();
  for (const agent of agents ?? []) map.set(agent.id, agent);
  return map;
}

export function buildMentionOptions(agents: readonly Agent[] | undefined, orderedProjects: readonly Project[]) {
  const options: MentionOption[] = [];
  const activeAgents = [...(agents ?? [])]
    .filter((agent) => agent.status !== "terminated")
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const agent of activeAgents) options.push({ id: `agent:${agent.id}`, name: agent.name, kind: "agent" });
  for (const project of orderedProjects) {
    options.push({ id: `project:${project.id}`, name: project.name, kind: "project", projectId: project.id, projectColor: project.color });
  }
  return options;
}

export function buildChildIssues(allIssues: readonly Issue[] | undefined, issue: Issue | undefined) {
  if (!allIssues || !issue) return [];
  return allIssues
    .filter((child) => child.parentId === issue.id)
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}

export function buildCommentReassignOptions(agents: readonly Agent[] | undefined, currentUserId: string | null) {
  const options: Array<{ id: string; label: string; searchText?: string }> = [];
  const activeAgents = [...(agents ?? [])]
    .filter((agent) => agent.status !== "terminated")
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const agent of activeAgents) options.push({ id: `agent:${agent.id}`, label: agent.name });
  if (currentUserId) options.push({ id: `user:${currentUserId}`, label: "Me" });
  return options;
}

export function buildCommentsWithRunMeta(
  activity: readonly ActivityEvent[] | undefined,
  comments: readonly IssueComment[] | undefined,
  linkedRuns: readonly RunForIssue[] | undefined,
) {
  const runMetaByCommentId = new Map<string, { runId: string; runAgentId: string | null }>();
  const agentIdByRunId = new Map<string, string>();
  for (const run of linkedRuns ?? []) agentIdByRunId.set(run.runId, run.agentId);
  for (const evt of activity ?? []) {
    if (evt.action !== "issue.comment_added" || !evt.runId) continue;
    const details = evt.details ?? {};
    const commentId = typeof details["commentId"] === "string" ? details["commentId"] : null;
    if (!commentId || runMetaByCommentId.has(commentId)) continue;
    runMetaByCommentId.set(commentId, { runId: evt.runId, runAgentId: evt.agentId ?? agentIdByRunId.get(evt.runId) ?? null });
  }
  return (comments ?? []).map((comment) => {
    const meta = runMetaByCommentId.get(comment.id);
    return meta ? { ...comment, ...meta } : comment;
  });
}

export function summarizeIssueCost(linkedRuns: readonly RunForIssue[] | undefined) {
  let input = 0;
  let output = 0;
  let cached = 0;
  let cost = 0;
  let hasCost = false;
  let hasTokens = false;
  for (const run of linkedRuns ?? []) {
    const usage = asRecord(run.usageJson);
    const result = asRecord(run.resultJson);
    const runInput = usageNumber(usage, "inputTokens", "input_tokens");
    const runOutput = usageNumber(usage, "outputTokens", "output_tokens");
    const runCached = usageNumber(usage, "cachedInputTokens", "cached_input_tokens", "cache_read_input_tokens");
    const runCost = visibleRunCostUsd(usage, result);
    if (runCost > 0) hasCost = true;
    if (runInput + runOutput + runCached > 0) hasTokens = true;
    input += runInput;
    output += runOutput;
    cached += runCached;
    cost += runCost;
  }
  return { input, output, cached, cost, totalTokens: input + output, hasCost, hasTokens };
}

export type IssueCostSummary = ReturnType<typeof summarizeIssueCost>;
