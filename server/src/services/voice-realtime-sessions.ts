import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { agents, collabMessages, collabThreads, voiceSessions, type Db } from "@paperwork/db";
import { badRequest, notFound } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { costService } from "./costs.js";
import { secretService } from "./secrets.js";
import {
  assertSafeLivekitUrlSyntax, DEFAULT_VOICE_REALTIME_MODEL, mintLiveKitAccessToken,
  readStoredVoiceRealtimeConfig, toVoiceRealtimeConfigView,
} from "./voice-realtime-config.js";

const DEFAULT_SESSION_LIST_LIMIT = 25;
const MAX_SESSION_LIST_LIMIT = 100;
const MAX_SUMMARY_CHARS = 4_000;
const PARTICIPANT_TOKEN_TTL_SEC = 900;

export type VoiceSessionRow = typeof voiceSessions.$inferSelect;
export type TerminalVoiceSessionStatus = "completed" | "failed" | "cancelled";
export interface CreateVoiceSessionInput {
  channelId?: string | null; threadId?: string | null; agentId?: string | null;
  model?: string | null; participantName?: string | null;
}
export interface CreateVoiceSessionResult {
  session: VoiceSessionRow; roomUrl: string; participantToken: string;
}
export interface CompleteVoiceSessionInput {
  status?: TerminalVoiceSessionStatus; durationSec?: number;
  inputAudioTokens?: number; outputAudioTokens?: number;
  inputTextTokens?: number; outputTextTokens?: number;
  costCents?: number; summaryMarkdown?: string | null;
}
export interface CompleteVoiceSessionResult {
  session: VoiceSessionRow; alreadyFinalized: boolean;
  summaryMessageId: string | null; costEventId: string | null;
}
type SessionActorMeta = { actorType?: "user" | "agent"; runId?: string | null };

function nonNegativeInt(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function serializeVoiceSessionMetadata(input: {
  companyId: string; sessionId: string; roomName: string;
  channelId?: string | null; threadId?: string | null; agentId?: string | null; model: string;
}): string {
  return JSON.stringify({
    v: 1,
    companyId: input.companyId,
    sessionId: input.sessionId,
    roomName: input.roomName,
    ...(input.channelId ? { channelId: input.channelId } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    model: input.model,
  });
}

export function sanitizeVoiceSummaryMarkdown(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, "Bearer [REDACTED_TOKEN]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]")
    .replace(/\b(api[_-]?key|api[_-]?secret|password|secret)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]")
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[REDACTED_ID]")
    .slice(0, MAX_SUMMARY_CHARS);
}

export async function listVoiceSessions(
  db: Db, companyId: string, limit = DEFAULT_SESSION_LIST_LIMIT,
): Promise<VoiceSessionRow[]> {
  const safeLimit = Math.min(Math.max(1, Math.trunc(limit || DEFAULT_SESSION_LIST_LIMIT)), MAX_SESSION_LIST_LIMIT);
  return db.select().from(voiceSessions).where(eq(voiceSessions.companyId, companyId))
    .orderBy(desc(voiceSessions.startedAt), desc(voiceSessions.createdAt)).limit(safeLimit);
}

export async function createVoiceSession(
  db: Db, companyId: string, actorUserId: string,
  input: CreateVoiceSessionInput, actorMeta?: SessionActorMeta,
): Promise<CreateVoiceSessionResult> {
  const stored = await readStoredVoiceRealtimeConfig(db, companyId);
  const view = toVoiceRealtimeConfigView(stored);
  if (!stored || !view.enabled || !view.readyForCalls || !stored.livekitUrl) {
    throw badRequest("Voice realtime is not enabled or configured");
  }
  const { normalizedUrl: roomUrl } = assertSafeLivekitUrlSyntax(stored.livekitUrl);

  const channelId = input.channelId ?? null;
  const threadId = input.threadId ?? null;
  if ((channelId === null) !== (threadId === null)) {
    throw badRequest("channelId and threadId must both be provided or both omitted");
  }
  if (channelId && threadId) {
    const [thread] = await db.select({ id: collabThreads.id }).from(collabThreads).where(
      and(eq(collabThreads.companyId, companyId), eq(collabThreads.channelId, channelId), eq(collabThreads.id, threadId)),
    ).limit(1);
    if (!thread) throw notFound("Collaboration thread not found");
  }

  const agentId = input.agentId ?? null;
  if (agentId) {
    const [agent] = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId))).limit(1);
    if (!agent) throw notFound("Agent not found");
  }
  if (!stored.livekitApiKeySecretId || !stored.livekitApiSecretId) {
    throw badRequest("LiveKit credentials are not configured");
  }

  const secrets = secretService(db);
  const [livekitApiKey, livekitApiSecret] = await Promise.all([
    secrets.resolveSecretValue(companyId, stored.livekitApiKeySecretId, "latest"),
    secrets.resolveSecretValue(companyId, stored.livekitApiSecretId, "latest"),
  ]);
  const sessionId = randomUUID();
  const roomName = `pw-voice-${companyId.slice(0, 8)}-${randomUUID().slice(0, 12)}`;
  const model = input.model?.trim() || stored.defaultModel || DEFAULT_VOICE_REALTIME_MODEL;
  const metadata = serializeVoiceSessionMetadata({
    companyId, sessionId, roomName, channelId, threadId, agentId, model,
  });
  const participantToken = mintLiveKitAccessToken({
    apiKey: livekitApiKey, apiSecret: livekitApiSecret, identity: actorUserId,
    name: input.participantName?.trim() || undefined, roomName, ttlSec: PARTICIPANT_TOKEN_TTL_SEC, metadata,
  });

  const [session] = await db.insert(voiceSessions).values({
    id: sessionId, companyId, channelId, threadId, agentId, initiatedByUserId: actorUserId,
    roomName, model, status: "active",
  }).returning();

  await logActivity(db, {
    companyId, actorType: actorMeta?.actorType ?? "user", actorId: actorUserId, agentId,
    runId: actorMeta?.runId ?? null, action: "voice_session.started",
    entityType: "voice_session", entityId: session.id, details: { roomName, model, channelId, threadId },
  });
  return { session, roomUrl, participantToken };
}

