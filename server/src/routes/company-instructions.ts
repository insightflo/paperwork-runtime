import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { upsertCompanyInstructionFileSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { accessService, agentService, companyInstructionsService, logActivity } from "../services/index.js";
import { assertCompanyAccess, assertCompanyAdminAccess, assertCompanyWriteAccess, getActorInfo } from "./authz.js";
import { assertCanMutateCompanyInstructions } from "./company-instructions-authz.js";
import {
  createOrgMemoryProposalSchema,
  decideOrgMemoryProposalSchema,
  orgMemoryProposalService,
} from "../services/org-memory-proposals.js";

export function companyInstructionRoutes(db: Db) {
  const router = Router();
  const agents = agentService(db);
  const access = accessService(db);
  const svc = companyInstructionsService();
  const proposals = orgMemoryProposalService(db, svc);

  const assertMutation = (req: Parameters<typeof assertCanMutateCompanyInstructions>[0]["req"], companyId: string) =>
    assertCanMutateCompanyInstructions({ req, companyId, agents, access });

  router.get("/companies/:companyId/instructions", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.list(companyId));
  });

  router.get("/companies/:companyId/instructions/file", async (req, res) => {
    const companyId = req.params.companyId as string;
    const relativePath = typeof req.query.path === "string" ? req.query.path : "";
    assertCompanyAccess(req, companyId);
    if (!relativePath.trim()) {
      res.status(422).json({ error: "Query parameter 'path' is required" });
      return;
    }
    const result = await svc.readFile(companyId, relativePath);
    if (!result) {
      res.status(404).json({ error: "Company instruction file not found" });
      return;
    }
    res.json(result);
  });

  router.put(
    "/companies/:companyId/instructions/file",
    validate(upsertCompanyInstructionFileSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertMutation(req, companyId);
      const result = await svc.writeFile(companyId, req.body.path, req.body.content);
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "company.instructions_file_updated",
        entityType: "company",
        entityId: companyId,
        details: {
          path: result.path,
          size: result.size,
        },
      });
      res.json(result);
    },
  );

  router.delete("/companies/:companyId/instructions/file", async (req, res) => {
    const companyId = req.params.companyId as string;
    const relativePath = typeof req.query.path === "string" ? req.query.path : "";
    await assertMutation(req, companyId);
    if (!relativePath.trim()) {
      res.status(422).json({ error: "Query parameter 'path' is required" });
      return;
    }
    const result = await svc.deleteFile(companyId, relativePath);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "company.instructions_file_deleted",
      entityType: "company",
      entityId: companyId,
      details: { path: result.path },
    });
    res.json(result);
  });

  router.get("/companies/:companyId/org-memory/proposals", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const status =
      typeof req.query.status === "string" && req.query.status.trim()
        ? req.query.status.trim()
        : undefined;
    res.json(await proposals.list(companyId, status));
  });

  router.get("/companies/:companyId/org-memory/proposals/:proposalId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const proposalId = req.params.proposalId as string;
    assertCompanyAccess(req, companyId);
    const proposal = await proposals.getById(companyId, proposalId);
    if (!proposal) {
      res.status(404).json({ error: "Org memory proposal not found" });
      return;
    }
    res.json(proposal);
  });

  router.post(
    "/companies/:companyId/org-memory/proposals",
    validate(createOrgMemoryProposalSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertCompanyWriteAccess(access, req, companyId);
      const actor = getActorInfo(req);
      const created = await proposals.propose(companyId, actor, req.body);
      res.status(201).json(created);
    },
  );

  router.post(
    "/companies/:companyId/org-memory/proposals/:proposalId/approve",
    validate(decideOrgMemoryProposalSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const proposalId = req.params.proposalId as string;
      await assertCompanyAdminAccess(access, req, companyId);
      const decidedByUserId = req.actor.userId ?? "local-board";
      const result = await proposals.approve(
        companyId,
        proposalId,
        decidedByUserId,
        req.body.decisionNote,
      );
      res.json(result);
    },
  );

  router.post(
    "/companies/:companyId/org-memory/proposals/:proposalId/reject",
    validate(decideOrgMemoryProposalSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const proposalId = req.params.proposalId as string;
      await assertCompanyAdminAccess(access, req, companyId);
      const decidedByUserId = req.actor.userId ?? "local-board";
      const rejected = await proposals.reject(
        companyId,
        proposalId,
        decidedByUserId,
        req.body.decisionNote,
      );
      res.json(rejected);
    },
  );

  return router;
}
