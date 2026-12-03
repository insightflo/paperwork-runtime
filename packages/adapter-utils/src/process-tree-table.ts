import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface ProcessTableEntry {
  pid: number;
  ppid: number;
  pgid: number | null;
  startTimeMs: number | null;
  sessionId?: number | null;
}

const execFileAsync = promisify(execFile);

export async function listUnixProcesses(timeoutMs: number): Promise<ProcessTableEntry[]> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,pgid=,sess=,lstart="], {
    encoding: "utf8",
    timeout: Math.max(1, Math.min(250, timeoutMs)),
    env: { ...process.env, LC_ALL: "C" },
  });
  const entries: ProcessTableEntry[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const startTimeMs = Date.parse(match[5]);
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      sessionId: Number(match[4]),
      startTimeMs: Number.isFinite(startTimeMs) ? startTimeMs : null,
    });
  }
  return entries;
}
