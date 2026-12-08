import { useState } from "react";
import { cn } from "../lib/utils";
import { issueStatusIcon, issueStatusIconDefault } from "../lib/status-colors";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";

export const PAPERWORK_SELECTABLE_WORK_STATUSES = ["todo", "in_progress", "blocked", "done", "cancelled"] as const;

export const WORK_STATUS_LABELS: Record<string, string> = {
  todo: "대기",
  in_progress: "진행 중",
  blocked: "차단됨",
  done: "완료",
  cancelled: "취소됨",
  backlog: "대기열",
  in_review: "검증 중",
};

function statusLabel(status: string): string {
  return WORK_STATUS_LABELS[status] ?? status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

interface StatusIconProps {
  status: string;
  onChange?: (status: string) => void;
  className?: string;
  showLabel?: boolean;
}

export function StatusIcon({ status, onChange, className, showLabel }: StatusIconProps) {
  const [open, setOpen] = useState(false);
  const colorClass = issueStatusIcon[status] ?? issueStatusIconDefault;
  const isDone = status === "done";
  const label = statusLabel(status);

  const circle = (
    <span
      aria-hidden={onChange || showLabel ? "true" : undefined}
      className={cn(
        "relative inline-flex size-4 rounded-full border-2 shrink-0",
        colorClass,
        className
      )}
    >
      {isDone && (
        <span className="absolute inset-0 m-auto size-2 rounded-full bg-current" />
      )}
    </span>
  );

  if (!onChange) {
    return showLabel ? (
      <span className="inline-flex items-center gap-1.5">
        {circle}
        <span className="text-sm">{label}</span>
      </span>
    ) : circle;
  }

  const trigger = (
    <button
      type="button"
      aria-label={`Change status: ${label}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setOpen((prev) => !prev);
      }}
      className={cn(
        "inline-flex items-center cursor-pointer rounded-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        showLabel ? "gap-1.5 hover:bg-accent/50 px-1 -mx-1 py-0.5" : "justify-center"
      )}
    >
      {circle}
      {showLabel && <span className="text-sm">{label}</span>}
    </button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="w-40 p-1" align="start" onClick={(e) => e.stopPropagation()}>
        {PAPERWORK_SELECTABLE_WORK_STATUSES.map((s) => (
          <Button
            key={s}
            type="button"
            variant="ghost"
            size="sm"
            className={cn("w-full justify-start gap-2 text-xs", s === status && "bg-accent")}
            onClick={(e) => {
              e.stopPropagation();
              onChange(s);
              setOpen(false);
            }}
          >
            <StatusIcon status={s} />
            {WORK_STATUS_LABELS[s] ?? s}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
