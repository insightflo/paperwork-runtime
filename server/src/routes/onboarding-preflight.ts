import { Router } from "express";
import type { Db } from "@paperwork/db";
import type { DeploymentMode } from "@paperwork/shared";
import { buildOnboardingReadiness } from "../services/onboarding-readiness.js";

export function onboardingPreflightRoutes(
  db: Db | undefined,
  opts: { deploymentMode: DeploymentMode },
) {
  const router = Router();

  router.get("/onboarding-readiness", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!req.actor || req.actor.type === "none") {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    const allowed =
      req.actor.type === "board" &&
      (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin === true);
    if (!allowed) {
      res.status(403).json({ error: "Instance admin access required" });
      return;
    }
    res.json(await buildOnboardingReadiness({
      db,
      deploymentMode: opts.deploymentMode,
      reqHeaders: req.headers,
    }));
  });

  return router;
}
