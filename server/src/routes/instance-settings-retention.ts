import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  DISK_RETENTION_OUT_OF_SCOPE,
  patchInstanceDiskRetentionSettingsSchema,
  runDiskRetentionRequestSchema,
} from "@paperclipai/shared/validators/disk-retention";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { instanceSettingsService, logActivity } from "../services/index.js";
import {
  DiskRetentionAlreadyRunningError,
  getDiskRetentionRunState,
  resolveEffectiveDiskRetentionPolicy,
  runDiskRetentionSweep,
} from "../services/disk-retention/index.js";
import { getActorInfo } from "./authz.js";

function assertCanManageInstanceSettings(req: Request) {
  if (req.actor.type !== "board") {
    throw forbidden("Board access required");
  }
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
    return;
  }
  throw forbidden("Instance admin access required");
}

export function instanceSettingsRetentionRoutes(db: Db) {
  const router = Router();
  const svc = instanceSettingsService(db);

  router.get("/instance/settings/retention", async (req, res) => {
    assertCanManageInstanceSettings(req);
    res.setHeader("Cache-Control", "no-store");
    const effective = await resolveEffectiveDiskRetentionPolicy(db);
    const state = getDiskRetentionRunState();
    res.json({
      effective,
      lastRun: state.lastRun,
      inFlight: state.inFlight,
      outOfScope: DISK_RETENTION_OUT_OF_SCOPE,
    });
  });

  router.patch(
    "/instance/settings/retention",
    validate(patchInstanceDiskRetentionSettingsSchema),
    async (req, res) => {
      assertCanManageInstanceSettings(req);
      res.setHeader("Cache-Control", "no-store");
      const updated = await svc.updateGeneral({ diskRetention: req.body });
      const actor = getActorInfo(req);
      const companyIds = await svc.listCompanyIds();
      await Promise.all(
        companyIds.map((companyId) =>
          logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            action: "instance.settings.retention_updated",
            entityType: "instance_settings",
            entityId: updated.id,
            details: {
              changedKeys: Object.keys(req.body).sort(),
              diskRetention: updated.general.diskRetention ?? null,
            },
          }),
        ),
      );
      res.json({ effective: await resolveEffectiveDiskRetentionPolicy(db) });
    },
  );

  router.post(
    "/instance/settings/retention/run",
    validate(runDiskRetentionRequestSchema),
    async (req, res) => {
      assertCanManageInstanceSettings(req);
      res.setHeader("Cache-Control", "no-store");
      let report;
      try {
        report = await runDiskRetentionSweep(db, {
          dryRun: req.body.dryRun,
          policies: req.body.policies,
        });
      } catch (err) {
        if (err instanceof DiskRetentionAlreadyRunningError) {
          res.status(409).json({ error: "disk_retention_already_running" });
          return;
        }
        throw err;
      }
      const actor = getActorInfo(req);
      const companyIds = await svc.listCompanyIds();
      await Promise.all(
        companyIds.map((companyId) =>
          logActivity(db, {
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            action: "instance.settings.retention_run",
            entityType: "instance_settings",
            entityId: "default",
            details: {
              runId: report.runId,
              dryRun: report.dryRun,
              totals: report.totals,
              policies: report.policies.map((p) => ({
                policy: p.policy,
                skippedReason: p.skippedReason ?? null,
                candidateFiles: p.candidateFiles,
                deletedFiles: p.deletedFiles,
                freedBytes: p.freedBytes,
                skippedProtected: p.skippedProtected,
                errorCount: p.errors.length,
              })),
            },
          }),
        ),
      );
      res.json(report);
    },
  );

  return router;
}
