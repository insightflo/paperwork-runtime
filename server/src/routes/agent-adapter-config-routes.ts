import type { Request, Router } from "express";
import type { Db } from "@paperwork/db";
import {
  agentSkillSyncSchema,
  testAdapterEnvironmentSchema,
  type AgentSkillSnapshot,
} from "@paperwork/shared";
import {
  readPaperclipSkillSyncPreference,
  type PaperclipSkillEntry,
} from "@paperwork/adapter-utils/server-utils";
import { validate } from "../middleware/validate.js";
import {
  type agentService,
  type companySkillService,
  logActivity,
  mergeAgentConfig,
  type secretService,
} from "../services/index.js";
import { unprocessable } from "../errors.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { findServerAdapter, listAdapterModels, listAdapterModelEfforts } from "../adapters/index.js";
import { logger } from "../middleware/logger.js";
import { probeDevinCliHealth } from "../services/devin-cli-health-monitor.js";

type AgentAdapterConfigRouteDependencies = {
  db: Db;
  svc: ReturnType<typeof agentService>;
  companySkills: ReturnType<typeof companySkillService>;
  secretsSvc: ReturnType<typeof secretService>;
  strictSecretsMode: boolean;
  assertCanReadConfigurations: (req: Request, companyId: string) => Promise<unknown>;
  assertCanUpdateAgent: (req: Request, targetAgent: { id: string; companyId: string }) => Promise<void>;
  buildRuntimeSkillConfig: (
    companyId: string,
    adapterType: string,
    config: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  resolveDesiredSkillAssignment: (
    companyId: string,
    adapterType: string,
    adapterConfig: Record<string, unknown>,
    requestedDesiredSkills: string[] | undefined,
  ) => Promise<{
    adapterConfig: Record<string, unknown>;
    desiredSkills: string[] | null;
    runtimeSkillEntries: PaperclipSkillEntry[] | null;
  }>;
};

function buildUnsupportedSkillSnapshot(
  adapterType: string,
  desiredSkills: string[] = [],
): AgentSkillSnapshot {
  return {
    adapterType,
    supported: false,
    mode: "unsupported",
    desiredSkills,
    entries: [],
    warnings: ["This adapter does not implement skill sync yet."],
  };
}

export function registerAgentAdapterConfigRoutes(router: Router, deps: AgentAdapterConfigRouteDependencies) {
  const {
    db,
    svc,
    companySkills,
    secretsSvc,
    strictSecretsMode,
    assertCanReadConfigurations,
    assertCanUpdateAgent,
    buildRuntimeSkillConfig,
    resolveDesiredSkillAssignment,
  } = deps;

  router.get("/companies/:companyId/adapters/:type/models", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const type = req.params.type as string;
    const provider =
      typeof req.query.provider === "string" ? req.query.provider.trim() : undefined;
    const models = await listAdapterModels(type, provider);
    res.json(models);
  });

  router.get("/companies/:companyId/adapters/:type/model-efforts", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const type = req.params.type as string;
    const model = typeof req.query.model === "string" ? req.query.model.trim() : "";
    if (!model) {
      res.status(400).json({ error: "Missing required query parameter: model" });
      return;
    }
    try {
      const efforts = await listAdapterModelEfforts(type, model);
      res.json(efforts);
    } catch (err) {
      // Discovery failure (missing cmd, auth error, format change) — surface as
      // 502 so the UI query enters an error state and preserves any existing
      // effort selection rather than treating it as "no efforts supported".
      const message = err instanceof Error ? err.message : "Model effort discovery failed.";
      logger.warn({ companyId, type, model, err: message }, "adapter model-efforts discovery failed");
      res.status(502).json({ error: message });
    }
  });

  router.get("/companies/:companyId/adapters/devin_local/health", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCanReadConfigurations(req, companyId);
    const command = typeof req.query.command === "string" ? req.query.command : undefined;
    res.json(await probeDevinCliHealth({ command }));
  });

  router.post(
    "/companies/:companyId/adapters/:type/test-environment",
    validate(testAdapterEnvironmentSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const type = req.params.type as string;
      await assertCanReadConfigurations(req, companyId);

      const adapter = findServerAdapter(type);
      if (!adapter) {
        res.status(404).json({ error: `Unknown adapter type: ${type}` });
        return;
      }

      const inputAdapterConfig =
        (req.body?.adapterConfig ?? {}) as Record<string, unknown>;
      const normalizedAdapterConfig = await secretsSvc.normalizeAdapterConfigForPersistence(
        companyId,
        inputAdapterConfig,
        { strictMode: strictSecretsMode },
      );
      const { config: runtimeAdapterConfig } = await secretsSvc.resolveAdapterConfigForRuntime(
        companyId,
        normalizedAdapterConfig,
      );

      const result = await adapter.testEnvironment({
        companyId,
        adapterType: type,
        config: runtimeAdapterConfig,
      });

      res.json(result);
    },
  );

  router.get("/agents/:id/skills", async (req, res) => {
    const id = req.params.id as string;
    const agent = await svc.getById(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    await assertCanReadConfigurations(req, agent.companyId);

    const adapter = findServerAdapter(agent.adapterType);
    if (!adapter?.listSkills) {
      const preference = readPaperclipSkillSyncPreference(mergeAgentConfig(agent));
      const runtimeSkillEntries = await companySkills.listRuntimeSkillEntries(agent.companyId, {
        materializeMissing: false,
      });
      const requiredSkills = runtimeSkillEntries.filter((entry) => entry.required).map((entry) => entry.key);
      res.json(buildUnsupportedSkillSnapshot(agent.adapterType, Array.from(new Set([...requiredSkills, ...preference.desiredSkills]))));
      return;
    }

    const { config: runtimeConfig } = await secretsSvc.resolveAdapterConfigForRuntime(
      agent.companyId,
      mergeAgentConfig(agent),
    );
    const runtimeSkillConfig = await buildRuntimeSkillConfig(
      agent.companyId,
      agent.adapterType,
      runtimeConfig,
    );
    const snapshot = await adapter.listSkills({
      agentId: agent.id,
      companyId: agent.companyId,
      adapterType: agent.adapterType,
      config: runtimeSkillConfig,
    });
    res.json(snapshot);
  });

  router.post(
    "/agents/:id/skills/sync",
    validate(agentSkillSyncSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const agent = await svc.getById(id);
      if (!agent) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      await assertCanUpdateAgent(req, agent);

      const requestedSkills = Array.from(
        new Set(
          (req.body.desiredSkills as string[])
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      );
      const {
        adapterConfig: nextAdapterConfig,
        desiredSkills,
        runtimeSkillEntries,
      } = await resolveDesiredSkillAssignment(
        agent.companyId,
        agent.adapterType,
        mergeAgentConfig(agent),
        requestedSkills,
      );
      if (!desiredSkills || !runtimeSkillEntries) {
        throw unprocessable("Skill sync requires desiredSkills.");
      }
      const actor = getActorInfo(req);
      const updated = await svc.update(agent.id, {
        adapterConfig: nextAdapterConfig,
      }, {
        recordRevision: {
          createdByAgentId: actor.agentId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
          source: "skill-sync",
        },
      });
      if (!updated) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }

      const adapter = findServerAdapter(updated.adapterType);
      const { config: runtimeConfig } = await secretsSvc.resolveAdapterConfigForRuntime(
        updated.companyId,
        mergeAgentConfig(updated),
      );
      const runtimeSkillConfig = {
        ...runtimeConfig,
        paperclipRuntimeSkills: runtimeSkillEntries,
      };
      const snapshot = adapter?.syncSkills
        ? await adapter.syncSkills({
            agentId: updated.id,
            companyId: updated.companyId,
            adapterType: updated.adapterType,
            config: runtimeSkillConfig,
          }, desiredSkills)
        : adapter?.listSkills
          ? await adapter.listSkills({
              agentId: updated.id,
              companyId: updated.companyId,
              adapterType: updated.adapterType,
              config: runtimeSkillConfig,
            })
          : buildUnsupportedSkillSnapshot(updated.adapterType, desiredSkills);

      await logActivity(db, {
        companyId: updated.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "agent.skills_synced",
        entityType: "agent",
        entityId: updated.id,
        agentId: actor.agentId,
        runId: actor.runId,
        details: {
          adapterType: updated.adapterType,
          desiredSkills,
          mode: snapshot.mode,
          supported: snapshot.supported,
          entryCount: snapshot.entries.length,
          warningCount: snapshot.warnings.length,
        },
      });

      res.json(snapshot);
    },
  );

}
