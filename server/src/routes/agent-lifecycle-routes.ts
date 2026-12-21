import type { Request, Response, Router } from "express";
import type { Db } from "@paperwork/db";
import { updateAgentSchema } from "@paperwork/shared";
import { validate } from "../middleware/validate.js";
import {
  type accessService,
  type agentService,
  type heartbeatService,
  logActivity,
  mergeAgentConfig,
  type secretService,
  syncInstructionsBundleConfigFromFilePath,
} from "../services/index.js";
import { collectAgentConfigHygieneWarnings, type ConfigHygieneWarning } from "../services/config-hygiene-warnings.js";
import { assertBoard, assertCompanyAdminAccess, getActorInfo } from "./authz.js";
import { logger } from "../middleware/logger.js";
import { syncDevinCliHealthForCompany } from "../services/devin-cli-health-monitor.js";

type AgentLifecycleRouteDependencies = {
  db: Db;
  svc: ReturnType<typeof agentService>;
  access: ReturnType<typeof accessService>;
  heartbeat: ReturnType<typeof heartbeatService>;
  secretsSvc: ReturnType<typeof secretService>;
  strictSecretsMode: boolean;
  knownInstructionsPathKeys: Set<string>;
  assertCanUpdateAgent: (req: Request, targetAgent: { id: string; companyId: string }) => Promise<void>;
  assertCanCreateAgentsForCompany: (req: Request, companyId: string, targetAgentId?: string | null) => Promise<void>;
  assertCanManageInstructionsPath: (req: Request, targetAgent: { id: string; companyId: string }) => Promise<void>;
  mergeDefaultParentIssueIdIntoMetadata: (input: Record<string, unknown>) => Record<string, unknown>;
  applyCreateDefaultsByAdapterType: (adapterType: string | null | undefined, adapterConfig: Record<string, unknown>) => Record<string, unknown>;
  assertAdapterConfigConstraints: (companyId: string, adapterType: string | null | undefined, adapterConfig: Record<string, unknown>) => Promise<void>;
  summarizeAgentUpdateDetails: (patch: Record<string, unknown>) => Record<string, unknown>;
  emitConfigHygieneWarnings: (res: Response, scope: Record<string, unknown>, warnings: readonly ConfigHygieneWarning[]) => void;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function registerAgentLifecycleRoutes(router: Router, deps: AgentLifecycleRouteDependencies) {
  const {
    db, svc, access, heartbeat, secretsSvc, strictSecretsMode, knownInstructionsPathKeys,
    assertCanUpdateAgent, assertCanCreateAgentsForCompany, assertCanManageInstructionsPath,
    mergeDefaultParentIssueIdIntoMetadata, applyCreateDefaultsByAdapterType,
    assertAdapterConfigConstraints, summarizeAgentUpdateDetails, emitConfigHygieneWarnings,
  } = deps;

  router.patch("/agents/:id", validate(updateAgentSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await svc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    await assertCanUpdateAgent(req, existing);
    if (req.actor.type === "board" && req.body.reportsTo !== undefined && req.body.reportsTo !== existing.reportsTo) {
      await assertCanCreateAgentsForCompany(req, existing.companyId, req.body.reportsTo ?? null);
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "permissions")) {
      res.status(422).json({ error: "Use /api/agents/:id/permissions for permission changes" });
      return;
    }

    const patchData = mergeDefaultParentIssueIdIntoMetadata(req.body as Record<string, unknown>);
    if (Object.prototype.hasOwnProperty.call(patchData, "adapterConfig")) {
      const adapterConfig = asRecord(patchData.adapterConfig);
      if (!adapterConfig) {
        res.status(422).json({ error: "adapterConfig must be an object" });
        return;
      }
      const changingInstructionsPath = Object.keys(adapterConfig).some((key) =>
        knownInstructionsPathKeys.has(key),
      );
      if (changingInstructionsPath) {
        await assertCanManageInstructionsPath(req, existing);
      }
      patchData.adapterConfig = adapterConfig;
    }

    const requestedAdapterType =
      typeof patchData.adapterType === "string" ? patchData.adapterType : existing.adapterType;
    const patchHasAdapterConfig = Object.prototype.hasOwnProperty.call(patchData, "adapterConfig");
    const touchesAdapterConfiguration =
      Object.prototype.hasOwnProperty.call(patchData, "adapterType") ||
      patchHasAdapterConfig;
    if (touchesAdapterConfiguration) {
      const rawEffectiveAdapterConfig = patchHasAdapterConfig
        ? (asRecord(patchData.adapterConfig) ?? {})
        : mergeAgentConfig(existing);
      const effectiveAdapterConfig = applyCreateDefaultsByAdapterType(
        requestedAdapterType,
        rawEffectiveAdapterConfig,
      );
      const normalizedEffectiveAdapterConfig = await secretsSvc.normalizeAdapterConfigForPersistence(
        existing.companyId,
        effectiveAdapterConfig,
        { strictMode: strictSecretsMode },
      );
      patchData.adapterConfig = syncInstructionsBundleConfigFromFilePath(existing, normalizedEffectiveAdapterConfig);
      if (
        !patchHasAdapterConfig &&
        requestedAdapterType !== existing.adapterType
      ) {
        // P4 rule (b): the fabricated fallback config carries the merged env; a
        // bare adapterType switch must reset engine env instead of replacing it.
        // Drop env from the patch so the update normalizer applies the
        // engine-env reset while agentConfig.env stays untouched.
        const fabricatedConfig = asRecord(patchData.adapterConfig) ?? {};
        const { env: _env, ...withoutEnv } = fabricatedConfig;
        patchData.adapterConfig = withoutEnv;
      }
    }
    if (touchesAdapterConfiguration && requestedAdapterType === "opencode_local") {
      const effectiveAdapterConfig = asRecord(patchData.adapterConfig) ?? {};
      // Model discovery needs the effective env from BOTH config columns.
      const mergedExisting = mergeAgentConfig(existing);
      const validationConfig = { ...effectiveAdapterConfig };
      if (!Object.prototype.hasOwnProperty.call(validationConfig, "env")) {
        const mergedEnv = asRecord(mergedExisting.env);
        if (mergedEnv) {
          validationConfig.env = mergedEnv;
        }
      }
      await assertAdapterConfigConstraints(
        existing.companyId,
        requestedAdapterType,
        validationConfig,
      );
    }

    const actor = getActorInfo(req);
    const agent = await svc.update(id, patchData, {
      recordRevision: {
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        source: "patch",
      },
    });
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "agent.updated",
      entityType: "agent",
      entityId: agent.id,
      details: summarizeAgentUpdateDetails(patchData),
    });

    if (agent.adapterType === "devin_local") {
      const command = asRecord(agent.adapterConfig)?.command;
      void syncDevinCliHealthForCompany(db, agent.companyId, {
        command: typeof command === "string" ? command : undefined,
      }).catch((err) => logger.warn({ err, agentId: agent.id }, "devin cli health sync failed"));
    }

    emitConfigHygieneWarnings(res, { agentId: agent.id, companyId: agent.companyId }, collectAgentConfigHygieneWarnings({
      role: agent.role,
      adapterType: agent.adapterType,
      adapterConfig: asRecord(agent.adapterConfig),
    }));
    res.json(agent);
  });

  router.post("/agents/:id/pause", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await svc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    await assertCanCreateAgentsForCompany(req, existing.companyId, existing.id);
    const agent = await heartbeat.pauseAgent(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.paused",
      entityType: "agent",
      entityId: agent.id,
    });

    res.json(agent);
  });

  router.post("/agents/:id/resume", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await svc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    await assertCanCreateAgentsForCompany(req, existing.companyId, existing.id);
    const agent = await heartbeat.resumeAgent(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.resumed",
      entityType: "agent",
      entityId: agent.id,
    });

    await heartbeat.resumeQueuedRuns(agent.id);

    res.json(agent);
  });

  router.post("/agents/:id/terminate", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await svc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    await assertCanCreateAgentsForCompany(req, existing.companyId, existing.id);
    const agent = await heartbeat.terminateAgent(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.terminated",
      entityType: "agent",
      entityId: agent.id,
    });

    res.json(agent);
  });

  router.delete("/agents/:id", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await svc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    await assertCompanyAdminAccess(access, req, existing.companyId);
    const agent = await svc.remove(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.deleted",
      entityType: "agent",
      entityId: agent.id,
    });

    res.json({ ok: true });
  });

}
