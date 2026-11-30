import type { ChildProcess } from "node:child_process";

const escalationTimers = new WeakMap<ChildProcess, NodeJS.Timeout>();

function childProcessAlive(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

export function terminateChildProcessWithEscalation(
  child: ChildProcess,
  graceSec: number,
): NodeJS.Timeout | null {
  if (!childProcessAlive(child)) return null;
  const existing = escalationTimers.get(child);
  if (existing) return existing;
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (childProcessAlive(child)) child.kill("SIGKILL");
  }, Math.max(1, graceSec) * 1000);
  timer.unref();
  escalationTimers.set(child, timer);
  child.once("close", () => {
    clearTimeout(timer);
    escalationTimers.delete(child);
  });
  return timer;
}
