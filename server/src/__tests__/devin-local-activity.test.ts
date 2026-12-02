import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { execute } from "../adapters/devin-local/execute.js";
import { startDevinLocalActivityWatcher } from "../adapters/devin-local/activity.js";

vi.setConfig({ testTimeout: 20_000 });

const ACTIVITY_SIGNAL = "devin_session_activity";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function waitForChildPid(pidFile: string): Promise<number> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    try {
      const pid = Number((await fs.readFile(pidFile, "utf8")).trim());
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch {}
    await sleep(25);
  }
  throw new Error("timed out waiting for process-tree child pid");
}

async function spawnProcessTree(dir: string) {
  const scriptPath = path.join(dir, "tree.cjs");
  const childPidFile = path.join(dir, "child.pid");
  await fs.writeFile(scriptPath, `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(process.argv[2], String(child.pid));
process.on("SIGTERM", () => { child.kill("SIGKILL"); process.exit(0); });
setInterval(() => {}, 1000);
`);
  const root = spawn(process.execPath, [scriptPath, childPidFile], { stdio: "ignore" });
  if (!root.pid) throw new Error("failed to spawn process tree root");
  const childPid = await waitForChildPid(childPidFile);
  const cleanup = () => {
    for (const pid of [childPid, root.pid]) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  };
  return { rootPid: root.pid, childPid, cleanup };
}

function createSessionsDb(dbPath: string, sessionId: string, lastActivityAt: number): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, last_activity_at INTEGER NOT NULL)");
    db.prepare("INSERT INTO sessions (id, last_activity_at) VALUES (?, ?)").run(sessionId, lastActivityAt);
  } finally {
    db.close();
  }
}

function updateSessionActivity(dbPath: string, sessionId: string, value: number): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE sessions SET last_activity_at = ? WHERE id = ?").run(value, sessionId);
  } finally {
    db.close();
  }
}

async function writeLock(dataDir: string, sessionId: string, pid: number): Promise<void> {
  await fs.mkdir(path.join(dataDir, "session_locks"), { recursive: true });
  await fs.writeFile(path.join(dataDir, "session_locks", `${sessionId}.lock`), `${pid}\n`);
}

async function advanceUntilActivityCount(input: {
  dbPath: string;
  sessionId: string;
  events: string[];
  count: number;
  firstValue: number;
}): Promise<number> {
  let value = input.firstValue;
  const deadline = Date.now() + 8_000;
  while (input.events.filter((event) => event === ACTIVITY_SIGNAL).length < input.count && Date.now() < deadline) {
    updateSessionActivity(input.dbPath, input.sessionId, value);
    value += 1;
    await sleep(120);
  }
  expect(input.events.filter((event) => event === ACTIVITY_SIGNAL)).toHaveLength(input.count);
  return value;
}

function watcherOpts(input: {
  dataDir: string;
  rootPid: number;
  events: string[];
  logs?: string[];
}) {
  return {
    rootPid: input.rootPid,
    rootStartedAt: new Date().toISOString(),
    cwd: process.cwd(),
    env: { DEVIN_CLI_DATA_DIR: input.dataDir, HOME: path.join(input.dataDir, "unused-home") },
    onActivity: (signal?: string) => { if (signal) input.events.push(signal); },
    onLog: async (_stream: "stdout" | "stderr", chunk: string) => { input.logs?.push(chunk); },
  };
}

