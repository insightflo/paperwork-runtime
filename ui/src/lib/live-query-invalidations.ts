import { hashKey, type QueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "./queryKeys";

export const LIVE_INVALIDATION_COALESCE_MS = 200;

const ISSUE_LIVE_RUNS_ROOT_KEY = ["issues", "live-runs"] as const;
const ISSUE_ACTIVE_RUN_ROOT_KEY = ["issues", "active-run"] as const;

export interface LiveQueryInvalidationInput {
  queryKey: readonly unknown[];
}

export interface LiveQueryClient {
  invalidateQueries(input: LiveQueryInvalidationInput): unknown;
  getQueryData<T>(queryKey: readonly unknown[]): T | undefined;
}

export interface LiveQueryInvalidationBatcher {
  queryClient: LiveQueryClient;
  flush(): void;
  dispose(): void;
  pendingCount(): number;
}

export function createLiveQueryInvalidationBatcher(
  queryClient: QueryClient,
  windowMs: number = LIVE_INVALIDATION_COALESCE_MS,
): LiveQueryInvalidationBatcher {
  const pending = new Map<string, LiveQueryInvalidationInput>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size === 0) return;
    const batch = Array.from(pending.values());
    pending.clear();
    for (const input of batch) {
      void queryClient.invalidateQueries(input);
    }
  };

  const schedule = (input: LiveQueryInvalidationInput) => {
    if (disposed) return;
    pending.set(hashKey(input.queryKey), input);
    if (timer === null) {
      timer = setTimeout(flush, windowMs);
    }
  };

  const batchedQueryClient: LiveQueryClient = {
    invalidateQueries: schedule,
    getQueryData: <T>(queryKey: readonly unknown[]) => queryClient.getQueryData<T>(queryKey),
  };

  return {
    queryClient: batchedQueryClient,
    flush,
    dispose: () => {
      if (disposed) return;
      flush();
      disposed = true;
    },
    pendingCount: () => pending.size,
  };
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function resolveIssueQueryRefs(
  queryClient: LiveQueryClient,
  companyId: string,
  issueId: string,
  details: Record<string, unknown> | null,
): string[] {
  const refs = new Set<string>([issueId]);
  const detailIssue = queryClient.getQueryData<Issue>(queryKeys.issues.detail(issueId));
  const listIssues = queryClient.getQueryData<Issue[]>(queryKeys.issues.list(companyId));
  const detailsIdentifier =
    readString(details?.identifier) ??
    readString(details?.issueIdentifier);

  if (detailsIdentifier) refs.add(detailsIdentifier);

  if (detailIssue?.id) refs.add(detailIssue.id);
  if (detailIssue?.identifier) refs.add(detailIssue.identifier);

  const listIssue = listIssues?.find((issue) => {
    if (issue.id === issueId) return true;
    if (issue.identifier && issue.identifier === issueId) return true;
    if (detailsIdentifier && issue.identifier === detailsIdentifier) return true;
    return false;
  });
  if (listIssue?.id) refs.add(listIssue.id);
  if (listIssue?.identifier) refs.add(listIssue.identifier);

  return Array.from(refs);
}

export function invalidateHeartbeatQueries(
  queryClient: LiveQueryClient,
  companyId: string,
  payload: Record<string, unknown>,
) {
  queryClient.invalidateQueries({ queryKey: queryKeys.liveRuns(companyId) });
  queryClient.invalidateQueries({ queryKey: ISSUE_LIVE_RUNS_ROOT_KEY });
  queryClient.invalidateQueries({ queryKey: ISSUE_ACTIVE_RUN_ROOT_KEY });
  queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.heartbeatAttention(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.heartbeatStats(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.heartbeatCount(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.costs(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });

  const agentId = readString(payload.agentId);
  if (agentId) {
    queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(companyId, agentId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.heartbeatStats(companyId, agentId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.heartbeatCount(companyId, agentId) });
  }
}

export function invalidateActivityQueries(
  queryClient: LiveQueryClient,
  companyId: string,
  payload: Record<string, unknown>,
) {
  queryClient.invalidateQueries({ queryKey: queryKeys.activity(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(companyId) });
  queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });

  const entityType = readString(payload.entityType);
  const entityId = readString(payload.entityId);

  if (entityType === "issue") {
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.listTouchedByMe(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.listUnreadTouchedByMe(companyId) });
    if (entityId) {
      const details = readRecord(payload.details);
      const issueRefs = resolveIssueQueryRefs(queryClient, companyId, entityId, details);
      for (const ref of issueRefs) {
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(ref) });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(ref) });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(ref) });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.runs(ref) });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(ref) });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.attachments(ref) });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.approvals(ref) });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(ref) });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.activeRun(ref) });
      }
    }
    return;
  }

  if (entityType === "agent") {
    queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.org(companyId) });
    if (entityId) {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(entityId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(companyId, entityId) });
    }
    return;
  }

  if (entityType === "project") {
    queryClient.invalidateQueries({ queryKey: queryKeys.projects.list(companyId) });
    if (entityId) queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(entityId) });
    return;
  }

  if (entityType === "goal") {
    queryClient.invalidateQueries({ queryKey: queryKeys.goals.list(companyId) });
    if (entityId) queryClient.invalidateQueries({ queryKey: queryKeys.goals.detail(entityId) });
    return;
  }

  if (entityType === "approval") {
    queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(companyId) });
    return;
  }

  if (entityType === "join_request") {
    queryClient.invalidateQueries({ queryKey: queryKeys.access.joinRequests(companyId) });
    return;
  }

  if (entityType === "cost_event") {
    queryClient.invalidateQueries({ queryKey: queryKeys.costs(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.usageByProvider(companyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.usageWindowSpend(companyId) });
    // usageQuotaWindows is intentionally excluded: quota windows come from external provider
    // apis on a 5-minute poll and do not change in response to cost events logged by agents
    return;
  }

  if (entityType === "company") {
    queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
  }
}
