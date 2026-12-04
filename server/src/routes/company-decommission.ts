import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { companyDecommissionRequestSchema } from "@paperclipai/shared/validators/company-decommission";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { accessService } from "../services/access.js";
import {
  CompanyHasActiveRunsError,
  decommissionCompany,
} from "../services/company-decommission/index.js";
import { assertBoard, assertCompanyAdminAccess, getActorInfo } from "./authz.js";

export function companyDecommissionRoutes(db: Db) {
  const router = Router();

  router.post(
    "/:companyId/decommission",
    validate(companyDecommissionRequestSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const access = accessService(db);
      assertBoard(req);
      await assertCompanyAdminAccess(access, req, companyId);

      const body = req.body as {
        mode: "archive" | "purge";
        confirmCompanyName: string;
        dryRun: boolean;
        cancelInFlightRuns: boolean;
        reason?: string;
      };
      if (
        body.mode === "purge" &&
        !(req.actor.source === "local_implicit" || req.actor.isInstanceAdmin)
      ) {
        throw forbidden("Instance admin required for purge decommission");
      }

      const actor = getActorInfo(req);
      try {
        const receipt = await decommissionCompany(db, {
          companyId,
          mode: body.mode,
          confirmCompanyName: body.confirmCompanyName,
          dryRun: body.dryRun,
          cancelInFlightRuns: body.cancelInFlightRuns,
          reason: body.reason,
          actor: { actorType: actor.actorType, actorId: actor.actorId },
        });
        res.set("Cache-Control", "no-store");
        res.json(receipt);
      } catch (err) {
        if (err instanceof CompanyHasActiveRunsError) {
          res.set("Cache-Control", "no-store");
          res.status(409).json({
            error: "company_has_active_runs",
            activeRunIds: err.activeRunIds,
            count: err.count,
          });
          return;
        }
        throw err;
      }
    },
  );

  return router;
}
