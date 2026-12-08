import { randomUUID } from "node:crypto";
import { agents, companies, createDb, heartbeatRuns, instanceSettings, issues, missions, workflowDefinitions, workflowRuns, workflowStepRuns, type Db } from "@paperwork/db";
import { instanceGeneralSettingsSchema, patchInstanceGeneralSettingsSchema } from "@paperwork/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { instanceSettingsService } from "../services/instance-settings.js";
import { runRecoveryAnalysis } from "../services/recovery/recovery-analyst-run.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: Db;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("recovery-analyst-model-override-", { freshMigrations: true });
  db = createDb(tempDb.connectionString);
}, 180_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await tempDb?.cleanup();
}, 30_000);

beforeEach(async () => {
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "a1".repeat(32));
  await db.delete(instanceSettings);
});
afterEach(() => vi.unstubAllEnvs());

const legacy = { baseUrl: "https://legacy.example.test/v1", model: "legacy/model", apiKey: "legacy-test-secret" };
const defaultProvider = { id: "default", name: "Default", baseUrl: "https://default.example.test/v1", model: "vendor/default" };
const analystProvider = { id: "analyst", name: "Analyst", baseUrl: "https://analyst.example.test/v1", model: "vendor/analyst" };

async function seedFailure() {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 7).toUpperCase();
  const [company] = await db.insert(companies).values({ name: `Recovery ${suffix}`, issuePrefix: `R${suffix}` }).returning();
  const [agent] = await db.insert(agents).values({ companyId: company.id, name: "owner", status: "idle" }).returning();
  const [mission] = await db.insert(missions).values({ companyId: company.id, ownerAgentId: agent.id, title: "Publish mission", status: "active" }).returning();
  const [workflow] = await db.insert(workflowDefinitions).values({ companyId: company.id, missionId: mission.id, name: "wf", stepsJson: [{ id: "publish", type: "tool" }] }).returning();
  const [run] = await db.insert(workflowRuns).values({ workflowId: workflow.id, companyId: company.id, missionId: mission.id, status: "failed", triggeredBy: "test" }).returning();
  const [issue] = await db.insert(issues).values({ companyId: company.id, missionId: mission.id, title: "Publish artifact", status: "blocked" }).returning();
  const [stepRun] = await db.insert(workflowStepRuns).values({ workflowRunId: run.id, stepId: "publish", issueId: issue.id, status: "failed", lastDispatchErrorSummary: "cms ingest failed" }).returning();
  await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id, workflowStepRunId: stepRun.id, invocationSource: "assignment", status: "failed", errorCode: "cms-ingest-400", error: "cms ingest failed" });
  return { companyId: company.id, missionId: mission.id, workflowRunId: run.id, stepRunId: stepRun.id };
}

