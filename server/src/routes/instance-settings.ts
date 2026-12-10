import { Router, type Request, type Response } from "express";
import type { Db } from "@paperwork/db";
import { patchInstanceExperimentalSettingsSchema, patchInstanceGeneralSettingsSchema } from "@paperwork/shared";
import { llmStructuredTestConnectionSchema } from "@paperwork/shared/validators/instance";
import { badRequest, forbidden } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { validate } from "../middleware/validate.js";
import { instanceSettingsService, logActivity } from "../services/index.js";
import { redactSocialAuthPatchForAudit } from "../services/instance-social-auth.js";
import { redactGeneralForCrossTenantActivityLog } from "../services/instance-email-auth.js";
import { getPiCliStatus, isValidCliRuntimeId, logoutPiCliProvider, runCliRuntimeUpdate, syncInstanceProvidersWithPiCli } from "../services/pi-cli-manager.js";
import { isValidProviderAuthId, planProviderLogin, probeAllProviders, ProviderAuthClientError } from "../services/provider-auth-core-client.js";
import { checkProviderRuntimeBlocklist, ProviderRuntimeEngineError } from "../services/provider-runtime-engine-client.js";
import { routeQuotaWithEngine } from "../services/quota-router-engine-client.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { getActorInfo } from "./authz.js";
import { instanceSettingsRetentionRoutes } from "./instance-settings-retention.js";
import { instanceSettingsEmailRoutes } from "./instance-settings-email.js";

function assertCanManageInstanceSettings(req: Request) {
  if (req.actor.type !== "board") {
    throw forbidden("Board access required");
  }
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
    return;
  }
  throw forbidden("Instance admin access required");
}

function sendProviderAuthError(res: Response, err: unknown) {
  if (err instanceof ProviderAuthClientError) {
    res.status(503).json({ error: "provider_auth_probe_unavailable", reason: err.reason });
    return;
  }
  throw err;
}

async function logInstanceCliActivity(
  db: Db,
  svc: ReturnType<typeof instanceSettingsService>,
  req: Request,
  action: string,
  details: Record<string, unknown>,
) {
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
        action,
        entityType: "instance_settings",
        entityId: "default",
        details,
      }),
    ),
  );
}

