import { promises as fs } from "node:fs";
import path from "node:path";
import { notFound } from "../errors.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import {
  finalizeRunLogNodeFallback,
  isRunLogEnoent,
  normalizeRunLogReadRange,
  openAppendNoCreate,
  readRunLogNodeFallback,
  resolveRunLogBin,
  RunLogHelperNotFoundError,
  runRustLogFinalize,
  runRustLogReadRange,
  warnRunLogFallback,
} from "./run-log-rust-client.js";

const STORE_LABEL = "run-log-store";
const NOT_FOUND_MESSAGE = "Run log not found";
const APPEND_WRITER_IDLE_MS = 30_000;
export type RunLogStoreType = "local_file";

export interface RunLogHandle {
  store: RunLogStoreType;
  logRef: string;
}

export interface RunLogReadOptions {
  offset?: number;
  limitBytes?: number;
}

export interface RunLogReadResult {
  content: string;
  nextOffset?: number;
}

export interface RunLogFinalizeSummary {
  bytes: number;
  sha256?: string;
  compressed: boolean;
}

export type RunLogEvent = { stream: "stdout" | "stderr" | "system"; chunk: string; ts: string };

// The storage budget and file writer must count exactly the same UTF-8 record.
export function serializeRunLogEvent(event: RunLogEvent): string {
  return JSON.stringify({ ts: event.ts, stream: event.stream, chunk: event.chunk }) + "\n";
}

export interface RunLogStore {
  begin(input: { companyId: string; agentId: string; runId: string }): Promise<RunLogHandle>;
  append(handle: RunLogHandle, event: RunLogEvent): Promise<void>;
  finalize(handle: RunLogHandle): Promise<RunLogFinalizeSummary>;
  read(handle: RunLogHandle, opts?: RunLogReadOptions): Promise<RunLogReadResult>;
}

function safeSegments(...segments: string[]) {
  return segments.map((segment) => segment.replace(/[^a-zA-Z0-9._-]/g, "_"));
}

function resolveWithin(basePath: string, relativePath: string) {
  const resolved = path.resolve(basePath, relativePath);
  const base = path.resolve(basePath) + path.sep;
  if (!resolved.startsWith(base) && resolved !== path.resolve(basePath)) {
    throw new Error("Invalid log path");
  }
  return resolved;
}

