import { Router } from "express";
import type { Db } from "@paperwork/db";
import { z } from "zod";
import { notFound } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { validate } from "../middleware/validate.js";
import { redactEventPayload } from "../redaction.js";
import { accessService } from "../services/access.js";
import { buildApprovalDecidedDetails, shouldEmitApprovalDecided } from "../services/approval-decision-event.js";
import {
  approvalGrantScopeService,
  buildServerApprovalChoices,
  type ApprovalGrantScope,
} from "../services/approval-grant-scopes.js";
import { approvalService, heartbeatService, issueApprovalService, logActivity } from "../services/index.js";
import { assertBoard, assertCompanyAccess, assertCompanyAdminAccess, getActorInfo } from "./authz.js";

const tokenListSchema = z.array(
  z.string().refine((s) => !/[\0\r\n]/.test(s), "Control characters are not allowed")
    .transform((s) => s.trim()).pipe(z.string().min(1).max(200)),
).max(32);

const evaluateSchema = z.object({
  toolName: z.string().trim().min(1).max(160),
  prefixTokens: tokenListSchema.optional(),
  commandTokens: tokenListSchema.optional(),
  targetPath: z.string().max(1024).nullable().optional(),
  sessionKey: z.string().trim().min(1).max(200).nullable().optional(),
  protectedWrite: z.boolean().optional(),
  allowPolicyAmendment: z.boolean().optional(),
  requirementId: z.string().trim().min(1).max(200).nullable().optional(),
}).strict();

const decideScopedSchema = z.object({
  decision: z.enum(["approved", "approvedForSession", "approvedPolicyAmendment", "denied"]),
  scope: z.enum(["once", "session", "localPersistent"]),
  toolName: z.string().trim().min(1).max(160),
  prefixTokens: tokenListSchema.optional(),
  sessionKey: z.string().trim().min(1).max(200).nullable().optional(),
  protectedWrite: z.boolean().optional(),
  expectedRequirementId: z.string().trim().min(1).max(200).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  decisionNote: z.string().max(2000).nullable().optional(),
}).strict();

function parseLimit(raw: unknown): number {
  const n = typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 200) : 100;
}

