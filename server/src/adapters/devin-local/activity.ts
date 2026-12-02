import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type DevinLocalActivityWatcher = { stop(): void };

type SqliteStatement = { get(...params: unknown[]): unknown };
type SqliteDatabase = { prepare(sql: string): SqliteStatement; close(): void };
type SqliteDatabaseConstructor = new (filename: string, options: { readOnly: true; timeout?: number }) => SqliteDatabase;

const POLL_INTERVAL_MS = 5_000;
const LOCK_TIME_SKEW_MS = 2_000;
const PS_SNAPSHOT_TIMEOUT_MS = 1_000;
const SQLITE_BUSY_TIMEOUT_MS = 250;

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await fs.stat(candidate);
    return true;
  } catch {
    return false;
  }
}

async function resolveDevinDataDir(env: Record<string, string>): Promise<string | null> {
  const candidates: string[] = [];
  const configured = env.DEVIN_CLI_DATA_DIR?.trim();
  if (configured) candidates.push(configured);
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  if (xdgDataHome) candidates.push(path.join(xdgDataHome, "devin", "cli"));
  const home = env.HOME?.trim() || os.homedir();
  if (home) candidates.push(path.join(home, ".local", "share", "devin", "cli"));

  for (const candidate of [...new Set(candidates)]) {
    if (
      (await pathExists(path.join(candidate, "session_locks"))) ||
      (await pathExists(path.join(candidate, "sessions.db")))
    ) {
      return candidate;
    }
  }
  return null;
}

function readProcessTable(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-axo", "pid=,ppid="], {
      encoding: "utf8", timeout: PS_SNAPSHOT_TIMEOUT_MS, maxBuffer: 1024 * 1024,
    }, (error, stdout) => error ? reject(error) : resolve(String(stdout)));
  });
}

function parseProcessParentMap(processTable: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of processTable.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    parents.set(Number(match[1]), Number(match[2]));
  }
  return parents;
}

function isDescendantOfRoot(pid: number, rootPid: number, parents: Map<number, number>): boolean {
  const seen = new Set<number>();
  let current = parents.get(pid);
  while (typeof current === "number" && current > 0 && !seen.has(current)) {
    if (current === rootPid) return true;
    seen.add(current);
    current = parents.get(current);
  }
  return false;
}

type LockCandidate = { sessionId: string; pid: number; observedAtMs: number; resumed: boolean };

async function readLockCandidates(locksDir: string, rootStartedAtMs: number, resumedSessionId: string | null): Promise<LockCandidate[]> {
  let entries;
  try {
    entries = await fs.readdir(locksDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates: LockCandidate[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".lock")) continue;
    const sessionId = entry.name.slice(0, -".lock".length);
    if (!sessionId) continue;
    const lockPath = path.join(locksDir, entry.name);
    try {
      const [stat, contents] = await Promise.all([fs.stat(lockPath), fs.readFile(lockPath, "utf8")]);
      const pidText = contents.trim();
      if (!/^\d+$/.test(pidText)) continue;
      const pid = Number(pidText);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      const resumed = sessionId === resumedSessionId;
      const observedAtMs = Math.max(stat.mtimeMs, stat.birthtimeMs);
      if (!resumed && observedAtMs < rootStartedAtMs - LOCK_TIME_SKEW_MS) continue;
      candidates.push({ sessionId, pid, observedAtMs, resumed });
    } catch {
      // The lock may disappear while Devin is starting or exiting; future polls re-scan it.
    }
  }
  return candidates;
}

async function findProvenSessionId(opts: {
  dataDir: string;
  rootPid: number;
  rootStartedAtMs: number;
  resumedSessionId: string | null;
}): Promise<string | null> {
  const candidates = await readLockCandidates(path.join(opts.dataDir, "session_locks"), opts.rootStartedAtMs, opts.resumedSessionId);
  if (candidates.length === 0) return null;

  const parents = parseProcessParentMap(await readProcessTable());
  const proven = candidates.filter((candidate) => isDescendantOfRoot(candidate.pid, opts.rootPid, parents));
  proven.sort((left, right) =>
    Number(right.resumed) - Number(left.resumed) || right.observedAtMs - left.observedAtMs,
  );
  return proven[0]?.sessionId ?? null;
}

async function loadDatabaseSync(): Promise<SqliteDatabaseConstructor> {
  const sqlite = (await import("node:sqlite")) as unknown as { DatabaseSync?: SqliteDatabaseConstructor };
  if (!sqlite.DatabaseSync) throw new Error("node:sqlite DatabaseSync is unavailable");
  return sqlite.DatabaseSync;
}

async function readSessionActivityAt(dataDir: string, sessionId: string): Promise<unknown> {
  const DatabaseSync = await loadDatabaseSync();
  let db: SqliteDatabase | null = null;
  try {
    db = new DatabaseSync(path.join(dataDir, "sessions.db"), { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
    const row = db.prepare("SELECT last_activity_at FROM sessions WHERE id = ?")
      .get(sessionId) as { last_activity_at?: unknown } | undefined;
    return row?.last_activity_at;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Close failures are contained by the watcher's outer error boundary.
      }
    }
  }
}

function normalizeActivityValue(value: unknown): number | string | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return trimmed;
}

function activityAdvanced(next: number | string, previous: number | string): boolean {
  if (typeof next === "number" && typeof previous === "number") return next > previous;
  if (typeof next === "string" && typeof previous === "string") return next > previous;
  return false;
}

export function startDevinLocalActivityWatcher(opts: {
  rootPid: number;
  rootStartedAt: string;
  cwd: string;
  resumedSessionId?: string | null;
  env: Record<string, string>;
  onActivity?: (signal?: string) => void | Promise<void>;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): DevinLocalActivityWatcher {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let sessionId: string | null = null;
  let baseline: number | string | null = null;
  let diagnosticSent = false;
  const resumedSessionId = opts.resumedSessionId?.trim() || null;
  const rootStartedAtMs = Date.parse(opts.rootStartedAt);

  const logUnavailable = async (err: unknown): Promise<void> => {
    if (stopped || diagnosticSent) return;
    diagnosticSent = true;
    const message = err instanceof Error && err.message ? err.message : String(err);
    try {
      await opts.onLog("stdout", `[paperclip] Devin session activity watcher unavailable: ${message.slice(0, 240)}\n`);
    } catch {
      // Diagnostics must never affect the adapter run.
    }
  };

  const probe = async (): Promise<void> => {
    if (stopped) return;
    try {
      if (!Number.isFinite(rootStartedAtMs)) throw new Error("invalid root process start time");
      const dataDir = await resolveDevinDataDir(opts.env);
      if (!dataDir) return;
      if (!sessionId) {
        sessionId = await findProvenSessionId({
          dataDir,
          rootPid: opts.rootPid,
          rootStartedAtMs,
          resumedSessionId,
        });
        if (!sessionId) return;
      }

      const normalized = normalizeActivityValue(await readSessionActivityAt(dataDir, sessionId));
      if (normalized === null) return;
      if (baseline === null) {
        baseline = normalized;
        return;
      }
      if (activityAdvanced(normalized, baseline)) {
        baseline = normalized;
        if (!stopped) await opts.onActivity?.("devin_session_activity");
      }
    } catch (err) {
      await logUnavailable(err);
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => void probe().finally(schedule), POLL_INTERVAL_MS);
    timer.unref();
  };

  void probe().finally(schedule);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
