import { createHmac, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { channelConfigs, type Db } from "@paperwork/db";
import { badRequest } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { secretService } from "./secrets.js";
import { assertSafeWebPushDispatchHost, isSafeWebPushEndpoint, type PushDnsLookup } from "./web-push-crypto.js";

export const VOICE_REALTIME_CHANNEL_KIND = "voice_realtime" as const;
export const DEFAULT_VOICE_REALTIME_MODEL = "gpt-realtime" as const;
export const VOICE_REALTIME_SECRET_NAMES = {
  livekitApiKey: "voice_livekit_api_key",
  livekitApiSecret: "voice_livekit_api_secret",
  openaiApiKey: "voice_openai_realtime_api_key",
} as const;

export interface StoredVoiceRealtimeConfig {
  enabled: boolean; livekitUrl: string | null; defaultModel: string;
  livekitApiKeySecretId: string | null; livekitApiSecretId: string | null;
  openaiApiKeySecretId: string | null; updatedAt: string;
}
export interface VoiceRealtimeConfigView {
  configured: boolean; enabled: boolean; livekitUrl: string | null; defaultModel: string;
  hasLivekitApiKey: boolean; hasLivekitApiSecret: boolean; hasOpenaiApiKey: boolean;
  readyForCalls: boolean; updatedAt: string | null;
}
export interface UpsertVoiceRealtimeConfigInput {
  enabled?: boolean; livekitUrl?: string | null; defaultModel?: string;
  livekitApiKey?: string | null; livekitApiSecret?: string | null; openaiApiKey?: string | null;
  clearLivekitApiKey?: boolean; clearLivekitApiSecret?: boolean; clearOpenaiApiKey?: boolean;
}
export interface VoiceRealtimeTestResult {
  ok: boolean; livekitUrlValid: boolean; hasAllCredentials: boolean; tokenMintOk: boolean; reason?: string;
}
export interface MintLiveKitAccessTokenInput {
  apiKey: string; apiSecret: string; identity: string; name?: string;
  roomName: string; ttlSec?: number; nowSec?: number; metadata?: string | null;
}
type SecretActor = { userId?: string | null; agentId?: string | null };

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function asNonEmpty(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}
function configWhere(companyId: string) {
  return and(eq(channelConfigs.companyId, companyId), eq(channelConfigs.kind, VOICE_REALTIME_CHANNEL_KIND));
}

export function adaptLivekitUrlToHttps(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.protocol !== "wss:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") return null;
  const adapted = parsed.protocol === "wss:" ? `https:${trimmed.slice(4)}` : trimmed;
  return isSafeWebPushEndpoint(adapted) ? adapted : null;
}

export function assertSafeLivekitUrlSyntax(rawUrl: string): { normalizedUrl: string; httpsCheckUrl: string } {
  const normalizedUrl = rawUrl.trim();
  const httpsCheckUrl = adaptLivekitUrlToHttps(normalizedUrl);
  if (!httpsCheckUrl) throw badRequest("livekitUrl must be a safe wss:// or https:// endpoint");
  return { normalizedUrl, httpsCheckUrl };
}

function parseConfig(value: unknown): StoredVoiceRealtimeConfig | null {
  const row = asRecord(value);
  if (!row || typeof row.enabled !== "boolean") return null;
  return {
    enabled: row.enabled, livekitUrl: asNonEmpty(row.livekitUrl),
    defaultModel: asNonEmpty(row.defaultModel) ?? DEFAULT_VOICE_REALTIME_MODEL,
    livekitApiKeySecretId: asNonEmpty(row.livekitApiKeySecretId),
    livekitApiSecretId: asNonEmpty(row.livekitApiSecretId),
    openaiApiKeySecretId: asNonEmpty(row.openaiApiKeySecretId),
    updatedAt: asNonEmpty(row.updatedAt) ?? new Date(0).toISOString(),
  };
}

