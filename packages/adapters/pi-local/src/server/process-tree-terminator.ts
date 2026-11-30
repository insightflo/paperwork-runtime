import { runningProcesses } from "@paperclipai/adapter-utils/server-utils";
import { terminatePiProcessTree } from "./per-call-time-fuse.js";

type OnLog = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;

export function createPiProcessTreeTerminator(input: {
  runId: string;
  graceSec: number;
  onLog: OnLog;
  rootStartedAtMs: () => number | null;
}): () => void {
  let started = false;
  return () => {
    if (started) return;
    started = true;
    const child = runningProcesses.get(input.runId)?.child;
    if (!child || typeof child.pid !== "number") return;
    void terminatePiProcessTree({
      pid: child.pid,
      graceSec: input.graceSec,
      rootStartedAtMs: input.rootStartedAtMs(),
      rootPgid: process.platform === "win32" ? null : child.pid,
    }).then((result) => {
      for (const error of result.errors) {
        void input.onLog("stderr", `[paperclip] process tree termination: ${error}\n`).catch(() => {});
      }
    }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      void input.onLog("stderr", `[paperclip] process tree termination failed: ${message}\n`).catch(() => {});
    });
  };
}
