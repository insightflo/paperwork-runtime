import { describe, expect, it } from "vitest";
import type { heartbeatRuns } from "@paperwork/db";
import {
  applyAdapterFallbackRuntimeConfig,
  resolveAdapterFallbackConfig,
  selectNextAdapterFallbackEntry,
} from "../services/heartbeat-adapter-fallback.js";

const DEVIN_COMMAND = "/home/opc/.local/bin/devin";
const runRow = (retryOfRunId: string | null) => ({ retryOfRunId }) as unknown as typeof heartbeatRuns.$inferSelect;
const fallbackContext = (overrides: Record<string, unknown>) => ({ wakeReason: "adapter_fallback", fallbackOfRunId: "run-1", ...overrides });
const crossChain = resolveAdapterFallbackConfig({ fallback: { order: [{ adapterType: "pi_local" }] } })!;

describe("cross-adapter fallback command inheritance", () => {
  it("(a) cross-adapter (devin_local -> pi_local) without entry command drops defaultCommand", () => {
    const selected = selectNextAdapterFallbackEntry({
      fallback: crossChain, currentAttempt: 0, defaultAdapterType: "devin_local", defaultCommand: DEVIN_COMMAND,
    });
    expect(selected).toMatchObject({ candidateIndex: 0, resolvedAdapterType: "pi_local" });
    expect(selected!.entry).toEqual({ adapterType: "pi_local" });
    expect(selected!.resolvedCommand).toBeUndefined();
  });

  it("(b) same-adapter (pi_local -> pi_local) without entry command keeps defaultCommand", () => {
    const sameChain = resolveAdapterFallbackConfig({ fallback: { order: [{ adapterType: "pi_local", model: "glm-5.3" }] } })!;
    const selected = selectNextAdapterFallbackEntry({
      fallback: sameChain, currentAttempt: 0, defaultAdapterType: "pi_local", defaultCommand: "pi",
    });
    expect(selected).toMatchObject({ candidateIndex: 0, resolvedCommand: "pi", resolvedAdapterType: "pi_local" });
  });

  it("(c) cross-adapter with explicit entry.command preserves it", () => {
    const explicitChain = resolveAdapterFallbackConfig({ fallback: { order: [{ adapterType: "pi_local", command: "/usr/local/bin/pi" }] } })!;
    const selected = selectNextAdapterFallbackEntry({
      fallback: explicitChain, currentAttempt: 0, defaultAdapterType: "devin_local", defaultCommand: DEVIN_COMMAND,
    });
    expect(selected).toMatchObject({ candidateIndex: 0, resolvedCommand: "/usr/local/bin/pi", resolvedAdapterType: "pi_local" });
  });
});

describe("cross-adapter fallback runtime application", () => {
  it("(d) cross-adapter without fallbackCommand strips inherited config.command while applying overrides", () => {
    const config = applyAdapterFallbackRuntimeConfig({
      run: runRow("run-1"),
      context: fallbackContext({ fallbackAdapterType: "pi_local", fallbackProvider: "zhipu", fallbackModel: "glm-5.3", fallbackThinking: "high" }),
      config: { command: DEVIN_COMMAND, provider: "openai", model: "devin-model" },
      defaultAdapterType: "devin_local",
    });
    expect(config).toEqual({ provider: "zhipu", model: "glm-5.3", thinking: "high", adapterType: "pi_local" });
    expect("command" in config).toBe(false);
  });

  it("(e) same-adapter (and omitted defaultAdapterType) without fallbackCommand preserves config.command", () => {
    const config = applyAdapterFallbackRuntimeConfig({
      run: runRow("run-1"),
      context: fallbackContext({ fallbackAdapterType: "pi_local", fallbackModel: "glm-5.3" }),
      config: { command: "pi", provider: "zhipu", model: "glm-5.2" },
      defaultAdapterType: "pi_local",
    });
    expect(config).toEqual({ command: "pi", provider: "zhipu", model: "glm-5.3", adapterType: "pi_local" });
    const legacy = applyAdapterFallbackRuntimeConfig({
      run: runRow("run-1"),
      context: fallbackContext({ fallbackAdapterType: "pi_local", fallbackModel: "glm-5.3" }),
      config: { command: DEVIN_COMMAND },
    });
    expect(legacy).toEqual({ command: DEVIN_COMMAND, model: "glm-5.3", adapterType: "pi_local" });
  });

  it("(f) cross-adapter with explicit fallbackCommand overrides config.command", () => {
    const config = applyAdapterFallbackRuntimeConfig({
      run: runRow("run-1"),
      context: fallbackContext({ fallbackAdapterType: "pi_local", fallbackCommand: "/usr/local/bin/pi" }),
      config: { command: DEVIN_COMMAND },
      defaultAdapterType: "devin_local",
    });
    expect(config).toEqual({ command: "/usr/local/bin/pi", adapterType: "pi_local" });
  });
});
