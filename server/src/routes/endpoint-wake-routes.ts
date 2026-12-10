import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperwork/db";
import { accessService } from "../services/access.js";
import {
  deleteEndpointWakeConfig, getEndpointWakeConfig, triggerEndpointWakeWebhook, upsertEndpointWakeConfig,
} from "../services/endpoint-wake-webhook.js";
import { assertCompanyAdminAccess } from "./authz.js";

const upsertBody = z.object({
  enabled: z.boolean(),
  url: z.string().min(1).max(2048),
  secretId: z.string().uuid().nullable().optional(),
  cooldownSec: z.number().int().min(30).max(86400).optional(),
}).strict();
const wakeBody = z.object({ force: z.literal(true).optional() }).strict();
const wakeParams = z.object({
  companyId: z.string().uuid(), deviceId: z.string().uuid(),
}).strict();

function params(req: Request) {
  return wakeParams.parse(req.params);
}
function actorId(req: Request): string | null {
  if (req.actor.type === "agent") return req.actor.agentId ?? null;
  return req.actor.type === "board" ? req.actor.userId ?? null : null;
}

export function endpointWakeRoutes(db: Db): Router {
  const router = Router();
  const access = accessService(db);
  async function scoped(req: Request) {
    const ids = params(req);
    await assertCompanyAdminAccess(access, req, ids.companyId);
    return ids;
  }

  router.get("/companies/:companyId/endpoints/:deviceId/wake-webhook", async (req, res) => {
    const { companyId, deviceId } = await scoped(req);
    res.json(await getEndpointWakeConfig(db, companyId, deviceId));
  });
  router.put("/companies/:companyId/endpoints/:deviceId/wake-webhook", async (req, res) => {
    const { companyId, deviceId } = await scoped(req);
    const body = upsertBody.parse(req.body);
    res.json(await upsertEndpointWakeConfig(db, companyId, deviceId, body, actorId(req)));
  });
  router.delete("/companies/:companyId/endpoints/:deviceId/wake-webhook", async (req, res) => {
    const { companyId, deviceId } = await scoped(req);
    res.json(await deleteEndpointWakeConfig(db, companyId, deviceId, actorId(req)));
  });
  router.post("/companies/:companyId/endpoints/:deviceId/wake", async (req, res) => {
    const { companyId, deviceId } = await scoped(req);
    wakeBody.parse(req.body ?? {});
    res.json(await triggerEndpointWakeWebhook(db, {
      companyId, deviceId, reason: "manual_force", actorId: actorId(req), force: true,
    }));
  });
  return router;
}
