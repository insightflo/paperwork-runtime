import { Router } from "express";
import type { Db } from "@paperwork/db";
import { badRequest } from "../errors.js";
import { accessService } from "../services/access.js";
import {
  createOrExtendMissionFindingSuppression,
  listMissionFindingSuppressions,
  revokeMissionFindingSuppression,
} from "../services/missions/mission-finding-suppressions.js";
import { assertCompanyAccess, assertCompanyWriteAccess, getActorInfo } from "./authz.js";

function parseIncludeInactive(raw: unknown): boolean {
  if (raw === undefined) return false;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw badRequest("includeInactive must be 'true' or 'false'");
}

function asBodyRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

export function missionFindingSuppressionRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);

  router.get("/companies/:companyId/missions/:missionId/finding-suppressions", async (req, res) => {
    const companyId = req.params.companyId as string;
    const missionId = req.params.missionId as string;
    assertCompanyAccess(req, companyId);
    const includeInactive = parseIncludeInactive(req.query.includeInactive);
    const suppressions = await listMissionFindingSuppressions(db, companyId, missionId, { includeInactive });
    res.json({ suppressions });
  });

  router.post("/companies/:companyId/missions/:missionId/finding-suppressions", async (req, res) => {
    const companyId = req.params.companyId as string;
    const missionId = req.params.missionId as string;
    await assertCompanyWriteAccess(access, req, companyId);
    const actor = getActorInfo(req);
    const body = asBodyRecord(req.body);
    const suppression = await createOrExtendMissionFindingSuppression(db, {
      companyId,
      missionId,
      findingCode: body.findingCode,
      findingKey: body.findingKey,
      ttlHours: body.ttlHours,
      reason: body.reason,
      actor,
    });
    res.status(201).json(suppression);
  });

  router.delete(
    "/companies/:companyId/missions/:missionId/finding-suppressions/:suppressionId",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const missionId = req.params.missionId as string;
      const suppressionId = req.params.suppressionId as string;
      await assertCompanyWriteAccess(access, req, companyId);
      const actor = getActorInfo(req);
      const suppression = await revokeMissionFindingSuppression(db, companyId, missionId, suppressionId, actor);
      res.status(200).json(suppression);
    },
  );

  return router;
}