describe("recovery analyst runtime configuration", () => {
  it("is byte-identical to the structured fallback when no override is set", async () => {
    const svc = instanceSettingsService(db);
    await svc.updateGeneral({ llmStructuredBaseUrl: legacy.baseUrl, llmStructuredModel: legacy.model, llmStructuredApiKey: legacy.apiKey });
    expect(await svc.getRecoveryAnalystRuntimeConfig()).toEqual(await svc.getLlmStructuredRuntimeConfig());
    expect(await svc.getRecoveryTurnModelOverride()).toEqual({});
  });

  it("selects the named analyst provider without exposing plaintext or encrypted keys in getGeneral", async () => {
    const svc = instanceSettingsService(db);
    const apiKey = "analyst-provider-test-secret";
    await svc.updateGeneral({
      llmStructuredProviders: [defaultProvider, { ...analystProvider, apiKey }],
      llmStructuredDefaultProviderId: defaultProvider.id,
      recoveryAnalystProviderId: analystProvider.id,
    });
    expect(await svc.getRecoveryAnalystRuntimeConfig()).toEqual({ baseUrl: analystProvider.baseUrl, model: analystProvider.model, apiKey });
    const general = await svc.getGeneral();
    expect(general.recoveryAnalystProviderId).toBe(analystProvider.id);
    expect(general.llmStructuredProviders?.find(({ id }) => id === analystProvider.id)).toMatchObject({ apiKeyConfigured: true });
    const serialized = JSON.stringify(general);
    expect(serialized).not.toContain(apiKey);
    expect(serialized).not.toContain("apiKeyEncrypted");
  });

  it("overrides only the model while preserving legacy or provider baseUrl and apiKey", async () => {
    const svc = instanceSettingsService(db);
    await svc.updateGeneral({
      llmStructuredBaseUrl: legacy.baseUrl,
      llmStructuredModel: legacy.model,
      llmStructuredApiKey: legacy.apiKey,
      recoveryAnalystModel: "vendor/reasoning-large",
    });
    expect(await svc.getRecoveryAnalystRuntimeConfig()).toEqual({ ...legacy, model: "vendor/reasoning-large" });

    const providerKey = "provider-model-only-secret";
    await svc.updateGeneral({
      llmStructuredProviders: [{ ...analystProvider, apiKey: providerKey }],
      recoveryAnalystProviderId: analystProvider.id,
    });
    expect(await svc.getRecoveryAnalystRuntimeConfig()).toEqual({
      baseUrl: analystProvider.baseUrl,
      model: "vendor/reasoning-large",
      apiKey: providerKey,
    });
  });

  it("falls back to the default structured provider when the named analyst provider is unknown or deleted", async () => {
    const svc = instanceSettingsService(db);
    await svc.updateGeneral({
      llmStructuredBaseUrl: legacy.baseUrl,
      llmStructuredModel: legacy.model,
      llmStructuredApiKey: legacy.apiKey,
      recoveryAnalystProviderId: "missing-provider",
    });
    expect(await svc.getRecoveryAnalystRuntimeConfig()).toEqual(await svc.getLlmStructuredRuntimeConfig());
    await svc.updateGeneral({ recoveryAnalystModel: "vendor/fallback-reasoner" });
    expect(await svc.getRecoveryAnalystRuntimeConfig()).toEqual({ ...legacy, model: "vendor/fallback-reasoner" });
  });

  it("round-trips recovery-turn overrides and clears nullable analyst and turn fields", async () => {
    const svc = instanceSettingsService(db);
    await svc.updateGeneral(patchInstanceGeneralSettingsSchema.parse({
      recoveryAnalystProviderId: " analyst ",
      recoveryAnalystModel: " vendor/reasoner ",
      recoveryTurnModel: " vendor/turn ",
      recoveryTurnProvider: " codex ",
      recoveryTurnThinking: " high ",
    }));
    expect(await svc.getRecoveryTurnModelOverride()).toEqual({ model: "vendor/turn", provider: "codex", thinking: "high" });
    expect(await svc.getGeneral()).toMatchObject({
      recoveryAnalystProviderId: "analyst",
      recoveryAnalystModel: "vendor/reasoner",
      recoveryTurnModel: "vendor/turn",
      recoveryTurnProvider: "codex",
      recoveryTurnThinking: "high",
    });
    await svc.updateGeneral(patchInstanceGeneralSettingsSchema.parse({
      recoveryAnalystProviderId: null,
      recoveryAnalystModel: null,
      recoveryTurnModel: null,
      recoveryTurnProvider: null,
      recoveryTurnThinking: null,
    }));
    const general = await svc.getGeneral();
    for (const key of ["recoveryAnalystProviderId", "recoveryAnalystModel", "recoveryTurnModel", "recoveryTurnProvider", "recoveryTurnThinking"]) {
      expect(general).not.toHaveProperty(key);
    }
    expect(await svc.getRecoveryTurnModelOverride()).toEqual({});
    expect(instanceGeneralSettingsSchema.safeParse(await svc.getGeneral()).success).toBe(true);
    expect(patchInstanceGeneralSettingsSchema.safeParse({ unknownRecoveryKey: "x" }).success).toBe(false);
  });
});

describe("recovery analyst end-to-end model selection", () => {
  it("sends the configured analyst model and falls back to the structured model after clearing", async () => {
    const svc = instanceSettingsService(db);
    await svc.updateGeneral({
      llmStructuredBaseUrl: legacy.baseUrl,
      llmStructuredModel: legacy.model,
      llmStructuredApiKey: legacy.apiKey,
      recoveryAnalystModel: "vendor/recovery-reasoner",
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      model: "upstream-response-model",
      usage: null,
      choices: [{ message: { content: JSON.stringify({ options: [] }) } }],
    }));
    const readRequest = (index: number) => {
      const call = fetchImpl.mock.calls[index];
      return { url: call?.[0], init: call?.[1], payload: JSON.parse(String(call?.[1]?.body)) as { model?: string } };
    };

    const first = await runRecoveryAnalysis(db, await seedFailure(), { shadow: true, fetchImpl });
    expect(first).toMatchObject({ status: "completed", deduplicated: false });
    const configured = readRequest(0);
    expect(configured.url).toBe(`${legacy.baseUrl}/chat/completions`);
    expect(configured.init?.headers).toMatchObject({ Authorization: `Bearer ${legacy.apiKey}` });
    expect(configured.payload.model).toBe("vendor/recovery-reasoner");

    await svc.updateGeneral({ recoveryAnalystModel: null });
    const second = await runRecoveryAnalysis(db, await seedFailure(), { shadow: true, fetchImpl });
    expect(second).toMatchObject({ status: "completed", deduplicated: false });
    expect(readRequest(1).payload.model).toBe(legacy.model);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
