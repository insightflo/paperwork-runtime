import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Db, PushNotificationLevel } from "@paperwork/db";
import { userPushSubscriptions } from "@paperwork/db";
import { conflict, notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { secretService } from "./secrets.js";
import {
  assertSafeWebPushDispatchHost, buildVapidAuthHeader, deriveVapidPublicKey,
  encryptWebPushPayload, generateVapidKeyPair, isSafeWebPushEndpoint,
  postPinnedWebPush, validateWebPushKeys, type PushDnsLookup,
} from "./web-push-crypto.js";

const VAPID_PRIVATE_SECRET_NAME = "web_push_vapid_private_key";
const VAPID_PUBLIC_SECRET_NAME = "web_push_vapid_public_key";
const DEFAULT_VAPID_SUBJECT = "mailto:push@paperwork.local";
const DISPATCH_TIMEOUT_MS = 5_000;
const DISPATCH_CONCURRENCY = 8;
const ACTIVE_ENDPOINT_UQ = "user_push_subscriptions_company_active_endpoint_uq";

export type PublicPushSubscription = {
  id: string;
  companyId: string;
  userId: string;
  endpointHost: string;
  notificationLevel: PushNotificationLevel;
  mutedUntil: Date | null;
  userAgent: string | null;
  lastDeliveredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type PushDispatchSummary = {
  attempted: number; delivered: number; revoked: number; skipped: number; failed: number;
};

function isPgUniqueViolation(err: unknown, constraint?: string): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur && typeof cur === "object" && depth < 5; depth += 1) {
    const e = cur as { code?: string; constraint?: string; constraint_name?: string; cause?: unknown };
    if (e.code === "23505") {
      const name = e.constraint ?? e.constraint_name;
      return !constraint || name === constraint;
    }
    cur = e.cause;
  }
  return false;
}

