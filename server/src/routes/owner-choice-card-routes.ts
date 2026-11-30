import { and, eq } from "drizzle-orm";
import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { missions } from "@paperclipai/db";
import { createMissionOwnerChoiceCardSchema } from "@paperclipai/shared/validators/operator-decision";
import { notFound, unauthorized } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService } from "../services/access.js";
import { emitMissionOwnerChoiceCard } from "../services/missions/owner-choice-card-emit.js";
import type { OperatorDecisionActor } from "../services/operator-decision-create.js";
import { operatorDecisionReadService } from "../services/operator-decisions-read.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { assertCompanyWriteAccess } from "./authz-write.js";

function requestActor(req: Request): OperatorDecisionActor {
  if (req.actor.type === "agent") {
    if (!req.actor.agentId) throw unauthorized();
    return { type: "agent", id: req.actor.agentId };
  }
  if (req.actor.type === "board") return { type: "user", id: req.actor.userId ?? "board" };
  throw unauthorized();
}

export function ownerChoiceCardRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);
  const read = operatorDecisionReadService(db);

  router.get(
    "/companies/:companyId/missions/:missionId/owner-choice-cards",
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      const missionId = req.params.missionId as string;
      assertCompanyAccess(req, companyId);
      const mission = await db.select({ id: missions.id }).from(missions)
        .where(and(eq(missions.id, missionId), eq(missions.companyId, companyId)))
        .then((rows) => rows[0] ?? null);
      if (!mission) throw notFound("Mission not found");
      // 경로 표기(하이픈/대소문자 변형 가능)가 아니라 조회된 미션의 정규 UUID 를 넘긴다.
      res.json({ data: await read.listPendingOwnerChoiceCards(companyId, mission.id) });
    },
  );

  router.post(
    "/companies/:companyId/missions/:missionId/owner-choice-cards",
    validate(createMissionOwnerChoiceCardSchema, 422),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertCompanyWriteAccess(access, req, companyId);
      const result = await emitMissionOwnerChoiceCard(db, {
        ...req.body,
        companyId,
        missionId: req.params.missionId as string,
        actor: requestActor(req),
      });
      res.status(result.replayed ? 200 : 201).json({ data: result.decision, replayed: result.replayed });
    },
  );

  return router;
}
