import { describe, expect, it } from "vitest";
import {
  HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE,
  HEARTBEAT_DEVIN_LOCAL_DEFAULT_MODEL,
  applyHeartbeatAdapterRoutingToConfig,
  probeDevinLocalBinaryAvailability,
  resetDevinLocalAvailabilityCacheForTests,
  resolveDevinLocalRoutingRecovery,
  resolveHeartbeatAdapterRouting,
  shouldBlockDevinLocalFallbackCandidate,
  shouldProbeDevinLocalAvailability,
  type HeartbeatAdapterRoutingInput,
} from "../services/heartbeat-adapter-routing.js";

function input(overrides: Partial<HeartbeatAdapterRoutingInput> = {}): HeartbeatAdapterRoutingInput {
  return {
    configuredAdapterType: "pi_local",
    adapterConfig: { command: "pi", model: "xai/grok-4" },
    context: { wakeReason: "mission_owner_periodic_review" },
    env: {},
    devinLocalRegistered: true,
    devinLocalAvailable: true,
    ...overrides,
  };
}

describe("heartbeat devin_local adapter routing", () => {
  it("routes eligible oversight wake reasons to devin_local with routing metadata", () => {
    const decision = resolveHeartbeatAdapterRouting(input());

    expect(decision.routed).toBe(true);
    expect(decision.adapterType).toBe(HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE);
    expect(decision.targetModel).toBe(HEARTBEAT_DEVIN_LOCAL_DEFAULT_MODEL);
    expect(decision.routingReason).toBe("wake_reason:mission_owner_periodic_review");
    expect(decision.contextMetadata).toEqual({
      paperclipAdapterRouting: {
        targetAdapterType: "devin_local",
        routedFromAdapterType: "pi_local",
        routingReason: "wake_reason:mission_owner_periodic_review",
        fallbackAdapterType: "pi_local",
        model: "swe-2-flash-medium",
      },
    });
  });

  it.each([
    "mission_oversight_failure",
    "mission_oversight_liveness_ghost",
    "mission_unblock_action_created",
    "mission_unblock_action_stalled",
    "mission_terminal_run_closeout",
  ])("routes structured eligible wake reason %s", (wakeReason) => {
    expect(resolveHeartbeatAdapterRouting(input({ context: { wakeReason } })).routed).toBe(true);
  });

  it("keeps heavy production issue_assigned work on the primary adapter", () => {
    const decision = resolveHeartbeatAdapterRouting(input({ context: { wakeReason: "issue_assigned" } }));

    expect(decision.routed).toBe(false);
    expect(decision.adapterType).toBe("pi_local");
    expect(decision.notRoutedReason).toBe("not_eligible");
    expect(decision.contextMetadata).toEqual({});
  });

  it.each([
    [{ tier: "lightweight" }, "lightweight_tier:lightweight"],
    [{ stepType: "verify" }, "lightweight_tag:verify"],
    [{ tags: ["review"] }, "lightweight_tag:review"],
    [{ workflowStep: { stepKind: "oversight" } }, "lightweight_tag:oversight"],
  ])("routes explicit structured lightweight tags %#", (contextFields, routingReason) => {
    const decision = resolveHeartbeatAdapterRouting(input({
      context: { wakeReason: "timer", ...contextFields },
    }));

    expect(decision.routed).toBe(true);
    expect(decision.routingReason).toBe(routingReason);
  });

  it.each(["0", "false"])("honors PAPERWORK_DEVIN_LOCAL_ROUTING=%s opt-out", (value) => {
    const decision = resolveHeartbeatAdapterRouting(input({
      env: { PAPERWORK_DEVIN_LOCAL_ROUTING: value },
    }));

    expect(decision.routed).toBe(false);
    expect(decision.adapterType).toBe("pi_local");
    expect(decision.notRoutedReason).toBe("env_disabled");
  });

  it.each([
    [{ adapterOverride: "pi_local" }, {}, "explicit_pinning:config.adapterOverride"],
    [{}, { forceAdapterType: "pi_local" }, "explicit_pinning:context.forceAdapterType"],
    [{ disableAutoRouting: true }, {}, "explicit_pinning:config.disableAutoRouting"],
  ])("never overrides explicit adapter pinning %#", (configFields, contextFields, reason) => {
    const decision = resolveHeartbeatAdapterRouting(input({
      adapterConfig: { command: "pi", ...configFields },
      context: { wakeReason: "mission_owner_periodic_review", ...contextFields },
    }));

    expect(decision.routed).toBe(false);
    expect(decision.adapterType).toBe("pi_local");
    expect(decision.notRoutedReason).toBe(reason);
  });

  it("never routes adapter_fallback wake runs back into devin_local", () => {
    const decision = resolveHeartbeatAdapterRouting(input({
      context: {
        wakeReason: "adapter_fallback",
        tier: "lightweight",
        paperclipAdapterRouting: {
          targetAdapterType: "devin_local",
          routedFromAdapterType: "pi_local",
          routingReason: "wake_reason:mission_owner_periodic_review",
          fallbackAdapterType: "pi_local",
          model: "swe-2-flash-medium",
        },
      },
    }));

    expect(decision.routed).toBe(false);
    expect(decision.adapterType).toBe("pi_local");
    expect(decision.notRoutedReason).toBe("adapter_fallback_loop_prevention");
  });

  it("fails closed to the primary adapter when devin_local is unavailable or unregistered", () => {
    expect(resolveHeartbeatAdapterRouting(input({ devinLocalAvailable: false }))).toMatchObject({
      routed: false,
      adapterType: "pi_local",
      notRoutedReason: "devin_local_unavailable",
    });
    expect(resolveHeartbeatAdapterRouting(input({ devinLocalRegistered: false }))).toMatchObject({
      routed: false,
      adapterType: "pi_local",
      notRoutedReason: "devin_local_not_registered",
    });
  });

  it("uses adapterConfig devinLocalModel before env and otherwise the free-tier default", () => {
    expect(resolveHeartbeatAdapterRouting(input({
      adapterConfig: { devinLocalModel: "swe-2-flash-high" },
      env: { PAPERWORK_DEVIN_LOCAL_ROUTING_MODEL: "swe-2-1-low" },
    })).targetModel).toBe("swe-2-flash-high");
    expect(resolveHeartbeatAdapterRouting(input({
      env: { PAPERWORK_DEVIN_LOCAL_ROUTING_MODEL: "swe-2-1-low" },
    })).targetModel).toBe("swe-2-1-low");
    expect(resolveHeartbeatAdapterRouting(input()).targetModel).toBe("swe-2-flash-medium");
  });

  it("builds a devin-compatible config without inheriting pi command or args", () => {
    const decision = resolveHeartbeatAdapterRouting(input({
      adapterConfig: {
        command: "pi",
        model: "xai/grok-4",
        args: ["--pi-only"],
        extraArgs: ["--pi-extra"],
        env: { KEEP_ME: "1" },
        timeoutSec: 30,
        permissionMode: "acceptEdits",
        devinLocal: { extraArgs: ["--devin-extra"] },
      },
    }));
    const routed = applyHeartbeatAdapterRoutingToConfig({
      config: {
        command: "pi",
        model: "xai/grok-4",
        args: ["--pi-only"],
        extraArgs: ["--pi-extra"],
        env: { KEEP_ME: "1" },
        timeoutSec: 30,
        permissionMode: "acceptEdits",
        devinLocal: { extraArgs: ["--devin-extra"] },
      },
      decision,
    });

    expect(routed).toMatchObject({
      command: "devin",
      model: "swe-2-flash-medium",
      env: { KEEP_ME: "1" },
      timeoutSec: 30,
      extraArgs: ["--devin-extra"],
    });
    expect(routed.args).toBeUndefined();
    expect(routed.permissionMode).toBeUndefined();
    expect(routed.devinLocal).toBeUndefined();
  });

  it("returns clean recovery metadata once and suppresses retry/fallback loops", () => {
    const decision = resolveHeartbeatAdapterRouting(input());
    const context = {
      wakeReason: "mission_owner_periodic_review",
      ...decision.contextMetadata,
    };

    expect(resolveDevinLocalRoutingRecovery({ context, retryOfRunId: null })).toEqual({
      routedFromAdapterType: "pi_local",
      fallbackAdapterType: "pi_local",
      routingReason: "wake_reason:mission_owner_periodic_review",
    });
    expect(resolveDevinLocalRoutingRecovery({ context, retryOfRunId: "run-parent" })).toBeNull();
    expect(resolveDevinLocalRoutingRecovery({
      context: { ...context, wakeReason: "adapter_fallback" },
      retryOfRunId: null,
    })).toBeNull();

    const metadata = decision.contextMetadata.paperclipAdapterRouting as Record<string, unknown>;
    const tamperedFallbackContext = {
      ...context,
      paperclipAdapterRouting: { ...metadata, fallbackAdapterType: "devin_local" },
    };
    const mismatchedFallbackContext = {
      ...context,
      paperclipAdapterRouting: { ...metadata, fallbackAdapterType: "codex_local" },
    };
    expect(resolveDevinLocalRoutingRecovery({ context: tamperedFallbackContext, retryOfRunId: null })).toBeNull();
    expect(resolveDevinLocalRoutingRecovery({ context: mismatchedFallbackContext, retryOfRunId: null })).toBeNull();
    expect(shouldBlockDevinLocalFallbackCandidate(tamperedFallbackContext)).toBe(true);
    expect(shouldBlockDevinLocalFallbackCandidate(context)).toBe(true);
    expect(shouldBlockDevinLocalFallbackCandidate({ wakeReason: "issue_assigned" })).toBe(false);
  });

  it("probes availability only after all deterministic gates pass", () => {
    expect(shouldProbeDevinLocalAvailability(input())).toBe(true);
    expect(shouldProbeDevinLocalAvailability(input({ context: { wakeReason: "issue_assigned" } }))).toBe(false);
    expect(shouldProbeDevinLocalAvailability(input({ devinLocalRegistered: false }))).toBe(false);
    expect(shouldProbeDevinLocalAvailability(input({
      env: { PAPERWORK_DEVIN_LOCAL_ROUTING: "false" },
    }))).toBe(false);
  });

  it("treats a missing devin binary as unavailable without throwing", async () => {
    resetDevinLocalAvailabilityCacheForTests();
    await expect(probeDevinLocalBinaryAvailability({
      adapterConfig: { devinLocalCommand: "paperclip-definitely-missing-devin-binary-for-routing-test" },
      env: { PATH: "/usr/bin:/bin" },
    })).resolves.toBe(false);
  });
});