function toPublicSubscription(row: typeof userPushSubscriptions.$inferSelect): PublicPushSubscription {
  let endpointHost = "invalid";
  try { endpointHost = new URL(row.endpoint).host; } catch { /* fallback */ }
  return {
    id: row.id, companyId: row.companyId, userId: row.userId, endpointHost,
    notificationLevel: row.notificationLevel, mutedUntil: row.mutedUntil, userAgent: row.userAgent,
    lastDeliveredAt: row.lastDeliveredAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

export function shouldDeliverPush(
  sub: Pick<typeof userPushSubscriptions.$inferSelect, "notificationLevel" | "mutedUntil" | "revokedAt">,
  event: { isMention?: boolean; isUrgent?: boolean },
  now = new Date(),
): boolean {
  if (sub.revokedAt !== null || sub.notificationLevel === "muted") return false;
  if (sub.mutedUntil && sub.mutedUntil.getTime() > now.getTime()) return false;
  return sub.notificationLevel === "all" || Boolean(event.isMention || event.isUrgent);
}

export function webPushService(db: Db, opts?: { subject?: string }) {
  const secrets = secretService(db);
  const subject = opts?.subject?.trim() || process.env.PAPERWORK_VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT;

  async function resolveOrCreatePrivateKey(companyId: string, actor?: { userId?: string | null }): Promise<string> {
    const existing = await secrets.getByName(companyId, VAPID_PRIVATE_SECRET_NAME);
    if (existing) return secrets.resolveSecretValue(companyId, existing.id, "latest");
    const generated = generateVapidKeyPair();
    try {
      await secrets.create(companyId, {
        name: VAPID_PRIVATE_SECRET_NAME, provider: "local_encrypted",
        value: generated.privateKey, description: "Company-scoped Web Push VAPID private key (ES256)",
      }, actor);
      return generated.privateKey;
    } catch (err) {
      const winner = await secrets.getByName(companyId, VAPID_PRIVATE_SECRET_NAME);
      if (winner) return secrets.resolveSecretValue(companyId, winner.id, "latest");
      throw err;
    }
  }

  async function syncDerivedPublicKey(companyId: string, publicKey: string, actor?: { userId?: string | null }) {
    const existing = await secrets.getByName(companyId, VAPID_PUBLIC_SECRET_NAME);
    if (!existing) {
      try {
        await secrets.create(companyId, {
          name: VAPID_PUBLIC_SECRET_NAME, provider: "local_encrypted",
          value: publicKey, description: "Company-scoped Web Push VAPID public key (derived from private key)",
        }, actor);
      } catch { /* concurrent creator won */ }
      return;
    }
    const stored = await secrets.resolveSecretValue(companyId, existing.id, "latest");
    if (stored !== publicKey) await secrets.rotate(existing.id, { value: publicKey }, actor);
  }

  async function getOrCreateCompanyVapidKeys(companyId: string, actor?: { userId?: string | null }) {
    // Private-key-first + deterministic derivation prevents concurrent (pubA, privB) split-brain.
    const privateKey = await resolveOrCreatePrivateKey(companyId, actor);
    const publicKey = deriveVapidPublicKey(privateKey);
    await syncDerivedPublicKey(companyId, publicKey, actor);
    return { publicKey, privateKey, subject };
  }

  return {
    getCompanyVapidPublicKey: async (companyId: string, actor?: { userId?: string | null }) => {
      const { publicKey } = await getOrCreateCompanyVapidKeys(companyId, actor);
      return { publicKey, subject };
    },

    listUserSubscriptions: async (companyId: string, userId: string): Promise<PublicPushSubscription[]> => {
      const rows = await db.select().from(userPushSubscriptions)
        .where(and(eq(userPushSubscriptions.companyId, companyId), eq(userPushSubscriptions.userId, userId), isNull(userPushSubscriptions.revokedAt)))
        .orderBy(desc(userPushSubscriptions.updatedAt), desc(userPushSubscriptions.id))
        .limit(50);
      return rows.map(toPublicSubscription);
    },

    upsertSubscription: async (
      companyId: string,
      userId: string,
      input: {
        endpoint: string; p256dh: string; auth: string;
        notificationLevel?: PushNotificationLevel; mutedUntil?: Date | null; userAgent?: string | null;
      },
    ): Promise<PublicPushSubscription> => {
      const cleanUserId = userId.trim();
      const endpoint = input.endpoint.trim();
      if (!cleanUserId) throw unprocessable("Authenticated userId is required");
      if (!isSafeWebPushEndpoint(endpoint)) throw unprocessable("Invalid or unsafe Web Push endpoint URL");
      try { validateWebPushKeys(input.p256dh, input.auth); } catch {
        throw unprocessable("Invalid Web Push p256dh or auth key");
      }
      const level = input.notificationLevel ?? "mentions";
      if (level !== "all" && level !== "mentions" && level !== "muted") throw unprocessable("Invalid notificationLevel");
      const now = new Date();
      const ua = input.userAgent?.trim().slice(0, 512) || null;
      try {
        const [saved] = await db.transaction(async (tx) => {
          const [activeOwner] = await tx.select({ userId: userPushSubscriptions.userId }).from(userPushSubscriptions)
            .where(and(eq(userPushSubscriptions.companyId, companyId), eq(userPushSubscriptions.endpoint, endpoint), isNull(userPushSubscriptions.revokedAt)))
            .limit(1);
          if (activeOwner && activeOwner.userId !== cleanUserId) {
            throw conflict("Push endpoint is already registered to another user");
          }
          return tx.insert(userPushSubscriptions).values({
            companyId, userId: cleanUserId, endpoint, p256dh: input.p256dh.trim(), auth: input.auth.trim(),
            notificationLevel: level, mutedUntil: input.mutedUntil ?? null, userAgent: ua, revokedAt: null, updatedAt: now,
          }).onConflictDoUpdate({
            target: [userPushSubscriptions.companyId, userPushSubscriptions.userId, userPushSubscriptions.endpoint],
            set: {
              p256dh: input.p256dh.trim(), auth: input.auth.trim(), notificationLevel: level,
              mutedUntil: input.mutedUntil ?? null, userAgent: ua, revokedAt: null, updatedAt: now,
            },
          }).returning();
        });
        return toPublicSubscription(saved!);
      } catch (err) {
        if (isPgUniqueViolation(err, ACTIVE_ENDPOINT_UQ)) {
          throw conflict("Push endpoint is already registered to another user");
        }
        throw err;
      }
    },

    updatePreferences: async (
      companyId: string,
      userId: string,
      subscriptionId: string,
      input: { notificationLevel?: PushNotificationLevel; mutedUntil?: Date | null },
    ): Promise<PublicPushSubscription> => {
      const patch: Partial<typeof userPushSubscriptions.$inferInsert> = { updatedAt: new Date() };
      if (input.notificationLevel !== undefined) patch.notificationLevel = input.notificationLevel;
      if (input.mutedUntil !== undefined) patch.mutedUntil = input.mutedUntil;
      const [updated] = await db.update(userPushSubscriptions).set(patch)
        .where(and(
          eq(userPushSubscriptions.id, subscriptionId), eq(userPushSubscriptions.companyId, companyId),
          eq(userPushSubscriptions.userId, userId), isNull(userPushSubscriptions.revokedAt),
        )).returning();
      if (!updated) throw notFound("Push subscription not found");
      return toPublicSubscription(updated);
    },

    revokeSubscription: async (
      companyId: string,
      userId: string,
      target: { id?: string; endpoint?: string },
    ): Promise<boolean> => {
      const conds = [
        eq(userPushSubscriptions.companyId, companyId),
        eq(userPushSubscriptions.userId, userId),
        isNull(userPushSubscriptions.revokedAt),
      ];
      if (target.id) conds.push(eq(userPushSubscriptions.id, target.id));
      else if (target.endpoint) conds.push(eq(userPushSubscriptions.endpoint, target.endpoint.trim()));
      else throw unprocessable("Either id or endpoint is required to revoke a push subscription");
      const now = new Date();
      const rows = await db.update(userPushSubscriptions).set({ revokedAt: now, updatedAt: now })
        .where(and(...conds)).returning({ id: userPushSubscriptions.id });
      return rows.length > 0;
    },

    dispatchPushToUsers: async (
      companyId: string,
      userIds: string[],
      payload: Record<string, unknown>,
      dispatchOpts?: {
        isMention?: boolean; isUrgent?: boolean; ttlSec?: number;
        fetchImpl?: typeof fetch; lookupFn?: PushDnsLookup; now?: Date;
      },
    ): Promise<PushDispatchSummary> => {
      const cleanIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
      if (cleanIds.length === 0) return { attempted: 0, delivered: 0, revoked: 0, skipped: 0, failed: 0 };
      const now = dispatchOpts?.now ?? new Date();
      const rows = await db.select().from(userPushSubscriptions)
        .where(and(eq(userPushSubscriptions.companyId, companyId), inArray(userPushSubscriptions.userId, cleanIds), isNull(userPushSubscriptions.revokedAt)));
      const eligible = rows.filter((row) => shouldDeliverPush(row, dispatchOpts ?? {}, now));
      const skipped = rows.length - eligible.length;
      if (eligible.length === 0) return { attempted: 0, delivered: 0, revoked: 0, skipped, failed: 0 };

      const { publicKey, privateKey } = await getOrCreateCompanyVapidKeys(companyId);
      const serialized = JSON.stringify(payload);
      const customFetch = dispatchOpts?.fetchImpl;
      const ttl = Math.min(Math.max(dispatchOpts?.ttlSec ?? 3600, 60), 86400);
      const deliveredIds: string[] = [];
      const revokedIds: string[] = [];
      let failed = 0;

      const sendOne = async (sub: typeof eligible[number]) => {
        try {
          const { url, pinnedIp, pinnedIps } = await assertSafeWebPushDispatchHost(sub.endpoint, dispatchOpts?.lookupFn);
          const authorization = buildVapidAuthHeader({ endpoint: sub.endpoint, subject, publicKey, privateKey });
          const encrypted = encryptWebPushPayload({ payload: serialized, userPublicKey: sub.p256dh, userAuth: sub.auth });
          const headers = {
            Authorization: authorization, "Content-Encoding": encrypted.contentEncoding,
            "Content-Type": "application/octet-stream", TTL: String(ttl),
          };
          let status: number;
          if (customFetch) {
            const res = await customFetch(sub.endpoint, {
              method: "POST", headers, body: new Uint8Array(encrypted.body),
              redirect: "error", signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
            });
            status = res.status;
            await res.body?.cancel().catch(() => {});
          } else {
            ({ status } = await postPinnedWebPush({ url, pinnedIp, pinnedIps, headers, body: encrypted.body, timeoutMs: DISPATCH_TIMEOUT_MS }));
          }
          if (status >= 200 && status < 300) deliveredIds.push(sub.id);
          else if (status === 404 || status === 410) revokedIds.push(sub.id);
          else {
            failed += 1;
            logger.warn({ companyId, subscriptionId: sub.id, status }, "web push endpoint returned non-2xx status");
          }
        } catch (err) {
          failed += 1;
          logger.warn({ err, companyId, subscriptionId: sub.id }, "web push dispatch failed");
        }
      };

      const workerCount = Math.min(DISPATCH_CONCURRENCY, eligible.length);
      let cursor = 0;
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < eligible.length) {
          const idx = cursor++;
          await sendOne(eligible[idx]!);
        }
      }));

      if (deliveredIds.length > 0) {
        try {
          await db.update(userPushSubscriptions).set({ lastDeliveredAt: now, updatedAt: now }).where(inArray(userPushSubscriptions.id, deliveredIds));
        } catch (err) {
          logger.warn({ err, companyId, count: deliveredIds.length }, "web push delivered batch update failed");
        }
      }
      if (revokedIds.length > 0) {
        try {
          await db.update(userPushSubscriptions).set({ revokedAt: now, updatedAt: now }).where(inArray(userPushSubscriptions.id, revokedIds));
        } catch (err) {
          logger.warn({ err, companyId, count: revokedIds.length }, "web push revoked batch update failed");
        }
      }
      return { attempted: eligible.length, delivered: deliveredIds.length, revoked: revokedIds.length, skipped, failed };
    },
  };
}
