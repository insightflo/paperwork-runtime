import { createDb, instanceSettings, type Db } from "@paperwork/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  applyRecoveryTurnModelOverride,
  isExplicitAdapterPinActive,
  isRecoveryTurnEligible,
  readAgentRecoveryOverride,
  resolveAdapterThinkingKey,
} from "../services/heartbeat-recovery-model-override.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const instanceOverride = { model: "vendor/instance-reasoner", provider: "instance-provider", thinking: "high" };

function baseRuntimeConfig(): Record<string, unknown> {
  return {
    command: "pi",
    provider: "xai",
    model: "xai/grok-4",
    thinking: "low",
    promptTemplate: "keep me",
  };
}

function input(
  overrides: Partial<Parameters<typeof applyRecoveryTurnModelOverride>[0]> = {},
): Parameters<typeof applyRecoveryTurnModelOverride>[0] {
  return {
    wakeReason: "mission_unblock_action_created",
    runtimeConfig: baseRuntimeConfig(),
    instanceOverride,
    ...overrides,
  };
}

describe("recovery turn eligibility and override parsing", () => {
  it.each(["issue_assigned", "timer", "manual"])("leaves ordinary wake reason %s untouched", (wakeReason) => {
    const runtimeConfig = { ...baseRuntimeConfig(), recoveryModel: "vendor/agent-reasoner" };
    const result = applyRecoveryTurnModelOverride(input({ wakeReason, runtimeConfig }));

    expect(isRecoveryTurnEligible({ wakeReason })).toBe(false);
    expect(result).toEqual({ config: runtimeConfig, applied: false, source: "none", appliedFields: [] });
    expect(result.config).toBe(runtimeConfig);
  });

  it("reads flat and nested agent overrides with flat winning field-by-field", () => {
    expect(readAgentRecoveryOverride({
      recoveryModel: " vendor/flat-model ",
      recoveryThinking: "   ",
      recoveryOverride: {
        model: "vendor/nested-model",
        provider: " nested-provider ",
        thinking: " nested-thinking ",
      },
    })).toEqual({
      model: "vendor/flat-model",
      provider: "nested-provider",
      thinking: "nested-thinking",
    });
  });
});

describe("applyRecoveryTurnModelOverride", () => {
  it.each([
    "mission_unblock_action_created",
    "mission_unblock_action_stalled",
    "mission_owner_periodic_review",
    "mission_oversight_failure",
    "mission_oversight_liveness_ghost",
    "mission_owner_decision_dispatch_stalled",
  ])("applies the instance override for eligible wake %s", (wakeReason) => {
    const runtimeConfig = baseRuntimeConfig();
    const result = applyRecoveryTurnModelOverride(input({ wakeReason, runtimeConfig }));

    expect(result).toMatchObject({ applied: true, source: "instance", appliedFields: ["model", "provider", "thinking"] });
    expect(result.config).toMatchObject(instanceOverride);
    expect(result.config).not.toBe(runtimeConfig);
    expect(runtimeConfig).toMatchObject({ model: "xai/grok-4", provider: "xai", thinking: "low" });
  });

  it.each(["mission_main_executor_unblock", "mission_main_executor_oversight"])(
    "applies the instance override for issue origin %s even with an ordinary wake reason",
    (issueOriginKind) => {
      const result = applyRecoveryTurnModelOverride(input({ wakeReason: "issue_assigned", issueOriginKind }));

      expect(isRecoveryTurnEligible({ wakeReason: "issue_assigned", issueOriginKind })).toBe(true);
      expect(result).toMatchObject({ applied: true, source: "instance" });
      expect(result.config).toMatchObject(instanceOverride);
    },
  );

  it("merges instance and per-agent overrides field-by-field with agent precedence", () => {
    const runtimeConfig = { ...baseRuntimeConfig(), recoveryModel: " vendor/agent-reasoner " };
    const result = applyRecoveryTurnModelOverride(input({ runtimeConfig }));

    expect(result).toMatchObject({ applied: true, source: "agent", appliedFields: ["model", "provider", "thinking"] });
    expect(result.config).toMatchObject({
      model: "vendor/agent-reasoner",
      provider: "instance-provider",
      thinking: "high",
    });
  });

  it("uses all flat per-agent override fields over instance values", () => {
    const runtimeConfig = {
      ...baseRuntimeConfig(),
      recoveryModel: "vendor/agent-model",
      recoveryProvider: "agent-provider",
      recoveryThinking: "max",
      recoveryOverride: { model: "vendor/nested-ignored", provider: "nested-ignored", thinking: "nested-ignored" },
    };
    const result = applyRecoveryTurnModelOverride(input({ runtimeConfig }));

    expect(result).toMatchObject({ applied: true, source: "agent" });
    expect(result.config).toMatchObject({ model: "vendor/agent-model", provider: "agent-provider", thinking: "max" });
  });

  it.each([
    [{ pinnedAdapter: true }, "pinned adapter"],
    [{ adapterRoutingApplied: true }, "devin_local routing"],
    [{ adapterFallbackApplied: true }, "adapter fallback"],
  ])("suppresses the override for %s", (flags) => {
    const runtimeConfig = { ...baseRuntimeConfig(), recoveryModel: "vendor/agent-reasoner" };
    const result = applyRecoveryTurnModelOverride(input({ runtimeConfig, ...flags }));

    expect(result).toEqual({ config: runtimeConfig, applied: false, source: "none", appliedFields: [] });
    expect(result.config).toBe(runtimeConfig);
  });

  it("returns the original config unchanged when neither agent nor instance override exists", () => {
    const runtimeConfig = { ...baseRuntimeConfig(), recoveryModel: "  ", recoveryOverride: { provider: "" } };
    const result = applyRecoveryTurnModelOverride(input({ runtimeConfig, instanceOverride: null }));

    expect(result).toEqual({ config: runtimeConfig, applied: false, source: "none", appliedFields: [] });
    expect(result.config).toBe(runtimeConfig);
  });
});

