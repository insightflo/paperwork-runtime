import type { PiProcessTreeShutdown } from "@paperclipai/adapter-utils/process-tree-terminator";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

export async function awaitPiChildProcessOrFuseSettlement(input: {
  childPromise: Promise<RunProcessResult>;
  fuseAbort: Promise<void>;
  settleShutdown: () => Promise<PiProcessTreeShutdown | null>;
  pid: () => number | null;
  startedAtMs: () => number | null;
  output?: () => { stdout: string; stderr: string };
}): Promise<RunProcessResult> {
  input.childPromise.catch(() => {});
  const child = input.childPromise.then((proc) => ({ kind: "process" as const, proc }));
  const fuse = input.fuseAbort.then(async () => {
    await input.settleShutdown().catch(() => null);
    return { kind: "fuse" as const };
  });
  const winner = await Promise.race([child, fuse]);
  if (winner.kind === "process") return winner.proc;
  const startedAtMs = input.startedAtMs();
  const output = input.output?.() ?? { stdout: "", stderr: "" };
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    stdout: output.stdout,
    stderr: output.stderr,
    pid: input.pid(),
    startedAt: startedAtMs === null ? null : new Date(startedAtMs).toISOString(),
  };
}