export function toVoiceRealtimeConfigView(stored: StoredVoiceRealtimeConfig | null): VoiceRealtimeConfigView {
  if (!stored) {
    return {
      configured: false, enabled: false, livekitUrl: null, defaultModel: DEFAULT_VOICE_REALTIME_MODEL,
      hasLivekitApiKey: false, hasLivekitApiSecret: false, hasOpenaiApiKey: false,
      readyForCalls: false, updatedAt: null,
    };
  }
  const hasLivekitApiKey = stored.livekitApiKeySecretId !== null;
  const hasLivekitApiSecret = stored.livekitApiSecretId !== null;
  const hasOpenaiApiKey = stored.openaiApiKeySecretId !== null;
  const urlValid = stored.livekitUrl !== null && adaptLivekitUrlToHttps(stored.livekitUrl) !== null;
  return {
    configured: true, enabled: stored.enabled, livekitUrl: stored.livekitUrl, defaultModel: stored.defaultModel,
    hasLivekitApiKey, hasLivekitApiSecret, hasOpenaiApiKey,
    readyForCalls: Boolean(urlValid && hasLivekitApiKey && hasLivekitApiSecret && hasOpenaiApiKey),
    updatedAt: stored.updatedAt,
  };
}

export async function readStoredVoiceRealtimeConfig(db: Db, companyId: string): Promise<StoredVoiceRealtimeConfig | null> {
  const [row] = await db.select({ configJson: channelConfigs.configJson })
    .from(channelConfigs).where(configWhere(companyId)).limit(1);
  return parseConfig(row?.configJson);
}

export async function getVoiceRealtimeConfigView(db: Db, companyId: string): Promise<VoiceRealtimeConfigView> {
  return toVoiceRealtimeConfigView(await readStoredVoiceRealtimeConfig(db, companyId));
}

async function upsertNamedSecret(
  db: Db, companyId: string, name: string, description: string,
  rawValue: string | null | undefined, clear: boolean | undefined,
  previousSecretId: string | null, actor?: SecretActor,
): Promise<string | null> {
  if (clear === true) return null;
  const trimmed = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!trimmed) return previousSecretId;
  const secrets = secretService(db);
  const existing = await secrets.getByName(companyId, name);
  const saved = existing
    ? await secrets.rotate(existing.id, { value: trimmed }, actor)
    : await secrets.create(companyId, { name, provider: "local_encrypted", value: trimmed, description }, actor);
  return saved.id;
}

export async function upsertVoiceRealtimeConfig(
  db: Db, companyId: string, input: UpsertVoiceRealtimeConfigInput, actor?: SecretActor,
): Promise<VoiceRealtimeConfigView> {
  const previous = await readStoredVoiceRealtimeConfig(db, companyId);
  let nextLivekitUrl = previous?.livekitUrl ?? null;
  if (input.livekitUrl !== undefined) {
    nextLivekitUrl = input.livekitUrl === null || input.livekitUrl.trim() === ""
      ? null
      : assertSafeLivekitUrlSyntax(input.livekitUrl).normalizedUrl;
  }
  const nextModel = input.defaultModel !== undefined
    ? input.defaultModel.trim() || DEFAULT_VOICE_REALTIME_MODEL
    : previous?.defaultModel ?? DEFAULT_VOICE_REALTIME_MODEL;
  const next: StoredVoiceRealtimeConfig = {
    enabled: input.enabled ?? previous?.enabled ?? false,
    livekitUrl: nextLivekitUrl,
    defaultModel: nextModel,
    livekitApiKeySecretId: await upsertNamedSecret(db, companyId, VOICE_REALTIME_SECRET_NAMES.livekitApiKey,
      "LiveKit API key", input.livekitApiKey, input.clearLivekitApiKey, previous?.livekitApiKeySecretId ?? null, actor),
    livekitApiSecretId: await upsertNamedSecret(db, companyId, VOICE_REALTIME_SECRET_NAMES.livekitApiSecret,
      "LiveKit API secret", input.livekitApiSecret, input.clearLivekitApiSecret, previous?.livekitApiSecretId ?? null, actor),
    openaiApiKeySecretId: await upsertNamedSecret(db, companyId, VOICE_REALTIME_SECRET_NAMES.openaiApiKey,
      "OpenAI Realtime API key", input.openaiApiKey, input.clearOpenaiApiKey, previous?.openaiApiKeySecretId ?? null, actor),
    updatedAt: new Date().toISOString(),
  };
  await db.insert(channelConfigs).values({
    companyId, kind: VOICE_REALTIME_CHANNEL_KIND, enabled: next.enabled, configJson: next as unknown as Record<string, unknown>,
  }).onConflictDoUpdate({
    target: [channelConfigs.companyId, channelConfigs.kind],
    set: { enabled: next.enabled, configJson: next as unknown as Record<string, unknown> },
  });
  const view = toVoiceRealtimeConfigView(next);
  await logActivity(db, {
    companyId, actorType: "user", actorId: actor?.userId ?? "board",
    action: "voice_realtime.config.updated", entityType: "channel_config", entityId: VOICE_REALTIME_CHANNEL_KIND,
    details: {
      enabled: view.enabled, defaultModel: view.defaultModel, hasLivekitApiKey: view.hasLivekitApiKey,
      hasLivekitApiSecret: view.hasLivekitApiSecret, hasOpenaiApiKey: view.hasOpenaiApiKey, readyForCalls: view.readyForCalls,
    },
  });
  return view;
}

