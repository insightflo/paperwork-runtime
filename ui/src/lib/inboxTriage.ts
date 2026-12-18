import type { Dispatch, SetStateAction } from "react";
import type { Approval, CompanyDefaultLanguage, Issue } from "@paperwork/shared";
import { approvalLabel } from "../components/ApprovalPayload";
import { ACTIONABLE_APPROVAL_STATUSES, readIssueIdFromRun, type InboxWorkItem } from "./inbox";
import { timeAgo } from "./timeAgo";

export type InboxCategoryFilter = "everything" | "issues_i_touched" | "join_requests" | "approvals" | "failed_runs" | "alerts";
/** Telemetry-strip filter keys; "none" shows everything. */
export type TelemetryFilter = "none" | "approvals" | "failed" | "joins" | "alerts" | "live";
export type SectionKey = "work_items" | "join_requests" | "alerts";

export type TriageItem = InboxWorkItem;
export type TriageKind = TriageItem["kind"];

/** Stable list/detail identity per work item. */
export function triageKey(item: TriageItem): string {
  if (item.kind === "issue") return `issue:${item.issue.id}`;
  if (item.kind === "approval") return `approval:${item.approval.id}`;
  return `run:${item.run.id}`;
}

/**
 * Archive (dismiss) key for an approval. Scoped to its current status so a
 * locally archived request that later changes state reappears in the triage
 * list instead of staying hidden.
 */
export function archivedApprovalKey(approval: Approval): string {
  return `approval:${approval.id}:${approval.status}`;
}

/** Approvals that can be decided right from the inbox (same rule as the old row). */
export function isDecidableApproval(approval: Approval): boolean {
  return approval.type !== "budget_override_required" && ACTIONABLE_APPROVAL_STATUSES.has(approval.status);
}

export interface TriageSummary {
  title: string;
  agent: string;
  time: string;
  unread: boolean;
  detailTo: string;
}

export function summarizeItem(item: TriageItem, lang: CompanyDefaultLanguage, agentName: (id: string | null) => string | null, issueById: Map<string, Issue>): TriageSummary {
  if (item.kind === "issue") {
    const issue = item.issue;
    return {
      title: issue.title,
      agent: agentName(issue.assigneeAgentId) ?? "Unassigned",
      time: issue.lastExternalCommentAt ? `commented ${timeAgo(issue.lastExternalCommentAt)}` : `updated ${timeAgo(issue.updatedAt)}`,
      unread: !!issue.isUnreadForMe,
      detailTo: `/issues/${issue.identifier ?? issue.id}`,
    };
  }
  if (item.kind === "approval") {
    const approval = item.approval;
    return {
      title: approvalLabel(approval.type, approval.payload, lang),
      agent: agentName(approval.requestedByAgentId) ?? (approval.requestedByUserId ? "Board member" : approval.requestedByPluginId ? "Plugin" : "System"),
      time: `updated ${timeAgo(approval.updatedAt)}`,
      unread: ACTIONABLE_APPROVAL_STATUSES.has(approval.status),
      detailTo: `/approvals/${approval.id}`,
    };
  }
  const run = item.run;
  const issueId = readIssueIdFromRun(run);
  const issue = issueId ? issueById.get(issueId) ?? null : null;
  return {
    title: issue ? `${issue.identifier ?? issue.id.slice(0, 8)} · ${issue.title}` : "Failed run",
    agent: agentName(run.agentId) ?? "Unknown agent",
    time: `failed ${timeAgo(run.createdAt)}`,
    unread: true,
    detailTo: `/agents/${run.agentId}/runs/${run.id}`,
  };
}

export function updateIdSet(setter: Dispatch<SetStateAction<Set<string>>>, ids: readonly string[], add: boolean) {
  if (ids.length === 0) return;
  setter((prev) => {
    const next = new Set(prev);
    for (const id of ids) {
      if (add) next.add(id);
      else next.delete(id);
    }
    return next;
  });
}
