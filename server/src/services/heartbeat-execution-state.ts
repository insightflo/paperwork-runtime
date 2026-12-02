import type { ChildProcess } from "node:child_process";
import type { Db } from "@paperclipai/db";
import { terminateChildProcessWithEscalation } from "@paperclipai/adapter-utils/child-process-termination";

const DEFAULT_ISSUE_TERMINAL_CHILD_GRACE_MS = 250;
const MAX_ISSUE_TERMINAL_CHILD_GRACE_MS = 5_000;
const activeRunExecutionsByDb = new WeakMap<Db, Set<string>>();
const pendingIssueTerminalTimers = new WeakMap<ChildProcess, NodeJS.Timeout>();

export function sharedActiveRunExecutions(db: Db) {
  let active = activeRunExecutionsByDb.get(db);
  if (!active) {
    active = new Set<string>();
    activeRunExecutionsByDb.set(db, active);
  }
  return active;
}

export function issueTerminalChildGraceMs(env: NodeJS.ProcessEnv = process.env) {
  const parsed = Number.parseInt(env.PAPERCLIP_ISSUE_TERMINAL_CHILD_GRACE_MS ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_ISSUE_TERMINAL_CHILD_GRACE_MS;
  return Math.min(Math.max(parsed, 0), MAX_ISSUE_TERMINAL_CHILD_GRACE_MS);
}

export function scheduleIssueTerminalChildTermination(
  child: ChildProcess,
  graceSec: number,
  graceMs = issueTerminalChildGraceMs(),
) {
  if (child.exitCode !== null || child.signalCode !== null) return null;
  const existing = pendingIssueTerminalTimers.get(child);
  if (existing) return existing;

  const timer = setTimeout(() => {
    pendingIssueTerminalTimers.delete(child);
    terminateChildProcessWithEscalation(child, graceSec);
  }, graceMs);
  timer.unref();
  pendingIssueTerminalTimers.set(child, timer);
  child.once("close", () => {
    const pending = pendingIssueTerminalTimers.get(child);
    if (pending) clearTimeout(pending);
    pendingIssueTerminalTimers.delete(child);
  });
  return timer;
}