describe("adapter-specific recovery override application", () => {
  function thinkingOnlyResult(adapterType: string) {
    return applyRecoveryTurnModelOverride(input({
      runtimeConfig: { command: "pi", provider: "xai", model: "xai/grok-4" },
      instanceOverride: { thinking: "high" }, adapterType,
    }));
  }

  it("maps adapter types to their native reasoning keys", () => {
    expect([
      resolveAdapterThinkingKey("claude_local"), resolveAdapterThinkingKey("commandcode_local"),
      resolveAdapterThinkingKey("codex_local"), resolveAdapterThinkingKey("pi_local"), resolveAdapterThinkingKey(null),
    ]).toEqual(["effort", "effort", "modelReasoningEffort", "thinking", "thinking"]);
  });

  it.each(["claude_local", "commandcode_local"])("writes effort instead of thinking for %s", (adapterType) => {
    const result = thinkingOnlyResult(adapterType);
    expect(result.config.effort).toBe("high");
    expect(result.config).not.toHaveProperty("thinking");
    expect(result.appliedFields).toEqual(["effort"]);
  });

  it("writes modelReasoningEffort instead of thinking for codex_local", () => {
    const result = thinkingOnlyResult("codex_local");
    expect(result.config.modelReasoningEffort).toBe("high");
    expect(result.config).not.toHaveProperty("thinking");
    expect(result.appliedFields).toEqual(["modelReasoningEffort"]);
  });

  it("writes thinking and qualifies a bare pi_local override model", () => {
    const result = applyRecoveryTurnModelOverride(input({
      runtimeConfig: { command: "pi" }, adapterType: "pi_local",
      instanceOverride: { model: "grok-4", provider: "xai", thinking: "high" },
    }));
    expect(result.config).toMatchObject({ model: "xai/grok-4", provider: "xai", thinking: "high" });
    expect(result.appliedFields).toEqual(["model", "provider", "thinking"]);
  });

  it("does not double-prefix a pi_local model that already has a provider", () => {
    const result = applyRecoveryTurnModelOverride(input({
      runtimeConfig: { command: "pi" }, adapterType: "pi_local",
      instanceOverride: { model: "xai/grok-4", provider: "xai", thinking: "high" },
    }));
    expect(result.config.model).toBe("xai/grok-4");
  });

  it("qualifies the existing pi_local runtime model when only the provider changes", () => {
    const result = applyRecoveryTurnModelOverride(input({
      runtimeConfig: { command: "pi", model: "grok-4" }, adapterType: "pi_local",
      instanceOverride: { provider: "xai", thinking: "high" },
    }));
    expect(result.config).toMatchObject({ model: "xai/grok-4", provider: "xai" });
  });
});

describe("isExplicitAdapterPinActive", () => {
  it("treats whitespace and empty objects or arrays as unpinned", () => {
    const falseCases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ adapterOverride: "   " }, {}], [{ adapterOverride: {} }, {}], [{ adapterOverride: [] }, {}],
      [{}, { adapterOverride: "   " }], [{}, { forceAdapterType: "   " }],
    ];

    for (const [runtimeConfig, context] of falseCases) {
      expect(isExplicitAdapterPinActive(runtimeConfig, context)).toBe(false);
    }
  });

  it("detects non-empty strings, true, and non-empty plain objects in config or context", () => {
    const trueCases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ adapterOverride: "pi_local" }, {}], [{ adapterOverride: true }, {}],
      [{ adapterOverride: { adapterType: "pi_local" } }, {}], [{ forceAdapterType: "pi_local" }, {}],
      [{ forceAdapterType: true }, {}], [{}, { adapterOverride: { adapterType: "pi_local" } }],
    ];

    for (const [runtimeConfig, context] of trueCases) {
      expect(isExplicitAdapterPinActive(runtimeConfig, context)).toBe(true);
    }
  });
});

describe("live instance settings recovery-turn override", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("recovery-turn-model-override-", { freshMigrations: true });
    db = createDb(tempDb.connectionString);
  }, 180_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 30_000);

  beforeEach(async () => {
    await db.delete(instanceSettings);
  });

  it("round-trips updateGeneral into getRecoveryTurnModelOverride and applies it end-to-end", async () => {
    const svc = instanceSettingsService(db);
    await svc.updateGeneral({
      recoveryTurnModel: "vendor/live-reasoner",
      recoveryTurnProvider: "live-provider",
      recoveryTurnThinking: "max",
    });

    const stored = await svc.getRecoveryTurnModelOverride();
    expect(stored).toEqual({ model: "vendor/live-reasoner", provider: "live-provider", thinking: "max" });
    const runtimeConfig = baseRuntimeConfig();
    const result = applyRecoveryTurnModelOverride({
      wakeReason: "mission_owner_decision_dispatch_stalled",
      runtimeConfig,
      instanceOverride: stored,
    });

    expect(result).toMatchObject({ applied: true, source: "instance", appliedFields: ["model", "provider", "thinking"] });
    expect(result.config).toMatchObject({
      model: "vendor/live-reasoner",
      provider: "live-provider",
      thinking: "max",
      command: "pi",
    });
    expect(runtimeConfig.model).toBe("xai/grok-4");
  });
});
