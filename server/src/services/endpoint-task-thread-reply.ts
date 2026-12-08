import { and, eq, isNull } from "drizzle-orm";
import { collabChannels, collabMessages, collabThreads, type Db } from "@paperwork/db";
import { redactSecretText } from "./bot-audit-sanitize.js";
import { claimTaskThreadReplyDb } from "./endpoint-bot-db-store.js";
import { publishLiveEvent } from "./live-events.js";

const MAX_REPLY_CHARS = 2_000;
const MAX_BODY_CHARS = 1_500;
const TRUNCATED = "... [truncated]";
const SENSITIVE_KEY_RE = /(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|secret|token)/i;
const KV_ASSIGN_RE = /(?<![\w.-])([\w.-]+)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&\r\n]+)/g;
// Optional closing quotes redact truncated values; unquoted bare values omit quotes in [REDACTED].
const JSON_PAIR_RE = /(["'])([\w.-]+)\1\s*:\s*(?:"([^"\r\n]*)"?|'([^'\r\n]*)'?|([^\s,{}\[\]"'\r\n]+))/g;

function redactEndpointReplyText(input: string): string {
  return redactSecretText(input)
    .replace(/(authorization\s*:\s*)(?:bearer\s+)?[^\s;]+/gi, "$1[REDACTED]")
    .replace(KV_ASSIGN_RE, (match, key: string) => (SENSITIVE_KEY_RE.test(key) ? `${key}=[REDACTED]` : match))
    .replace(JSON_PAIR_RE, (match, q1: string, key: string, dq: string | undefined, sq: string | undefined) => {
      if (!SENSITIVE_KEY_RE.test(key)) return match;
      let q2 = "";
      if (dq !== undefined) q2 = "\"";
      else if (sq !== undefined) q2 = "'";
      return `${q1}${key}${q1}: ${q2}[REDACTED]${q2}`;
    })
    .replace(/\bsk-[A-Za-z0-9_-]{3,}\b/g, "[REDACTED]")
    .replace(/\bghp_[A-Za-z0-9]{8,}\b/g, "[REDACTED]")
    .replace(/\bxoxb-[A-Za-z0-9-]+\b/g, "[REDACTED]");
}

function singleLine(input: string): string {
  return input.replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]+/g, " ").trim();
}

function neutralizeFences(input: string): string {
  return input.replace(/`{3,}/g, (run) => run.split("").join("\u200b"));
}

function clipped(input: string, maxChars: number): string {
  const redacted = redactEndpointReplyText(input);
  if (redacted.length <= maxChars) return redacted;
  if (maxChars <= TRUNCATED.length) return redacted.slice(0, Math.max(0, maxChars));
  return `${redacted.slice(0, maxChars - TRUNCATED.length).trimEnd()}${TRUNCATED}`;
}

export function formatEndpointTaskThreadReply(input: {
  botName: string; kind: string; targetPath: string; ok: boolean; output?: string; error?: string;
}): string {
  const botName = singleLine(clipped(input.botName, 160));
  const kind = singleLine(clipped(input.kind, 80));
  const targetPath = singleLine(clipped(input.targetPath, 500));
  const header = `Endpoint @${botName} ${input.ok ? "completed" : "failed"} ${kind} (${targetPath})`;
  const bodySource = input.ok ? input.output ?? input.error : input.error ?? input.output;
  if (!bodySource) return clipped(header, MAX_REPLY_CHARS);
  const fence = (body: string) => `\n\n\`\`\`text\n${body}\n\`\`\``;
  const bodyBudget = MAX_REPLY_CHARS - header.length - fence("").length;
  if (bodyBudget < 1) return clipped(header, MAX_REPLY_CHARS);
  return header + fence(clipped(neutralizeFences(bodySource), Math.min(MAX_BODY_CHARS, bodyBudget)));
}

export async function postEndpointTaskThreadReply(db: Db, input: {
  companyId: string; deviceId: string; taskId: string; botName?: string; kind: string; targetPath: string;
  ok: boolean; output?: string; error?: string;
}): Promise<{ posted: boolean; messageId?: string; channelId?: string; threadId?: string }> {
  const result = await db.transaction(async (tx) => {
    const claimed = await claimTaskThreadReplyDb(tx, {
      companyId: input.companyId, deviceId: input.deviceId, taskId: input.taskId,
    });
    if (!claimed?.collabChannelId || !claimed.collabThreadId) return { posted: false as const };
    const [thread] = await tx.select({ id: collabThreads.id }).from(collabThreads).where(and(
      eq(collabThreads.companyId, input.companyId), eq(collabThreads.channelId, claimed.collabChannelId),
      eq(collabThreads.id, claimed.collabThreadId),
    )).limit(1);
    if (!thread) return { posted: false as const };
    const [channel] = await tx.select({ id: collabChannels.id }).from(collabChannels).where(and(
      eq(collabChannels.companyId, input.companyId), eq(collabChannels.id, claimed.collabChannelId),
      isNull(collabChannels.archivedAt),
    )).limit(1);
    if (!channel) return { posted: false as const };
    const body = formatEndpointTaskThreadReply({
      botName: input.botName ?? "endpoint", kind: input.kind, targetPath: input.targetPath,
      ok: input.ok, output: input.output, error: input.error,
    });
    const [message] = await tx.insert(collabMessages).values({
      companyId: input.companyId, channelId: claimed.collabChannelId, threadId: claimed.collabThreadId,
      authorType: "system", actionKind: "message", body, expectsReply: false,
      metadata: { endpointTaskId: input.taskId, deviceId: input.deviceId, ok: input.ok },
    }).returning();
    await tx.update(collabThreads).set({ updatedAt: new Date() }).where(eq(collabThreads.id, thread.id));
    return { posted: true as const, messageId: message.id, channelId: claimed.collabChannelId, threadId: claimed.collabThreadId };
  });
  if (result.posted) {
    publishLiveEvent({ companyId: input.companyId, type: "collab.message.created", payload: {
      channelId: result.channelId, threadId: result.threadId, messageId: result.messageId, actionKind: "message",
    } });
  }
  return result;
}
