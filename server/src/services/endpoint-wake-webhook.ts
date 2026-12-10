import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { channelConfigs, personalEndpointBots, type Db } from "@paperwork/db";
import { badRequest, notFound } from "../errors.js";
import { recordEndpointAdminActivity } from "./endpoint-audit-db-store.js";
import { secretService } from "./secrets.js";
import {
  assertSafeWebPushDispatchHost, isSafeWebPushEndpoint, postPinnedWebPush, type PushDnsLookup,
} from "./web-push-crypto.js";

export const WAKE_WEBHOOK_CHANNEL_KIND = "endpoint_wake_webhook" as const;

export interface DeviceWakeConfig {
  enabled: boolean; url: string; secretId: string | null;
  cooldownSec: number; lastTriggeredAtMs: number | null; updatedAt: string;
}
export interface PublicDeviceWakeConfig {
  configured: boolean; enabled: boolean; url: string | null; secretId: string | null;
  hasSecret: boolean; cooldownSec: number; lastTriggeredAtMs: number | null;
}
type WakeConfigDocument = { version: 1; devices: Record<string, DeviceWakeConfig> };

const DEFAULT_COOLDOWN_SEC = 300;
const wakeCooldownCache = new Map<string, number>();
export function resetWakeCooldownCacheForTests(): void {
  wakeCooldownCache.clear();
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function parseDevice(value: unknown): DeviceWakeConfig | null {
  const row = record(value);
  if (!row) return null;
  if (typeof row.enabled !== "boolean" || typeof row.url !== "string") return null;
  if (typeof row.cooldownSec !== "number" || !Number.isInteger(row.cooldownSec)) return null;
  if (typeof row.updatedAt !== "string") return null;
  if (row.secretId !== null && typeof row.secretId !== "string") return null;
  if (row.lastTriggeredAtMs !== null && typeof row.lastTriggeredAtMs !== "number") return null;
  return {
    enabled: row.enabled, url: row.url, secretId: row.secretId as string | null,
    cooldownSec: row.cooldownSec, lastTriggeredAtMs: row.lastTriggeredAtMs as number | null, updatedAt: row.updatedAt,
  };
}
function parseDocument(value: unknown): WakeConfigDocument {
  const root = record(value);
  const devices: Record<string, DeviceWakeConfig> = {};
  const rawDevices = root?.version === 1 ? record(root.devices) : null;
  for (const [deviceId, rawDevice] of Object.entries(rawDevices ?? {})) {
    const parsed = parseDevice(rawDevice);
    if (parsed) devices[deviceId] = parsed;
  }
  return { version: 1, devices };
}
function publicConfig(device: DeviceWakeConfig | null): PublicDeviceWakeConfig {
  if (!device) {
    return { configured: false, enabled: false, url: null, secretId: null, hasSecret: false,
      cooldownSec: DEFAULT_COOLDOWN_SEC, lastTriggeredAtMs: null };
  }
  return {
    configured: true, enabled: device.enabled, url: device.url, secretId: device.secretId,
    hasSecret: device.secretId !== null, cooldownSec: device.cooldownSec, lastTriggeredAtMs: device.lastTriggeredAtMs,
  };
}
function wakeConfigWhere(companyId: string) {
  return and(eq(channelConfigs.companyId, companyId), eq(channelConfigs.kind, WAKE_WEBHOOK_CHANNEL_KIND));
}
async function assertEndpointDevice(db: Db, companyId: string, deviceId: string): Promise<void> {
  const [device] = await db.select({ deviceId: personalEndpointBots.deviceId }).from(personalEndpointBots)
    .where(and(eq(personalEndpointBots.companyId, companyId), eq(personalEndpointBots.deviceId, deviceId))).limit(1);
  if (!device) throw notFound("Endpoint device not found");
}
async function readDeviceConfig(db: Db, companyId: string, deviceId: string): Promise<DeviceWakeConfig | null> {
  const [row] = await db.select({ configJson: channelConfigs.configJson }).from(channelConfigs)
    .where(wakeConfigWhere(companyId)).limit(1);
  return parseDocument(row?.configJson).devices[deviceId] ?? null;
}
async function writeDocument(tx: Db, companyId: string, existingId: string | null, document: WakeConfigDocument): Promise<void> {
  if (existingId) {
    await tx.update(channelConfigs).set({ configJson: document }).where(eq(channelConfigs.id, existingId));
    return;
  }
  await tx.insert(channelConfigs).values({ companyId, kind: WAKE_WEBHOOK_CHANNEL_KIND, enabled: true, configJson: document });
}
async function persistTriggerTime(db: Db, companyId: string, deviceId: string, nowMs: number): Promise<void> {
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const [row] = await tx.select().from(channelConfigs).where(wakeConfigWhere(companyId)).limit(1).for("update");
    if (!row) return;
    const document = parseDocument(row.configJson);
    const device = document.devices[deviceId];
    if (!device) return;
    device.lastTriggeredAtMs = nowMs;
    await writeDocument(txDb, companyId, row.id, document);
  });
}
function audit(db: Db, companyId: string, deviceId: string, action: string, actorId: string | null, details: Record<string, unknown>) {
  return recordEndpointAdminActivity(db, { companyId, deviceId, action, actorId: actorId ?? undefined, details });
}

