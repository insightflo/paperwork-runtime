import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { joinRequests } from "@paperclipai/db";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
import { accessService } from "../services/access.js";
import { dashboardService } from "../services/dashboard.js";
import { assertCompanyAccess } from "./authz.js";

export function sidebarBadgeRoutes(db: Db) {
  const router = Router();
  const svc = sidebarBadgeService(db);
  const access = accessService(db);
  const dashboard = dashboardService(db);

  router.get("/companies/:companyId/sidebar-badges", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const canApproveJoinsPromise = (async () => {
      if (req.actor.type === "board") {
        return (
          req.actor.source === "local_implicit" ||
          Boolean(req.actor.isInstanceAdmin) ||
          (await access.canUser(companyId, req.actor.userId, "joins:approve"))
        );
      }
      if (req.actor.type === "agent" && req.actor.agentId) {
        return access.hasPermission(companyId, "agent", req.actor.agentId, "joins:approve");
      }
      return false;
    })();

    const badgesPromise = svc.get(companyId);
    const alertInputsPromise = dashboard.sidebarAlertInputs(companyId);
    const joinRequestCountPromise = canApproveJoinsPromise.then((canApproveJoins) =>
      canApproveJoins
        ? db
          .select({ count: sql<number>`count(*)` })
          .from(joinRequests)
          .where(and(eq(joinRequests.companyId, companyId), eq(joinRequests.status, "pending_approval")))
          .then((rows) => Number(rows[0]?.count ?? 0))
        : 0,
    );

    const [badges, alertInputs, joinRequestCount] = await Promise.all([
      badgesPromise,
      alertInputsPromise,
      joinRequestCountPromise,
    ]);
    badges.joinRequests = joinRequestCount;
    const hasFailedRuns = badges.failedRuns > 0;
    const alertsCount =
      (alertInputs.agentErrorCount > 0 && !hasFailedRuns ? 1 : 0) +
      (alertInputs.monthBudgetCents > 0 && alertInputs.monthUtilizationPercent >= 80 ? 1 : 0);
    badges.inbox = badges.failedRuns + alertsCount + joinRequestCount + badges.approvals;

    res.json(badges);
  });

  return router;
}
