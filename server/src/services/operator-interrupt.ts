import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { resolveDefaultAgentWorkspaceDir } from "../home-paths.js";
import { logger } from "../middleware/logger.js";

/**
 * Operator interrupt inbox (schema-free, file-based).
 *
 * When a board user comments on an issue that has a queued/running heartbeat
 * run, the server drops a small JSON file into the run's agent home:
 *   <agentHome>/interrupts/issue-<issueId>.json
 * The pi_local adapter polls that path mid-run and injects the body into the
 * live child stdin as a new RPC prompt command (see
 * packages/adapters/pi-local/src/server/operator-interrupt.ts).
 *
 * The file is a transport hint, not an execution authority: consumers must
 * treat the payload as an operator message to surface to the agent, nothing
 * more. Failures here must never affect comment creation itself.
 */
export const OPERATOR_INTERRUPT_RUN_STATUSES = ["queued", "running"] as const;

export function operatorInterruptFilePath(agentHome: string, issueId: string): string {
  return path.join(agentHome, "interrupts", `issue-${issueId}.json`);
}

export interface OperatorInterruptPayload {
  commentId: string;
  body: string;
  createdAt: string;
  issueId: string;
}

export type OperatorInterruptStdinWriter = (chunk: string) => boolean;

interface OperatorInterruptStdinEntry {
  write: OperatorInterruptStdinWriter;
  lastDeliveredKey: string | null;
}

const liveStdinWriters = new Map<string, OperatorInterruptStdinEntry>();

export function buildOperatorInterruptPrompt(payload: OperatorInterruptPayload): string {
  return (
    `[OPERATOR INTERRUPT — highest priority, act on this now] ${payload.body.trim()} ` +
    `— 이 지시는 현재 작업 범위 내에서 우선 반영하라.`
  );
}

export function buildOperatorInterruptRpcLine(payload: OperatorInterruptPayload): string {
  return `${JSON.stringify({ type: "prompt", message: buildOperatorInterruptPrompt(payload) })}\n`;
}

function parseOperatorInterruptPayload(raw: string): OperatorInterruptPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const commentId = typeof record.commentId === "string" ? record.commentId.trim() : "";
  const body = typeof record.body === "string" ? record.body : "";
  const createdAt = typeof record.createdAt === "string" ? record.createdAt.trim() : "";
  const issueId = typeof record.issueId === "string" ? record.issueId.trim() : "";
  return commentId && body && createdAt && issueId ? { commentId, body, createdAt, issueId } : null;
}

function tryDeliverToEntry(entry: OperatorInterruptStdinEntry, payload: OperatorInterruptPayload): boolean {
  const key = `${payload.issueId}:${payload.commentId}:${payload.createdAt}`;
  if (entry.lastDeliveredKey === key) return true;
  try {
    if (!entry.write(buildOperatorInterruptRpcLine(payload))) return false;
    entry.lastDeliveredKey = key;
    return true;
  } catch {
    return false;
  }
}

/** Push any pending queued-phase interrupt files over a newly ready live stdin pipe. */
export async function flushPendingOperatorInterruptFiles(input: {
  agentHome?: string | null;
  issueIds: string[];
  write: OperatorInterruptStdinWriter;
  entry?: OperatorInterruptStdinEntry;
}): Promise<number> {
  const home = input.agentHome?.trim();
  if (!home) return 0;
  const issueIds = [...new Set(input.issueIds.map((id) => id.trim()).filter(Boolean))];
  let delivered = 0;
  const entry = input.entry ?? { write: input.write, lastDeliveredKey: null };
  for (const issueId of issueIds) {
    const filePath = operatorInterruptFilePath(home, issueId);
    const raw = await fs.readFile(filePath, "utf8").catch(() => null);
    if (!raw) continue;
    const payload = parseOperatorInterruptPayload(raw);
    if (!payload) continue;
    if (!tryDeliverToEntry(entry, payload)) continue;
    delivered += 1;
    await fs.rm(filePath, { force: true }).catch(() => {});
  }
  return delivered;
}

/**
 * Register a live run's stdin writer for direct operator-interrupt push delivery.
 * Returns an idempotent cleanup callback to invoke when the attempt settles.
 */
export function registerOperatorInterruptStdinWriter(input: {
  runId: string;
  write: OperatorInterruptStdinWriter;
  agentHome?: string | null;
  issueIds?: string[];
}): () => void {
  const entry: OperatorInterruptStdinEntry = { write: input.write, lastDeliveredKey: null };
  liveStdinWriters.set(input.runId, entry);
  if (input.agentHome && input.issueIds && input.issueIds.length > 0) {
    void flushPendingOperatorInterruptFiles({
      agentHome: input.agentHome,
      issueIds: input.issueIds,
      write: input.write,
      entry,
    }).catch((err) => {
      logger.warn({ err, runId: input.runId }, "failed to flush pending operator interrupt files");
    });
  }
  return () => {
    if (liveStdinWriters.get(input.runId) === entry) {
      liveStdinWriters.delete(input.runId);
    }
  };
}

/** Attempt direct push delivery for a single active run; returns false to allow file fallback. */
export function deliverOperatorInterruptToRun(runId: string, payload: OperatorInterruptPayload): boolean {
  const entry = liveStdinWriters.get(runId);
  return entry ? tryDeliverToEntry(entry, payload) : false;
}

export function clearOperatorInterruptStdinWritersForTests(): void {
  liveStdinWriters.clear();
}

export interface OperatorInterruptDeliveryInput {
  db: Db;
  companyId: string;
  issueId: string;
  commentId: string;
  body: string;
  createdAt?: Date | string | null;
}

/**
 * Deliver an operator interrupt to active (queued/running) runs on the issue.
 * Prefers direct push via registered live `onStdinReady` writers and falls back
 * to the inbox file on disk for queued runs or legacy polling adapters.
 */
export async function deliverOperatorInterruptForIssueComment(
  input: OperatorInterruptDeliveryInput,
): Promise<void> {
  const rows = await input.db
    .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, input.companyId),
        eq(heartbeatRuns.issueId, input.issueId),
        inArray(heartbeatRuns.status, [...OPERATOR_INTERRUPT_RUN_STATUSES]),
      ),
    );
  if (rows.length === 0) return;

  const createdAt =
    input.createdAt instanceof Date
      ? input.createdAt.toISOString()
      : (input.createdAt ?? new Date().toISOString());
  const payload: OperatorInterruptPayload = {
    commentId: input.commentId,
    body: input.body,
    createdAt,
    issueId: input.issueId,
  };

  const fallbackAgentIds = new Set<string>();
  for (const row of rows) {
    if (!deliverOperatorInterruptToRun(row.id, payload)) {
      fallbackAgentIds.add(row.agentId);
    }
  }

  for (const agentId of fallbackAgentIds) {
    try {
      const agentHome = resolveDefaultAgentWorkspaceDir(agentId);
      await fs.mkdir(path.join(agentHome, "interrupts"), { recursive: true });
      await fs.writeFile(operatorInterruptFilePath(agentHome, input.issueId), JSON.stringify(payload), "utf8");
    } catch (err) {
      logger.warn(
        { err, issueId: input.issueId, agentId, commentId: input.commentId },
        "failed to write operator interrupt inbox file",
      );
    }
  }
}
