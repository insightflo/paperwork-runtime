import { useState } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

export interface EndpointAuditItem {
  id: string;
  botName: string;
  kind: "read_file" | "write_file" | "list_dir" | "shell_exec";
  targetPath: string;
  outcome: "enqueued" | "completed" | "failed" | "denied";
  summary: string;
  createdAt: string;
}

interface EndpointAuditFeedProps {
  items: EndpointAuditItem[];
  maxItems?: number;
  className?: string;
}

type OutcomeFilter = "all" | "completed" | "failed" | "denied";

const FILTER_OPTIONS: ReadonlyArray<{ id: OutcomeFilter; label: string }> = [
  { id: "all", label: "전체" },
  { id: "completed", label: "완료" },
  { id: "failed", label: "실패" },
  { id: "denied", label: "거부" },
];

const kindLabels: Record<EndpointAuditItem["kind"], string> = {
  read_file: "파일 읽기",
  write_file: "파일 쓰기",
  list_dir: "폴더 목록",
  shell_exec: "명령 실행",
};

const outcomes: Record<EndpointAuditItem["outcome"], { label: string; className: string }> = {
  enqueued: { label: "대기 중", className: "bg-muted text-muted-foreground" },
  completed: { label: "완료", className: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300" },
  failed: { label: "실패", className: "bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300" },
  denied: { label: "정책 차단", className: "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300" },
};

/** Displays supplied audit records with local outcome filtering and search; performs no local actions. */
export function EndpointAuditFeed({ items, maxItems = 20, className }: EndpointAuditFeedProps) {
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>("all");
  const [query, setQuery] = useState("");

  if (items.length === 0) {
    return (
      <div className={cn("rounded-lg border border-dashed p-6 text-center", className)}>
        <p className="text-sm text-muted-foreground">최근 단말 로컬 작업 기록이 없습니다</p>
      </div>
    );
  }

  const trimmedQuery = query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (outcomeFilter !== "all" && item.outcome !== outcomeFilter) return false;
    if (!trimmedQuery) return true;
    return (
      item.botName.toLowerCase().includes(trimmedQuery)
      || item.targetPath.toLowerCase().includes(trimmedQuery)
      || item.summary.toLowerCase().includes(trimmedQuery)
      || kindLabels[item.kind].toLowerCase().includes(trimmedQuery)
    );
  });
  const limit = Math.max(0, maxItems);
  const visible = filtered.slice(0, limit);

  return (
    <div className={cn("rounded-lg border", className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-2.5">
        <div role="group" aria-label="감사 결과 필터" className="flex flex-wrap items-center gap-1">
          {FILTER_OPTIONS.map((option) => (
            <button key={option.id} type="button" aria-pressed={outcomeFilter === option.id}
              onClick={() => setOutcomeFilter(option.id)}
              className={cn(
                "inline-flex h-7 items-center rounded-full border px-2.5 text-xs font-medium transition-colors",
                outcomeFilter === option.id
                  ? "border-primary/40 bg-primary/10 text-foreground"
                  : "border-border bg-card text-muted-foreground hover:text-foreground",
              )}>
              {option.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            aria-label="감사 기록 검색"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="경로·봇·요약 검색"
            className="h-7 w-44 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
          />
          <span className="text-xs font-mono tabular-nums text-muted-foreground">
            {visible.length}/{items.length}건
          </span>
        </div>
      </div>

      {filtered.length === 0 && limit > 0 ? (
        <p role="status" className="p-6 text-center text-sm text-muted-foreground">조건에 맞는 로컬 작업 기록이 없습니다</p>
      ) : (
        <ul role="list" aria-label="최근 단말 로컬 작업 기록" className="m-0 list-none divide-y p-0">
          {visible.map((item) => (
            <li key={item.id} role="listitem" className="space-y-2 px-4 py-3">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge variant="outline" className={outcomes[item.outcome].className}>
                  {outcomes[item.outcome].label}
                </Badge>
                <span className="font-medium">{kindLabels[item.kind]}</span>
                <span className="break-all text-muted-foreground">{item.botName}</span>
              </div>
              <code className="block break-all font-mono text-xs">{item.targetPath}</code>
              <p className="break-words text-sm">{item.summary}</p>
              <time dateTime={item.createdAt} className="block text-xs text-muted-foreground">
                {new Date(item.createdAt).toLocaleString("ko-KR")}
              </time>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