export async function completeVoiceSession(
  db: Db, companyId: string, sessionId: string, actorUserId: string,
  input: CompleteVoiceSessionInput, actorMeta?: SessionActorMeta,
): Promise<CompleteVoiceSessionResult> {
  const terminalStatus: TerminalVoiceSessionStatus = input.status ?? "completed";
  const endedAt = new Date();
  const durationSec = nonNegativeInt(input.durationSec);
  const inputAudioTokens = nonNegativeInt(input.inputAudioTokens);
  const outputAudioTokens = nonNegativeInt(input.outputAudioTokens);
  const inputTextTokens = nonNegativeInt(input.inputTextTokens);
  const outputTextTokens = nonNegativeInt(input.outputTextTokens);
  const costCents = nonNegativeInt(input.costCents);

  const [updated] = await db.update(voiceSessions).set({
    status: terminalStatus, endedAt, durationSec, inputAudioTokens, outputAudioTokens,
    inputTextTokens, outputTextTokens, costCents, updatedAt: endedAt,
  }).where(and(
    eq(voiceSessions.id, sessionId), eq(voiceSessions.companyId, companyId), eq(voiceSessions.status, "active"),
  )).returning();

  if (!updated) {
    const [existing] = await db.select().from(voiceSessions)
      .where(and(eq(voiceSessions.id, sessionId), eq(voiceSessions.companyId, companyId))).limit(1);
    if (!existing) throw notFound("Voice session not found");
    return {
      session: existing, alreadyFinalized: true,
      summaryMessageId: existing.summaryMessageId, costEventId: existing.costEventId,
    };
  }

  let summaryMessageId: string | null = null;
  const cleanSummary = sanitizeVoiceSummaryMarkdown(input.summaryMarkdown);
  if (cleanSummary && updated.channelId && updated.threadId) {
    const [msg] = await db.insert(collabMessages).values({
      companyId, channelId: updated.channelId, threadId: updated.threadId,
      authorType: "system", authorId: actorUserId, actionKind: "channel_result",
      body: cleanSummary, expectsReply: false,
      metadata: { voiceSessionId: updated.id, durationSec, model: updated.model },
    }).returning({ id: collabMessages.id });
    summaryMessageId = msg?.id ?? null;
  }

  let costEventId: string | null = null;
  const totalInputTokens = inputAudioTokens + inputTextTokens;
  const totalOutputTokens = outputAudioTokens + outputTextTokens;
  if (updated.agentId && (costCents > 0 || totalInputTokens > 0 || totalOutputTokens > 0)) {
    const event = await costService(db).createEventIfAbsent(companyId, {
      agentId: updated.agentId, provider: "openai", biller: "openai", billingType: "metered_api",
      model: updated.model, inputTokens: totalInputTokens, outputTokens: totalOutputTokens,
      costCents, occurredAt: endedAt, automaticDedupeKey: `voice_session:${sessionId}`,
    });
    costEventId = event?.id ?? null;
  }

  let finalSession = updated;
  if (summaryMessageId || costEventId) {
    const [linked] = await db.update(voiceSessions)
      .set({ summaryMessageId, costEventId, updatedAt: new Date() })
      .where(and(eq(voiceSessions.id, sessionId), eq(voiceSessions.companyId, companyId))).returning();
    if (linked) finalSession = linked;
  }

  await logActivity(db, {
    companyId, actorType: actorMeta?.actorType ?? "user", actorId: actorUserId,
    agentId: finalSession.agentId, runId: actorMeta?.runId ?? null,
    action: "voice_session.completed", entityType: "voice_session", entityId: sessionId,
    details: {
      status: terminalStatus, durationSec, costCents,
      hasSummary: summaryMessageId !== null, hasCostEvent: costEventId !== null,
    },
  });
  return { session: finalSession, alreadyFinalized: false, summaryMessageId, costEventId };
}