export function instanceSettingsRoutes(
  db: Db,
  opts?: { onSocialAuthChanged?: () => Promise<void> | void },
) {
  const router = Router();
  const svc = instanceSettingsService(db);

  router.get("/instance/settings/general", async (req, res) => {
    assertCanManageInstanceSettings(req);
    res.json(await svc.getGeneral());
  });

  router.patch(
    "/instance/settings/general",
    validate(patchInstanceGeneralSettingsSchema),
    async (req, res) => {
      assertCanManageInstanceSettings(req);
      const parsed = req.body;
      const updated = await svc.updateGeneral(parsed);
      if (
        parsed.llmStructuredProviders !== undefined ||
        parsed.llmStructuredBaseUrl !== undefined ||
        parsed.llmStructuredApiKey !== undefined
      ) {
        await syncInstanceProvidersWithPiCli(db, { direction: "to_pi" }).catch((err: unknown) => {
          // [s25-error-obs] 설정 저장·활동 로그(성공 판정)와 부수 동기화 실패를 분리해 관측한다.
          //   응답 흐름은 기존과 동일하게 계속 진행한다. provider 값(시크릿 포함)은 로그에 남기지 않는다.
          logger.warn({ err, direction: "to_pi" },
            "Instance provider sync with pi CLI failed after settings update; DB settings remain saved");
          return undefined;
        });
      }
      const auditPatch = redactSocialAuthPatchForAudit(parsed);
      const actor = getActorInfo(req);
      const companyIds = await svc.listCompanyIds();
      await Promise.all(companyIds.map((companyId) => logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "instance.settings.general_updated",
        entityType: "instance_settings",
        entityId: updated.id,
        details: {
          general: redactGeneralForCrossTenantActivityLog(updated.general),
          changedKeys: Object.keys(auditPatch).sort(),
          ...(auditPatch.socialAuth !== undefined ? { socialAuthPatch: auditPatch.socialAuth } : {}),
        },
      })));
      let reloadWarning: string | undefined;
      if (parsed.socialAuth !== undefined || parsed.emailDelivery !== undefined || parsed.authMethods !== undefined) {
        try {
          await opts?.onSocialAuthChanged?.();
        } catch (err) {
          reloadWarning = "Authentication settings were saved, but the authentication runtime could not be reloaded";
          logger.error({ err }, "Better Auth runtime reload failed after instance settings update");
        }
      }
      res.json(reloadWarning ? { ...updated.general, reloadWarning } : updated.general);
    },
  );

  router.post(
    "/instance/settings/general/llm-structured/test",
    validate(llmStructuredTestConnectionSchema),
    async (req, res) => {
      assertCanManageInstanceSettings(req);
      res.json(await svc.testLlmStructuredConnection(req.body));
    },
  );

  router.get("/instance/settings/general/pi-cli/status", async (req, res) => {
    assertCanManageInstanceSettings(req);
    res.json(await getPiCliStatus());
  });

  router.post("/instance/settings/general/pi-cli/sync", async (req, res) => {
    assertCanManageInstanceSettings(req);
    const direction: unknown = req.body?.direction;
    if (direction !== undefined && direction !== "both" && direction !== "to_pi" && direction !== "from_pi") {
      throw badRequest("direction must be one of: both, to_pi, from_pi");
    }
    const result = await syncInstanceProvidersWithPiCli(db, { direction });
    await logInstanceCliActivity(db, svc, req, "instance.settings.cli_synced", {
      direction: direction ?? "both",
      ok: result.ok,
      message: result.message,
    });
    res.json(result);
  });

  router.post("/instance/settings/general/pi-cli/update", async (req, res) => {
    assertCanManageInstanceSettings(req);
    const target: unknown = req.body?.target;
    if (target !== "self" && target !== "models") {
      throw badRequest("target must be one of: self, models");
    }
    const runtimeId: unknown = req.body?.runtimeId;
    if (runtimeId !== undefined && !isValidCliRuntimeId(runtimeId)) {
      throw badRequest("invalid runtimeId");
    }
    const result = await runCliRuntimeUpdate(runtimeId ?? "pi", target);
    await logInstanceCliActivity(db, svc, req, "instance.settings.cli_updated", {
      runtimeId: runtimeId ?? "pi",
      target,
      ok: result.ok,
      message: result.message,
    });
    res.json(result);
  });

  router.post("/instance/settings/general/pi-cli/logout", async (req, res) => {
    assertCanManageInstanceSettings(req);
    const providerId: unknown = req.body?.providerId;
    if (typeof providerId !== "string" || providerId.length === 0) {
      throw badRequest("providerId is required");
    }
    const runtimeId: unknown = req.body?.runtimeId;
    if (runtimeId !== undefined && !isValidCliRuntimeId(runtimeId)) {
      throw badRequest("invalid runtimeId");
    }
    const result = await logoutPiCliProvider(providerId, { runtimeId: runtimeId ?? "pi" });
    await logInstanceCliActivity(db, svc, req, "instance.settings.cli_logout", {
      runtimeId: runtimeId ?? "pi",
      providerId,
      ok: result.ok,
    });
    res.json(result);
  });

  router.get("/instance/settings/general/provider-auth", async (req, res) => {
    assertCanManageInstanceSettings(req);
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json({ providers: await probeAllProviders() });
    } catch (err) {
      sendProviderAuthError(res, err);
    }
  });

  router.get("/instance/settings/general/provider-auth/:provider/login-plan", async (req, res) => {
    assertCanManageInstanceSettings(req);
    res.setHeader("Cache-Control", "no-store");
    const provider: unknown = req.params.provider;
    if (!isValidProviderAuthId(provider)) {
      throw badRequest("provider must be one of: claude, codex, pi, commandcode, devin");
    }
    try {
      res.json({ plan: await planProviderLogin(provider) });
    } catch (err) {
      sendProviderAuthError(res, err);
    }
  });

  router.post("/instance/settings/provider-runtimes/check-blocklist", async (req, res) => {
    assertCanManageInstanceSettings(req);
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await checkProviderRuntimeBlocklist(req.body);
      res.json({
        advisory: true,
        blocked: result.blocked,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      });
    } catch (err) {
      if (err instanceof ProviderRuntimeEngineError && err.reason === "invalid_input") {
        res.status(400).json({ error: "Invalid provider runtime blocklist request" });
        return;
      }
      res.status(503).json({ error: "Provider runtime blocklist check unavailable" });
    }
  });

  router.post("/instance/settings/quota-router/route", async (req, res) => {
    assertCanManageInstanceSettings(req);
    res.setHeader("Cache-Control", "no-store");
    const outcome = await routeQuotaWithEngine(req.body);
    if (outcome.ok) {
      res.json({ advisory: true, ...outcome.result });
      return;
    }
    if (outcome.kind === "invalid_input") {
      res.status(400).json({ error: "Invalid quota route request" });
      return;
    }
    res.status(503).json({ error: "Quota router unavailable" });
  });

  // [s27-w2] 어댑터/프로바이더/모델 단위 사용량 제한·실패 홀드의 현재 스냅샷(읽기 전용).
  router.get("/instance/settings/usage-limit-gate", async (req, res) => {
    assertCanManageInstanceSettings(req);
    res.setHeader("Cache-Control", "no-store");
    res.json(globalUsageLimitGate.getSnapshot());
  });

  router.get("/instance/settings/experimental", async (req, res) => {
    assertCanManageInstanceSettings(req);
    res.json(await svc.getExperimental());
  });

  router.patch(
    "/instance/settings/experimental",
    validate(patchInstanceExperimentalSettingsSchema),
    async (req, res) => {
      assertCanManageInstanceSettings(req);
      const updated = await svc.updateExperimental(req.body);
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
            action: "instance.settings.experimental_updated",
            entityType: "instance_settings",
            entityId: updated.id,
            details: {
              experimental: updated.experimental,
              changedKeys: Object.keys(req.body).sort(),
            },
          }),
        ),
      );
      res.json(updated.experimental);
    },
  );

  router.use(instanceSettingsEmailRoutes(db));
  router.use(instanceSettingsRetentionRoutes(db));
  return router;
}