export async function deleteVoiceRealtimeConfig(db: Db, companyId: string, actor?: SecretActor): Promise<{ deleted: boolean }> {
  const rows = await db.delete(channelConfigs).where(configWhere(companyId)).returning({ id: channelConfigs.id });
  if (rows.length === 0) return { deleted: false };
  await logActivity(db, {
    companyId, actorType: "user", actorId: actor?.userId ?? "board",
    action: "voice_realtime.config.deleted", entityType: "channel_config", entityId: VOICE_REALTIME_CHANNEL_KIND, details: {},
  });
  return { deleted: true };
}

export function mintLiveKitAccessToken(input: MintLiveKitAccessTokenInput): string {
  const apiKey = input.apiKey.trim(), apiSecret = input.apiSecret.trim();
  const identity = input.identity.trim(), roomName = input.roomName.trim();
  const ttlSec = input.ttlSec ?? 900;
  if (!apiKey || !apiSecret || !identity || !roomName) throw new Error("livekit_token_missing_required_fields");
  if (!Number.isInteger(ttlSec) || ttlSec <= 0) throw new Error("livekit_token_invalid_ttl");
  const iat = input.nowSec ?? Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const metadata = typeof input.metadata === "string" ? input.metadata.trim() : "";
  const payload = {
    iss: apiKey, sub: identity, iat, nbf: iat, exp: iat + ttlSec, jti: randomUUID(),
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    ...(metadata ? { metadata } : {}),
    video: {
      roomJoin: true, room: roomName, canPublish: true, canSubscribe: true,
      canPublishData: true, canUpdateOwnMetadata: false,
    },
  };
  const signingInput = `${headerB64}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${signingInput}.${createHmac("sha256", apiSecret).update(signingInput).digest("base64url")}`;
}

export async function testVoiceRealtimeConfig(
  db: Db, companyId: string, opts?: { lookupFn?: PushDnsLookup },
): Promise<VoiceRealtimeTestResult> {
  const stored = await readStoredVoiceRealtimeConfig(db, companyId);
  if (!stored) {
    return { ok: false, livekitUrlValid: false, hasAllCredentials: false, tokenMintOk: false, reason: "not_configured" };
  }
  let livekitUrlValid = false, reason: string | undefined;
  const httpsUrl = stored.livekitUrl ? adaptLivekitUrlToHttps(stored.livekitUrl) : null;
  if (httpsUrl) {
    try { await assertSafeWebPushDispatchHost(httpsUrl, opts?.lookupFn); livekitUrlValid = true; }
    catch { reason = "unsafe_livekit_url"; }
  } else { reason = "invalid_livekit_url"; }

  const secrets = secretService(db);
  const resolveOpt = async (id: string | null) => {
    if (!id) return null;
    try { const v = (await secrets.resolveSecretValue(companyId, id, "latest")).trim(); return v || null; }
    catch { return null; }
  };
  const [apiKey, apiSecret, openaiKey] = await Promise.all([
    resolveOpt(stored.livekitApiKeySecretId), resolveOpt(stored.livekitApiSecretId), resolveOpt(stored.openaiApiKeySecretId),
  ]);
  const hasAllCredentials = Boolean(apiKey && apiSecret && openaiKey);
  if (!hasAllCredentials && !reason) reason = "missing_credentials";

  let tokenMintOk = false;
  if (apiKey && apiSecret) {
    try {
      const probe = mintLiveKitAccessToken({
        apiKey, apiSecret, identity: "voice-config-probe", roomName: `pw-voice-probe-${companyId.slice(0, 8)}`, ttlSec: 60,
      });
      tokenMintOk = probe.split(".").length === 3;
    } catch { if (!reason) reason = "token_mint_failed"; }
  }
  const ok = livekitUrlValid && hasAllCredentials && tokenMintOk;
  return { ok, livekitUrlValid, hasAllCredentials, tokenMintOk, ...(ok ? {} : { reason: reason ?? "validation_failed" }) };
}