export async function getEndpointWakeConfig(db: Db, companyId: string, deviceId: string): Promise<PublicDeviceWakeConfig> {
  await assertEndpointDevice(db, companyId, deviceId);
  return publicConfig(await readDeviceConfig(db, companyId, deviceId));
}
export async function upsertEndpointWakeConfig(
  db: Db, companyId: string, deviceId: string,
  input: { enabled: boolean; url: string; secretId?: string | null; cooldownSec?: number },
  actorId: string | null,
): Promise<PublicDeviceWakeConfig> {
  const url = input.url.trim();
  if (!isSafeWebPushEndpoint(url)) throw badRequest("Wake webhook URL must be a safe HTTPS endpoint");
  const cooldownSec = input.cooldownSec ?? DEFAULT_COOLDOWN_SEC;
  if (!Number.isInteger(cooldownSec) || cooldownSec < 30 || cooldownSec > 86400) {
    throw badRequest("cooldownSec must be an integer between 30 and 86400");
  }
  const secretId = input.secretId ?? null;
  if (secretId) await secretService(db).resolveSecretValue(companyId, secretId, "latest");
  const device = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await assertEndpointDevice(txDb, companyId, deviceId);
    const [row] = await tx.select().from(channelConfigs).where(wakeConfigWhere(companyId)).limit(1).for("update");
    const document = parseDocument(row?.configJson);
    const previous = document.devices[deviceId];
    const next: DeviceWakeConfig = {
      enabled: input.enabled, url, secretId, cooldownSec,
      lastTriggeredAtMs: previous?.lastTriggeredAtMs ?? null, updatedAt: new Date().toISOString(),
    };
    document.devices[deviceId] = next;
    await writeDocument(txDb, companyId, row?.id ?? null, document);
    await audit(txDb, companyId, deviceId, "endpoint_wake_webhook.updated", actorId, {
      enabled: input.enabled, cooldownSec, hasSecret: secretId !== null,
    });
    return next;
  });
  return publicConfig(device);
}
export async function deleteEndpointWakeConfig(
  db: Db, companyId: string, deviceId: string, actorId: string | null,
): Promise<{ deleted: boolean }> {
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await assertEndpointDevice(txDb, companyId, deviceId);
    const [row] = await tx.select().from(channelConfigs).where(wakeConfigWhere(companyId)).limit(1).for("update");
    if (!row) return { deleted: false };
    const document = parseDocument(row.configJson);
    if (!document.devices[deviceId]) return { deleted: false };
    delete document.devices[deviceId];
    await writeDocument(txDb, companyId, row.id, document);
    await audit(txDb, companyId, deviceId, "endpoint_wake_webhook.deleted", actorId, {});
    return { deleted: true };
  });
}

export async function triggerEndpointWakeWebhook(db: Db, input: {
  companyId: string; deviceId: string; reason: string; actorId: string | null;
  force?: boolean; nowMs?: number; lookupFn?: PushDnsLookup; dispatchFn?: typeof postPinnedWebPush;
}): Promise<{ triggered: boolean; status?: number; reason: string }> {
  const { companyId, deviceId } = input;
  const nowMs = input.nowMs ?? Date.now();
  await assertEndpointDevice(db, companyId, deviceId);
  const device = await readDeviceConfig(db, companyId, deviceId);
  if (!device) return { triggered: false, reason: "not_configured" };
  if (!device.enabled) return { triggered: false, reason: "disabled" };
  const cacheKey = `${companyId}:${deviceId}`;
  const cooldownMs = input.force === true ? 10_000 : device.cooldownSec * 1000;
  const lastAt = Math.max(device.lastTriggeredAtMs ?? 0, wakeCooldownCache.get(cacheKey) ?? 0);
  if (lastAt > 0 && nowMs - lastAt < cooldownMs) {
    await audit(db, companyId, deviceId, "endpoint_wake_webhook.cooldown_skipped", input.actorId, { cooldownMs });
    return { triggered: false, reason: "cooldown" };
  }
  let resolved;
  try {
    if (!isSafeWebPushEndpoint(device.url)) throw new Error("unsafe_web_push_endpoint");
    resolved = await assertSafeWebPushDispatchHost(device.url, input.lookupFn);
  } catch {
    await audit(db, companyId, deviceId, "endpoint_wake_webhook.blocked_ssrf", input.actorId, {});
    return { triggered: false, reason: "ssrf_blocked" };
  }
  const ts = Math.floor(nowMs / 1000).toString();
  const bodyText = JSON.stringify({
    type: "endpoint_wake", companyId, deviceId, reason: input.reason, triggeredAt: new Date(nowMs).toISOString(),
  });
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (device.secretId) {
    const secret = await secretService(db).resolveSecretValue(companyId, device.secretId, "latest");
    const signature = createHmac("sha256", secret).update(`${ts}.${bodyText}`).digest("hex");
    headers["X-Paperwork-Wake-Signature"] = `t=${ts},v1=${signature}`;
  }
  wakeCooldownCache.set(cacheKey, nowMs);
  await persistTriggerTime(db, companyId, deviceId, nowMs);
  try {
    const result = await (input.dispatchFn ?? postPinnedWebPush)({
      url: resolved.url, pinnedIp: resolved.pinnedIp, pinnedIps: resolved.pinnedIps,
      headers, body: Buffer.from(bodyText), timeoutMs: 5000,
    });
    const ok = result.status >= 200 && result.status < 300;
    const reason = ok ? "ok" : "http_error";
    await audit(db, companyId, deviceId, ok ? "endpoint_wake_webhook.triggered" : "endpoint_wake_webhook.failed", input.actorId, {
      status: result.status, reason,
    });
    return { triggered: ok, status: result.status, reason };
  } catch {
    await audit(db, companyId, deviceId, "endpoint_wake_webhook.failed", input.actorId, { reason: "dispatch_error" });
    return { triggered: false, reason: "dispatch_error" };
  }
}
