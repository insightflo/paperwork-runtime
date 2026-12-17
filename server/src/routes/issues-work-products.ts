import { createReadStream, statSync } from "node:fs";
import path from "node:path";
import type { Router } from "express";
import type { Db } from "@paperwork/db";
import {
  createIssueWorkProductSchema,
  updateIssueWorkProductSchema,
} from "@paperwork/shared";
import {
  type accessService,
  heartbeatService,
  type issueService,
  logActivity,
  type workProductService,
} from "../services/index.js";
import { validate } from "../middleware/validate.js";
import { hermesOpsMutationGuard } from "../middleware/hermes-ops-mutation-guard.js";
import { logger } from "../middleware/logger.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { assertCompanyWriteAccess } from "./authz-write.js";
import { resolveWorkProductBrowserOpenTarget, resolveWorkProductLocalFilePath } from "../services/work-products.js";
import { resolveAgentWorkProductRouteGuard } from "../services/issue-execution-cards/work-product-route-guard.js";
import { handleDelegatedArtifactHandback } from "../services/delegated-artifact-handback.js";

function contentTypeForWorkProductPath(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".html" || extension === ".htm") return "text/html; charset=utf-8";
  if (extension === ".md" || extension === ".markdown") return "text/markdown; charset=utf-8";
  if (extension === ".txt" || extension === ".log") return "text/plain; charset=utf-8";
  if (extension === ".json") return "application/json; charset=utf-8";
  if (extension === ".pdf") return "application/pdf";
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".gif") return "image/gif";
  if (extension === ".svg") return "image/svg+xml";
  if (extension === ".webp") return "image/webp";
  return "application/octet-stream";
}

type IssueWorkProductRouteDependencies = {
  db: Db;
  svc: ReturnType<typeof issueService>;
  access: ReturnType<typeof accessService>;
  workProductsSvc: ReturnType<typeof workProductService>;
};

export function registerIssueWorkProductListRoute(router: Router, deps: IssueWorkProductRouteDependencies) {
  const { svc, workProductsSvc } = deps;

  router.get("/issues/:id/work-products", async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    const workProducts = await workProductsSvc.listForIssue(issue.id);
    res.json(workProducts);
  });
}

export function registerIssueWorkProductMutationRoutes(router: Router, deps: IssueWorkProductRouteDependencies) {
  const { db, svc, access, workProductsSvc } = deps;

  router.post("/issues/:id/work-products", hermesOpsMutationGuard("issue.work-products.create"), validate(createIssueWorkProductSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, issue.companyId);
    const actor = getActorInfo(req);
    const workProductRouteGuard = await resolveAgentWorkProductRouteGuard({
      db,
      companyId: issue.companyId,
      issueId: issue.id,
      actorType: actor.actorType,
    });
    if (workProductRouteGuard.block) {
      res.status(422).json({ error: workProductRouteGuard.message ?? "blocked" });
      return;
    }
    const product = await workProductsSvc.createForIssue(issue.id, issue.companyId, {
      ...req.body,
      projectId: req.body.projectId ?? issue.projectId ?? null, createdByRunId: actor.runId ?? null,
    });
    if (!product) {
      res.status(422).json({ error: "Invalid work product payload" });
      return;
    }
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.work_product_created",
      entityType: "issue",
      entityId: issue.id,
      details: { workProductId: product.id, type: product.type, provider: product.provider },
    });
    try {
      await handleDelegatedArtifactHandback({
        db,
        heartbeat: heartbeatService(db),
        childIssueId: issue.id,
        childWorkProductId: product.id,
        requestedByActorType: actor.actorType,
        requestedByActorId: actor.actorId,
        sourceRunId: actor.runId,
      });
    } catch (err) {
      logger.warn(
        { err, issueId: issue.id, workProductId: product.id },
        "failed to hand back delegated workProduct to parent workflow issue",
      );
    }
    res.status(201).json(product);
  });

  router.patch("/work-products/:workProductId", hermesOpsMutationGuard("issue.work-products.update"), validate(updateIssueWorkProductSchema), async (req, res) => {
    const id = req.params.workProductId as string;
    const existing = await workProductsSvc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, existing.companyId);
    const product = await workProductsSvc.update(id, req.body);
    if (!product) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.work_product_updated",
      entityType: "issue",
      entityId: existing.issueId,
      details: { workProductId: product.id, changedKeys: Object.keys(req.body).sort() },
    });
    res.json(product);
  });

  router.post("/work-products/:workProductId/open", async (req, res) => {
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }

    const id = req.params.workProductId as string;
    const existing = await workProductsSvc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    assertCompanyAccess(req, existing.companyId);

    const target = resolveWorkProductBrowserOpenTarget(existing);
    if (!target) {
      res.status(422).json({ error: "Work product has no browser-openable URL or local file path", code: "no_open_target" });
      return;
    }

    res.json({ ok: true, target });
  });

  router.get("/work-products/:workProductId/content", async (req, res, next) => {
    const id = req.params.workProductId as string;
    const existing = await workProductsSvc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    assertCompanyAccess(req, existing.companyId);

    const filePath = resolveWorkProductLocalFilePath(existing);
    if (!filePath) {
      res.status(422).json({ error: "Work product has no local file path", code: "no_local_path" });
      return;
    }

    let stat;
    try {
      stat = statSync(filePath);
    } catch {
      res.status(404).json({ error: "Work product path does not exist", code: "path_not_found" });
      return;
    }
    if (!stat.isFile()) {
      res.status(422).json({ error: "Work product path is not a file", code: "not_a_file" });
      return;
    }

    res.setHeader("Content-Type", contentTypeForWorkProductPath(filePath));
    res.setHeader("Content-Length", String(stat.size));
    res.setHeader("Cache-Control", "private, max-age=60");
    const filename = path.basename(filePath) || "work-product";
    res.setHeader("Content-Disposition", `inline; filename=\"${filename.replaceAll("\"", "")}\"`);

    const stream = createReadStream(filePath);
    stream.on("error", (err) => {
      next(err);
    });
    stream.pipe(res);
  });

  router.delete("/work-products/:workProductId", hermesOpsMutationGuard("issue.work-products.delete"), async (req, res) => {
    const id = req.params.workProductId as string;
    const existing = await workProductsSvc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, existing.companyId);
    const removed = await workProductsSvc.remove(id);
    if (!removed) {
      res.status(404).json({ error: "Work product not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.work_product_deleted",
      entityType: "issue",
      entityId: existing.issueId,
      details: { workProductId: removed.id, type: removed.type },
    });
    res.json(removed);
  });
}
