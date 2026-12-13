import type { Db } from "@paperwork/db";
import { badRequest } from "../errors.js";
import { issueService } from "./issues.js";

export const DEFAULT_INBOX_LITE_LIMIT = 50;
export const MAX_INBOX_LITE_LIMIT = 100;

const INVALID_LIMIT_MESSAGE = `limit must be an integer between 1 and ${MAX_INBOX_LITE_LIMIT}`;

type ListedIssueRow = Awaited<ReturnType<ReturnType<typeof issueService>["list"]>>[number];

export type AgentInboxLiteItem = Pick<
  ListedIssueRow,
  | "id"
  | "identifier"
  | "title"
  | "status"
  | "priority"
  | "projectId"
  | "goalId"
  | "parentId"
  | "updatedAt"
  | "activeRun"
>;

export function parseInboxLiteLimitQuery(raw: unknown): number {
  if (raw === undefined) return DEFAULT_INBOX_LITE_LIMIT;
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value >= 1 && value <= MAX_INBOX_LITE_LIMIT) {
      return value;
    }
  }
  throw badRequest(INVALID_LIMIT_MESSAGE);
}

export async function listAgentInboxLite(
  db: Db,
  input: { companyId: string; agentId: string; limit?: number },
): Promise<AgentInboxLiteItem[]> {
  const resolvedLimit = input.limit === undefined ? DEFAULT_INBOX_LITE_LIMIT : input.limit;
  if (
    typeof resolvedLimit !== "number" ||
    !Number.isSafeInteger(resolvedLimit) ||
    resolvedLimit < 1 ||
    resolvedLimit > MAX_INBOX_LITE_LIMIT
  ) {
    throw badRequest(INVALID_LIMIT_MESSAGE);
  }

  const rows = await issueService(db).list(input.companyId, {
    assigneeAgentId: input.agentId,
    status: "todo,in_progress,blocked",
    limit: resolvedLimit,
  });

  return rows.map((issue) => ({
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    status: issue.status,
    priority: issue.priority,
    projectId: issue.projectId,
    goalId: issue.goalId,
    parentId: issue.parentId,
    updatedAt: issue.updatedAt,
    activeRun: issue.activeRun,
  }));
}