export function approvalGrantScopeRoutes(db: Db) {
  const router = Router();
  const grantSvc = approvalGrantScopeService(db);
  const approvalsSvc = approvalService(db);
  const access = accessService(db);
  const heartbeat = heartbeatService(db);
  const issueApprovalsSvc = issueApprovalService(db);

  router.get("/companies/:companyId/approval-grants", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const rawScope = typeof req.query.scope === "string" ? req.query.scope : undefined;
    const scope: ApprovalGrantScope | undefined =
      rawScope === "once" || rawScope === "session" || rawScope === "localPersistent" ? rawScope : undefined;
    const grants = await grantSvc.listGrants(companyId, {
      scope,
      toolName: typeof req.query.toolName === "string" ? req.query.toolName : undefined,
      sessionKey: typeof req.query.sessionKey === "string" ? req.query.sessionKey : undefined,
      includeRevoked: req.query.includeRevoked === "true",
      limit: parseLimit(req.query.limit),
    });
    res.json({ grants });
  });

  router.post(
    "/companies/:companyId/approval-grants/evaluate",
    validate(evaluateSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const body = req.body as z.infer<typeof evaluateSchema>;
      const matchedGrant = await grantSvc.findMatchingGrant({
        companyId,
        toolName: body.toolName,
        commandTokens: body.commandTokens && body.commandTokens.length > 0 ? body.commandTokens : body.prefixTokens,
        targetPath: body.targetPath,
        sessionKey: body.sessionKey,
        protectedWrite: body.protectedWrite,
      });
      const choices = buildServerApprovalChoices(body);
      res.json({ matchedGrant, choices });
    },
  );

  router.post(
    "/approvals/:id/decide-scoped",
    validate(decideScopedSchema),
    async (req, res) => {
      // Call assertBoard before getById to prevent unauthenticated/agent UUID existence probing.
      assertBoard(req);
      const id = req.params.id as string;
      const existing = await approvalsSvc.getById(id);
      if (!existing) throw notFound("Approval not found");
      await assertCompanyAdminAccess(access, req, existing.companyId);
      const actor = getActorInfo(req);
      const body = req.body as z.infer<typeof decideScopedSchema>;
      const { approval, grant, applied } = await grantSvc.resolveScopedApproval({
        approvalId: id,
        companyId: existing.companyId,
        decision: body.decision,
        scope: body.scope,
        toolName: body.toolName,
        prefixTokens: body.prefixTokens,
        sessionKey: body.sessionKey,
        protectedWrite: body.protectedWrite,
        expectedRequirementId: body.expectedRequirementId,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
        decidedByUserId: actor.actorId,
        decisionNote: body.decisionNote,
      });

      const outcome: "approved" | "rejected" = body.decision === "denied" ? "rejected" : "approved";
      const linkedIssues = outcome === "approved" ? await issueApprovalsSvc.listIssuesForApproval(approval.id) : [];
      const linkedIssueIds = linkedIssues.map((issue) => issue.id);

      await logActivity(db, {
        companyId: approval.companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
        action: outcome === "approved" ? "approval.approved" : "approval.rejected",
        entityType: "approval", entityId: approval.id,
        details: { type: approval.type, scope: grant.scope, grantId: grant.id, linkedIssueIds },
      });
      await logActivity(db, {
        companyId: approval.companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
        action: "approval.grant_scope_recorded",
        entityType: "approval_grant_scope", entityId: grant.id,
        details: { approvalId: approval.id, decision: grant.decision, scope: grant.scope, toolName: grant.toolName },
      });
      if (shouldEmitApprovalDecided(approval)) {
        await logActivity(db, {
          companyId: approval.companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
          action: "approval.decided", entityType: "approval", entityId: approval.id,
          details: buildApprovalDecidedDetails(approval, outcome),
        });
      }

      if (outcome === "approved" && approval.requestedByAgentId) {
        const primaryIssueId = linkedIssueIds[0] ?? null;
        try {
          const wakeRun = await heartbeat.wakeup(approval.requestedByAgentId, {
            source: "automation", triggerDetail: "system", reason: "approval_approved",
            payload: { approvalId: approval.id, approvalStatus: approval.status, issueId: primaryIssueId, issueIds: linkedIssueIds },
            requestedByActorType: actor.actorType, requestedByActorId: actor.actorId,
            contextSnapshot: {
              source: "approval.approved", approvalId: approval.id, approvalStatus: approval.status,
              issueId: primaryIssueId, issueIds: linkedIssueIds, taskId: primaryIssueId, wakeReason: "approval_approved",
            },
          });
          await logActivity(db, {
            companyId: approval.companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
            action: "approval.requester_wakeup_queued", entityType: "approval", entityId: approval.id,
            details: { requesterAgentId: approval.requestedByAgentId, wakeRunId: wakeRun?.id ?? null, linkedIssueIds },
          });
        } catch (err) {
          logger.warn({ err, approvalId: approval.id, requestedByAgentId: approval.requestedByAgentId }, "failed to queue requester wakeup after scoped approval");
          await logActivity(db, {
            companyId: approval.companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
            action: "approval.requester_wakeup_failed", entityType: "approval", entityId: approval.id,
            details: { requesterAgentId: approval.requestedByAgentId, error: err instanceof Error ? err.message : String(err), linkedIssueIds },
          }).catch((logErr) => {
            logger.warn({ logErr, approvalId: approval.id }, "failed to record approval.requester_wakeup_failed activity");
          });
        }
      }

      const redactedApproval = { ...approval, payload: redactEventPayload(approval.payload) ?? {} };
      res.json({ approval: redactedApproval, grant, applied });
    },
  );

  router.post("/companies/:companyId/approval-grants/:grantId/revoke", async (req, res) => {
    const companyId = req.params.companyId as string;
    const grantId = req.params.grantId as string;
    assertBoard(req);
    await assertCompanyAdminAccess(access, req, companyId);
    const revoked = await grantSvc.revokeGrant(companyId, grantId);
    if (!revoked) throw notFound("Approval grant not found");
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
      action: "approval.grant_scope_revoked", entityType: "approval_grant_scope", entityId: revoked.id,
      details: { toolName: revoked.toolName, scope: revoked.scope },
    });
    res.json({ grant: revoked });
  });

  return router;
}
