import { Router, type Request } from "express";
import type { Db } from "@paperwork/db";
import { z } from "zod";
import { badRequest, forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import { webPushService } from "../services/web-push.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuidParam(value: string, label: string): string {
  if (!UUID_RE.test(value)) throw badRequest(`Invalid ${label} UUID`);
  return value;
}

function parseMutedUntil(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  return value ? new Date(value) : null;
}

function safeEndpointHost(endpoint: string): string {
  try { return new URL(endpoint).host; } catch { return "invalid"; }
}

const pushLevelSchema = z.enum(["all", "mentions", "muted"]);

const upsertSubscriptionSchema = z.object({
  endpoint: z.string().trim().min(1).max(2048),
  p256dh: z.string().trim().min(1).max(256),
  auth: z.string().trim().min(1).max(128),
  notificationLevel: pushLevelSchema.optional(),
  mutedUntil: z.string().datetime().nullable().optional(),
  userAgent: z.string().max(512).nullable().optional(),
}).strict();

const updatePreferencesSchema = z.object({
  notificationLevel: pushLevelSchema.optional(),
  mutedUntil: z.string().datetime().nullable().optional(),
}).strict().refine((v) => v.notificationLevel !== undefined || v.mutedUntil !== undefined, {
  message: "At least one preference field is required",
});

const unsubscribeSchema = z.object({
  endpoint: z.string().trim().min(1).max(2048),
}).strict();

function assertHumanBoardCompanyActor(req: Request, companyId: string): string {
  // Call assertCompanyAccess before assertBoard so unauthenticated callers receive 401 and agents receive 403.
  assertCompanyAccess(req, companyId);
  assertBoard(req);
  const userId = req.actor.type === "board" ? req.actor.userId?.trim() : "";
  if (!userId) throw forbidden("Authenticated board user identity is required");
  return userId;
}

export function webPushRoutes(db: Db) {
  const router = Router();
  const svc = webPushService(db);

  router.get("/companies/:companyId/push/vapid-public-key", async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = assertHumanBoardCompanyActor(req, companyId);
    assertUuidParam(companyId, "companyId");
    const key = await svc.getCompanyVapidPublicKey(companyId, { userId });
    res.json({ publicKey: key.publicKey });
  });

  router.get("/companies/:companyId/push/subscriptions", async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = assertHumanBoardCompanyActor(req, companyId);
    assertUuidParam(companyId, "companyId");
    const items = await svc.listUserSubscriptions(companyId, userId);
    res.json({ subscriptions: items });
  });

  router.post(
    "/companies/:companyId/push/subscriptions",
    validate(upsertSubscriptionSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const userId = assertHumanBoardCompanyActor(req, companyId);
      assertUuidParam(companyId, "companyId");
      const body = req.body as z.infer<typeof upsertSubscriptionSchema>;
      const sub = await svc.upsertSubscription(companyId, userId, {
        endpoint: body.endpoint,
        p256dh: body.p256dh,
        auth: body.auth,
        notificationLevel: body.notificationLevel,
        mutedUntil: parseMutedUntil(body.mutedUntil),
        userAgent: body.userAgent ?? (typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null),
      });
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: userId,
        action: "push.subscription_upserted",
        entityType: "user_push_subscription",
        entityId: sub.id,
        details: { endpointHost: sub.endpointHost, notificationLevel: sub.notificationLevel },
      });
      res.status(201).json(sub);
    },
  );

  router.patch(
    "/companies/:companyId/push/subscriptions/:subscriptionId",
    validate(updatePreferencesSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const subscriptionId = req.params.subscriptionId as string;
      const userId = assertHumanBoardCompanyActor(req, companyId);
      assertUuidParam(companyId, "companyId");
      assertUuidParam(subscriptionId, "subscriptionId");
      const body = req.body as z.infer<typeof updatePreferencesSchema>;
      const updated = await svc.updatePreferences(companyId, userId, subscriptionId, {
        notificationLevel: body.notificationLevel,
        mutedUntil: parseMutedUntil(body.mutedUntil),
      });
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: userId,
        action: "push.preferences_updated",
        entityType: "user_push_subscription",
        entityId: updated.id,
        details: { notificationLevel: updated.notificationLevel, mutedUntil: updated.mutedUntil?.toISOString() ?? null },
      });
      res.json(updated);
    },
  );

  router.delete("/companies/:companyId/push/subscriptions/:subscriptionId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const subscriptionId = req.params.subscriptionId as string;
    const userId = assertHumanBoardCompanyActor(req, companyId);
    assertUuidParam(companyId, "companyId");
    assertUuidParam(subscriptionId, "subscriptionId");
    const revoked = await svc.revokeSubscription(companyId, userId, { id: subscriptionId });
    if (!revoked) throw notFound("Push subscription not found");
    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: userId,
      action: "push.subscription_revoked",
      entityType: "user_push_subscription",
      entityId: subscriptionId,
      details: {},
    });
    res.json({ ok: true, id: subscriptionId });
  });

  router.post(
    "/companies/:companyId/push/unsubscribe",
    validate(unsubscribeSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const userId = assertHumanBoardCompanyActor(req, companyId);
      assertUuidParam(companyId, "companyId");
      const body = req.body as z.infer<typeof unsubscribeSchema>;
      const revoked = await svc.revokeSubscription(companyId, userId, { endpoint: body.endpoint });
      if (revoked) {
        await logActivity(db, {
          companyId, actorType: "user", actorId: userId,
          action: "push.subscription_revoked", entityType: "user_push_subscription",
          entityId: userId, details: { byEndpoint: true, endpointHost: safeEndpointHost(body.endpoint) },
        });
      }
      res.json({ ok: true, revoked });
    },
  );

  return router;
}
