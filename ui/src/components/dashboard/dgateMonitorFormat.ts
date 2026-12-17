/**
 * Pure formatting and worker-status classification helpers for DgateMonitorPanel.
 * Extracted from DgateMonitorPanel.tsx (Wave B-5A); behaviour is unchanged.
 */

export function asStr(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

export function asNum(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function formatShortTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("ko-KR", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const remSec = rounded % 60;
  if (mins < 60) return `${mins}m ${String(remSec).padStart(2, "0")}s`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return `${hours}h ${String(remMin).padStart(2, "0")}m`;
}

export function computeWorkerDurationSec(entry: Record<string, unknown>): number | null {
  const directSec = entry.elapsedSec ?? entry.elapsed_sec ?? entry.durationSec ?? entry.duration_sec;
  if (typeof directSec === "number" && Number.isFinite(directSec)) return Math.max(0, directSec);

  const durationMs = entry.durationMs ?? entry.duration_ms;
  if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
    return Math.max(0, Math.round(durationMs / 1000));
  }

  const startedAt = asStr(entry.startedAt ?? entry.started_at, "");
  if (!startedAt) return null;
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;

  const finishedAt = asStr(entry.finishedAt ?? entry.finished_at, "");
  const endMs = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (!Number.isFinite(endMs)) return null;
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}

export function isWorkerActive(status: string): boolean {
  const s = status.toLowerCase();
  return s === "active" || s === "running" || s === "busy" || s === "working" || s === "in_progress";
}

export function isWorkerQueued(status: string): boolean {
  const s = status.toLowerCase();
  return s === "queued" || s === "pending" || s === "waiting";
}

export function isWorkerFailed(status: string): boolean {
  const s = status.toLowerCase();
  return s === "failed" || s === "error" || s === "timed_out" || s === "cancelled";
}

export function statusPillClass(status: string): string {
  if (isWorkerActive(status)) {
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-300";
  }
  if (isWorkerQueued(status)) {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:border-amber-500/40 dark:text-amber-500";
  }
  if (isWorkerFailed(status)) {
    return "border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-400";
  }
  const s = status.toLowerCase();
  if (s === "succeeded" || s === "completed" || s === "pass" || s === "passed") {
    return "border-primary/35 bg-primary/10 text-primary";
  }
  return "border-border bg-muted/40 text-muted-foreground dark:bg-background";
}

export function statusDotClass(status: string): string {
  if (isWorkerActive(status)) return "bg-emerald-500 dark:bg-emerald-300";
  if (isWorkerQueued(status)) return "bg-amber-500";
  if (isWorkerFailed(status)) return "bg-rose-500 dark:bg-rose-400";
  const s = status.toLowerCase();
  if (s === "succeeded" || s === "completed" || s === "pass" || s === "passed") {
    return "bg-primary";
  }
  return "bg-muted-foreground/50";
}

export function roleBadgeText(entry: Record<string, unknown>, fallbackRole?: string): string {
  const raw = asStr(entry.role ?? entry.slot ?? fallbackRole, "WORKER").trim();
  if (!raw) return "WORKER";
  return raw.length > 10 ? raw.slice(0, 10).toUpperCase() : raw.toUpperCase();
}

export function eventKindTone(kind: string): string {
  const k = kind.toLowerCase();
  if (k.includes("fail") || k.includes("error") || k.includes("budget") || k.includes("incident") || k.includes("reject")) {
    return "border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-400";
  }
  if (k.includes("approval") || k.includes("gate") || k.includes("decision") || k.includes("proposal") || k.includes("warn")) {
    return "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:border-amber-500/35 dark:text-amber-500";
  }
  if (k.includes("succeed") || k.includes("pass") || k.includes("approve") || k.includes("complete") || k.includes("run")) {
    return "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-300";
  }
  return "border-primary/35 bg-primary/10 text-primary";
}
