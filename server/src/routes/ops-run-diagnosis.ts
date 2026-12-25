// server/src/routes/ops-run-diagnosis.ts
//
// [S5-1a] GET /api/companies/:companyId/ops/runs/:runId/diagnosis
// Read-only diagnosis of one heartbeat run for the in-house operations bot
// (an ordinary agent key of the same company). Board actors keep their usual
// company fence. No writes, wakes, locks, activity entries or caches.
//
// Unknown run, run of another company, and malformed ids all answer 404 with no
// difference between them: both path ids are validated as UUIDs BEFORE any query
// so a malformed value can never reach PostgreSQL as a uuid literal (500).

import { Router } from "express";
import type { Db } from "@paperwork/db";
import { notFound } from "../errors.js";
import { loadOpsRunDiagnosis } from "../services/ops-run-diagnosis.js";
import { assertCompanyAccess } from "./authz.js";

/**
 * Rework 2: the UUID pattern is compared EXACTLY as given — no trimming. The
 * shared `isUuidLike` trims first, so a whitespace-padded id passed validation,
 * reached PostgreSQL as a uuid literal and answered 400 instead of the required
 * 404 (same shape as the shared helper otherwise: versions 1-5, variant [89ab]).
 */
const EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function opsRunDiagnosisRoutes(db: Db) {
  const router = Router();

  router.get("/companies/:companyId/ops/runs/:runId/diagnosis", (req, res, next) => {
    try {
      const { companyId, runId } = req.params;
      if (typeof companyId !== "string" || typeof runId !== "string" || !EXACT_UUID_RE.test(companyId) || !EXACT_UUID_RE.test(runId)) {
        throw notFound();
      }
      assertCompanyAccess(req, companyId);
      loadOpsRunDiagnosis(db, { companyId, runId })
        .then((diagnosis) => {
          if (!diagnosis) {
            res.status(404).json({ error: "Not found" });
            return;
          }
          res.json(diagnosis);
        })
        .catch(next);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