describe("devin_local activity fallback", () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterAll(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  it.concurrent("forwards stdout and stderr chunks with leading-edge throttled activity", async () => {
    const root = await makeTempDir("paperclip-devin-chunks-");
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const command = path.join(root, "devin-fake.cjs");
    await fs.writeFile(command, `#!/usr/bin/env node
process.stdout.write("stdout-one\\n");
setTimeout(() => process.stdout.write("stdout-two\\n"), 150);
setTimeout(() => process.stderr.write("stderr-one\\n"), 5_300);
`);
    await fs.chmod(command, 0o755);
    const events: string[] = [];
    const logs: Array<{ stream: string; chunk: string }> = [];
    const ctx: AdapterExecutionContext = {
      runId: "run-devin-activity",
      agent: { id: "agent-1", companyId: "company-1", name: "Devin worker", adapterType: "devin_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command,
        cwd: root,
        env: { HOME: path.join(root, "home"), XDG_DATA_HOME: path.join(root, "xdg") },
        timeoutSec: 20,
      },
      context: {},
      onLog: async (stream, chunk) => { logs.push({ stream, chunk }); },
      onActivity: (signal) => { if (signal) events.push(signal); },
    };

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(events.filter((event) => event.endsWith("_chunk"))).toEqual(["stdout_chunk", "stderr_chunk"]);
    expect(logs.filter((entry) => entry.stream === "stdout").map((entry) => entry.chunk).join("")).toContain("stdout-two");
    expect(logs.filter((entry) => entry.stream === "stderr").map((entry) => entry.chunk).join("")).toContain("stderr-one");
  });

  it.concurrent("emits session activity only after the proven session timestamp advances", async () => {
    const root = await makeTempDir("paperclip-devin-session-");
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const tree = await spawnProcessTree(root);
    cleanups.push(tree.cleanup);
    const dataDir = path.join(root, "devin-data");
    const sessionId = "session-under-test";
    const dbPath = path.join(dataDir, "sessions.db");
    await fs.mkdir(dataDir, { recursive: true });
    createSessionsDb(dbPath, sessionId, 100);
    await writeLock(dataDir, sessionId, tree.childPid);
    const events: string[] = [];
    const watcher = startDevinLocalActivityWatcher(watcherOpts({ dataDir, rootPid: tree.rootPid, events }));
    cleanups.push(() => watcher.stop());

    await advanceUntilActivityCount({ dbPath, sessionId, events, count: 1, firstValue: 101 });
    expect(events).toEqual([ACTIVITY_SIGNAL]);

    await sleep(5_300);
    expect(process.kill(tree.rootPid, 0)).toBe(true);
    expect(events.filter((event) => event === ACTIVITY_SIGNAL)).toHaveLength(1);
  });

  it.concurrent("ignores a session lock whose pid is not descended from the spawned root", async () => {
    const root = await makeTempDir("paperclip-devin-unrelated-");
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const tree = await spawnProcessTree(root);
    cleanups.push(tree.cleanup);
    const unrelated = spawn("sleep", ["20"], { stdio: "ignore" });
    cleanups.push(() => unrelated.kill("SIGKILL"));
    const dataDir = path.join(root, "devin-data");
    const sessionId = "unrelated-session";
    const dbPath = path.join(dataDir, "sessions.db");
    await fs.mkdir(dataDir, { recursive: true });
    createSessionsDb(dbPath, sessionId, 100);
    await writeLock(dataDir, sessionId, unrelated.pid!);
    const events: string[] = [];
    const watcher = startDevinLocalActivityWatcher(watcherOpts({ dataDir, rootPid: tree.rootPid, events }));
    cleanups.push(() => watcher.stop());

    const deadline = Date.now() + 5_800;
    let value = 101;
    while (Date.now() < deadline) {
      updateSessionActivity(dbPath, sessionId, value);
      value += 1;
      await sleep(150);
    }
    expect(events).toEqual([]);
  });

  it.concurrent("contains missing database failures and logs at most one diagnostic", async () => {
    const root = await makeTempDir("paperclip-devin-missing-db-");
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const tree = await spawnProcessTree(root);
    cleanups.push(tree.cleanup);
    const dataDir = path.join(root, "devin-data");
    await writeLock(dataDir, "missing-db-session", tree.childPid);
    const events: string[] = [];
    const logs: string[] = [];
    const watcher = startDevinLocalActivityWatcher(watcherOpts({ dataDir, rootPid: tree.rootPid, events, logs }));
    cleanups.push(() => watcher.stop());

    await sleep(5_800);
    expect(events).toEqual([]);
    expect(logs.filter((chunk) => chunk.includes("Devin session activity watcher unavailable"))).toHaveLength(1);
  });

  it.concurrent("stops polling cleanly after the watcher is stopped", async () => {
    const root = await makeTempDir("paperclip-devin-stop-");
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const tree = await spawnProcessTree(root);
    cleanups.push(tree.cleanup);
    const dataDir = path.join(root, "devin-data");
    const sessionId = "stopped-session";
    const dbPath = path.join(dataDir, "sessions.db");
    await fs.mkdir(dataDir, { recursive: true });
    createSessionsDb(dbPath, sessionId, 100);
    await writeLock(dataDir, sessionId, tree.childPid);
    const events: string[] = [];
    const watcher = startDevinLocalActivityWatcher(watcherOpts({ dataDir, rootPid: tree.rootPid, events }));

    let nextValue = await advanceUntilActivityCount({ dbPath, sessionId, events, count: 1, firstValue: 101 });
    watcher.stop();
    watcher.stop();
    const deadline = Date.now() + 5_500;
    while (Date.now() < deadline) {
      updateSessionActivity(dbPath, sessionId, nextValue);
      nextValue += 1;
      await sleep(150);
    }
    expect(events.filter((event) => event === ACTIVITY_SIGNAL)).toHaveLength(1);
  });
});