type AppendWriter = {
  handle: fs.FileHandle | null;
  queue: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

export function createLocalFileRunLogStore(basePath: string): RunLogStore {
  const appendWriters = new Map<string, AppendWriter>();

  async function ensureDir(relativeDir: string) {
    const dir = resolveWithin(basePath, relativeDir);
    await fs.mkdir(dir, { recursive: true });
  }

  function clearAppendWriterIdleTimer(writer: AppendWriter) {
    if (!writer.idleTimer) return;
    clearTimeout(writer.idleTimer);
    writer.idleTimer = null;
  }

  async function closeAppendWriter(writer: AppendWriter) {
    clearAppendWriterIdleTimer(writer);
    await writer.queue.catch(() => undefined);
    const handle = writer.handle;
    writer.handle = null;
    if (handle) await handle.close().catch(() => undefined);
  }

  async function closeAndRemoveAppendWriter(absPath: string) {
    const writer = appendWriters.get(absPath);
    if (!writer) return;
    appendWriters.delete(absPath);
    await closeAppendWriter(writer);
  }

  function scheduleAppendWriterClose(absPath: string, writer: AppendWriter) {
    clearAppendWriterIdleTimer(writer);
    writer.idleTimer = setTimeout(() => {
      if (appendWriters.get(absPath) !== writer) return;
      appendWriters.delete(absPath);
      void closeAppendWriter(writer);
    }, APPEND_WRITER_IDLE_MS);
    writer.idleTimer.unref();
  }

  function enqueueAppendWrite(absPath: string, line: string) {
    let writer = appendWriters.get(absPath);
    if (!writer) {
      writer = { handle: null, queue: Promise.resolve(), idleTimer: null };
      appendWriters.set(absPath, writer);
    }
    clearAppendWriterIdleTimer(writer);
    const activeWriter = writer;
    const write = async () => {
      try {
        let handle = activeWriter.handle;
        if (!handle) {
          handle = await openAppendNoCreate(absPath);
          activeWriter.handle = handle;
        } else if ((await handle.stat()).nlink === 0) {
          activeWriter.handle = null;
          await handle.close().catch(() => undefined);
          handle = await openAppendNoCreate(absPath);
          activeWriter.handle = handle;
        }
        await handle.writeFile(line, "utf8");
      } catch (err) {
        const handle = activeWriter.handle;
        activeWriter.handle = null;
        if (handle) await handle.close().catch(() => undefined);
        throw err;
      }
    };
    const result = activeWriter.queue.then(write);
    const chainLink = result.catch(() => undefined);
    activeWriter.queue = chainLink;
    const scheduleIfTail = () => {
      if (appendWriters.get(absPath) === activeWriter && activeWriter.queue === chainLink) {
        scheduleAppendWriterClose(absPath, activeWriter);
      }
    };
    result.then(scheduleIfTail, scheduleIfTail);
    return result;
  }

  return {
    async begin(input) {
      const [companyId, agentId] = safeSegments(input.companyId, input.agentId);
      const runId = safeSegments(input.runId)[0]!;
      const relDir = path.join(companyId, agentId);
      const relPath = path.join(relDir, `${runId}.ndjson`);
      await ensureDir(relDir);

      const absPath = resolveWithin(basePath, relPath);
      await closeAndRemoveAppendWriter(absPath);
      await fs.writeFile(absPath, "", "utf8");

      return { store: "local_file", logRef: relPath };
    },

    async append(handle, event) {
      if (handle.store !== "local_file") return;
      const absPath = resolveWithin(basePath, handle.logRef);
      try {
        await enqueueAppendWrite(absPath, serializeRunLogEvent(event));
      } catch (err) {
        // Missing .ndjson with a .gz sibling: finalized — drop quietly. Missing
        // with no .gz: mid-run deletion — rethrow so writeErrors still detects it.
        if (isRunLogEnoent(err) && (await fs.stat(`${absPath}.gz`).catch(() => null))) {
          warnRunLogFallback(STORE_LABEL, "append dropped: log already finalized to .gz", err);
          return;
        }
        throw err;
      }
    },

    async finalize(handle) {
      if (handle.store !== "local_file") {
        return { bytes: 0, compressed: false };
      }
      const absPath = resolveWithin(basePath, handle.logRef);
      await closeAndRemoveAppendWriter(absPath);
      const bin = resolveRunLogBin();
      if (bin) {
        try {
          return await runRustLogFinalize(bin, absPath);
        } catch (err) {
          if (err instanceof RunLogHelperNotFoundError) throw notFound(NOT_FOUND_MESSAGE);
          warnRunLogFallback(STORE_LABEL, "rust finalize failed; using Node fallback", err);
        }
      }
      return finalizeRunLogNodeFallback(absPath, NOT_FOUND_MESSAGE);
    },

    async read(handle, opts) {
      if (handle.store !== "local_file") {
        throw notFound(NOT_FOUND_MESSAGE);
      }
      const absPath = resolveWithin(basePath, handle.logRef);
      const { offset, limitBytes } = normalizeRunLogReadRange(opts);
      const bin = resolveRunLogBin();
      if (bin) {
        try {
          return await runRustLogReadRange(bin, absPath, offset, limitBytes);
        } catch (err) {
          if (err instanceof RunLogHelperNotFoundError) throw notFound(NOT_FOUND_MESSAGE);
          warnRunLogFallback(STORE_LABEL, "rust read-range failed; using Node fallback", err);
        }
      }
      return readRunLogNodeFallback(absPath, offset, limitBytes, NOT_FOUND_MESSAGE);
    },
  };
}

let cachedStore: RunLogStore | null = null;

export function getRunLogStore() {
  if (cachedStore) return cachedStore;
  const basePath = process.env.RUN_LOG_BASE_PATH ?? path.resolve(resolvePaperclipInstanceRoot(), "data", "run-logs");
  cachedStore = createLocalFileRunLogStore(basePath);
  return cachedStore;
}
