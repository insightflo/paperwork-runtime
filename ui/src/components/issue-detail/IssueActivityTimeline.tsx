import type { ActivityEvent, Agent } from "@paperwork/shared";
import type { RunForIssue } from "../../api/activity";
import { formatTokens, relativeTime } from "../../lib/utils";
import { Identity } from "../Identity";
import { formatAction, type IssueCostSummary } from "./issue-detail-utils";

function ActorIdentity({ evt, agentMap }: { evt: ActivityEvent; agentMap: Map<string, Agent> }) {
  const id = evt.actorId;
  if (evt.actorType === "agent") {
    const agent = agentMap.get(id);
    return <Identity name={agent?.name ?? id.slice(0, 8)} size="sm" />;
  }
  if (evt.actorType === "system") return <Identity name="System" size="sm" />;
  if (evt.actorType === "user") return <Identity name="Board" size="sm" />;
  return <Identity name={id || "Unknown"} size="sm" />;
}

export function IssueActivityTimeline({
  linkedRuns,
  issueCostSummary,
  activity,
  agentMap,
  costTitleClassName,
}: {
  linkedRuns: RunForIssue[] | undefined;
  issueCostSummary: IssueCostSummary;
  activity: ActivityEvent[] | undefined;
  agentMap: Map<string, Agent>;
  costTitleClassName: string;
}) {
  return (
    <>
      {linkedRuns && linkedRuns.length > 0 && (
        <div className="mb-3 tactile-card border-border bg-card dark:border-border dark:bg-card px-3 py-2">
          <div className={costTitleClassName}>실행 비용</div>
          {!issueCostSummary.hasCost && !issueCostSummary.hasTokens ? (
            <div className="text-xs text-muted-foreground">아직 실행 비용 데이터가 없습니다.</div>
          ) : (
            <div className="flex flex-wrap gap-3 text-xs text-muted-foreground tabular-nums">
              {issueCostSummary.hasCost && (
                <span className="font-medium text-foreground">
                  ${issueCostSummary.cost.toFixed(4)}
                </span>
              )}
              {issueCostSummary.hasTokens && (
                <span>
                  토큰 {formatTokens(issueCostSummary.totalTokens)}
                  {issueCostSummary.cached > 0
                    ? ` (입력 ${formatTokens(issueCostSummary.input)}, 출력 ${formatTokens(issueCostSummary.output)}, 캐시 ${formatTokens(issueCostSummary.cached)})`
                    : ` (입력 ${formatTokens(issueCostSummary.input)}, 출력 ${formatTokens(issueCostSummary.output)})`}
                </span>
              )}
            </div>
          )}
        </div>
      )}
      {!activity || activity.length === 0 ? (
        <p aria-live="polite" className="text-xs text-muted-foreground">No activity yet.</p>
      ) : (
        <div className="tactile-card overflow-hidden rounded-xl border-border bg-card divide-y divide-border dark:border-border dark:bg-card dark:divide-border">
          {activity.slice(0, 20).map((evt) => (
            <div key={evt.id} className="flex items-center gap-1.5 px-3 py-2 text-xs text-muted-foreground">
              <ActorIdentity evt={evt} agentMap={agentMap} />
              <span>{formatAction(evt.action, evt.details)}</span>
              <span className="ml-auto shrink-0 tabular-nums">{relativeTime(evt.createdAt)}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
