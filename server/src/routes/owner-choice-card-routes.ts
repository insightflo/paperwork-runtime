import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { createMissionOwnerChoiceCardSchema } from "@paperclipai/shared/validators/operator-decision";
import { unauthorized } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService } from "../services/access.js";
import { emitMissionOwnerChoiceCard } from "../services/missions/owner-choice-card-emit.js";
import type { OperatorDecisionActor } from "../services/operator-decision-create.js";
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
