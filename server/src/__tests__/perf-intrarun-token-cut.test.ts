import { describe, expect, it } from "vitest";
import { buildPiRuntimeResourceArgs } from "../../../packages/adapters/pi-local/src/server/execute.js";
import {
  budgetToolResultPayload,
  capUtf8Text,
  resolvePiToolOutputBudgets,
} from "../../../packages/adapters/pi-local/src/server/tool-output-budget-extension.js";
import {
  resolveSessionUsageDelta,
  usageAdapterReportsSessionCumulativeTotals,
} from "../services/heartbeat-usage-totals.js";

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

describe("pi runtime resource isolation", () => {
  it("disables host skill discovery while retaining the explicit Paperclip skill directory and loads the output-budget extension", () => {
    expect(buildPiRuntimeResourceArgs("/tmp/paperclip-output-budget.js")).toEqual([
      "--no-skills",
      "--extension",
      "/tmp/paperclip-output-budget.js",
    ]);
  });
});

describe("pi tool output budget extension", () => {
  const budgets = resolvePiToolOutputBudgets({});

  it("keeps utf8 text within the configured byte budget with a middle-omission marker", () => {
    const source = `${"head-".repeat(3_000)}${"middle-".repeat(3_000)}${"tail-".repeat(3_000)}`;
    const capped = capUtf8Text(source, 12_000);

    expect(capped.truncated).toBe(true);
    expect(byteLength(capped.text)).toBeLessThanOrEqual(12_000);
    expect(capped.text).toContain("[Paperclip output budget:");
    expect(capped.text).toContain("bytes from the middle");
    expect(capped.text.startsWith("head-head-")).toBe(true);
    expect(capped.text.endsWith("tail-tail-")).toBe(true);
  });

  it("caps both model-facing text and bash structured output before durable session persistence", () => {
    const result = {
      content: [{ type: "text", text: "x".repeat(20_000) }],
      structuredContent: {
        output: "y".repeat(30_000),
        truncated: false,
        exit_code: 0,
        wall_time_seconds: 1.2,
      },
    };

    const patch = budgetToolResultPayload(result, budgets);
    expect(patch).not.toBeNull();
    const content = patch?.content as Array<{ type: string; text: string }>;
    const structured = patch?.structuredContent as { output: string; exit_code: number; truncated: boolean };
    expect(byteLength(content[0].text)).toBeLessThanOrEqual(12_000);
    expect(byteLength(structured.output)).toBeLessThanOrEqual(12_000);
    expect(structured.exit_code).toBe(0);
    expect(structured.truncated).toBe(true);
  });

  it("replaces oversized inline image payloads with a bounded note in content and structured output", () => {
    const data = "a".repeat(20_000);
    const result = {
      content: [{ type: "image", data, mimeType: "image/png" }],
      structuredContent: { type: "image", data, mimeType: "image/png", note: "image" },
    };

    const patch = budgetToolResultPayload(result, budgets);
    expect(patch).not.toBeNull();
    const content = patch?.content as Array<{ type: string; text: string }>;
    expect(content[0].type).toBe("text");
    expect(content[0].text).toContain("omitted 20000 bytes of inline image data");
    expect(typeof patch?.structuredContent).toBe("string");
    expect(String(patch?.structuredContent)).toContain("omitted 20000 bytes");
  });

  it("leaves small tool results untouched", () => {
    const result = {
      content: [{ type: "text", text: "small" }],
      structuredContent: { output: "small", exit_code: 0 },
    };
    expect(budgetToolResultPayload(result, budgets)).toBeNull();
  });
});

describe("pi_local reused-session usage accounting", () => {
  it("does not mark pi_local raw per-run usage as session-cumulative", () => {
    expect(usageAdapterReportsSessionCumulativeTotals("pi_local")).toBe(false);
    expect(usageAdapterReportsSessionCumulativeTotals("session_cumulative_adapter")).toBe(true);
  });

  it("keeps the current pi_local run usage instead of double-subtracting a reused-session prior row", () => {
    const current = { inputTokens: 48_243, cachedInputTokens: 4_000, outputTokens: 900 };
    const previous = { inputTokens: 26_856, cachedInputTokens: 1_000, outputTokens: 500 };

    const resolution = resolveSessionUsageDelta(current, previous, "pi_local");

    expect(resolution.normalizedUsage).toEqual(current);
    expect(resolution.previousRawUsage).toBeNull();
    expect(resolution.derivedFromSessionTotals).toBe(false);
    expect(resolution.normalizedUsage?.inputTokens).toBeGreaterThanOrEqual(0);
    expect(resolution.normalizedUsage?.cachedInputTokens).toBeGreaterThanOrEqual(0);
    expect(resolution.normalizedUsage?.outputTokens).toBeGreaterThanOrEqual(0);
  });

  it("preserves session-delta accounting for adapters that do report cumulative session totals", () => {
    const current = { inputTokens: 48_243, cachedInputTokens: 4_000, outputTokens: 900 };
    const previous = { inputTokens: 26_856, cachedInputTokens: 1_000, outputTokens: 500 };

    const resolution = resolveSessionUsageDelta(current, previous, "session_cumulative_adapter");

    expect(resolution.normalizedUsage).toEqual({
      inputTokens: 21_387,
      cachedInputTokens: 3_000,
      outputTokens: 400,
    });
    expect(resolution.previousRawUsage).toEqual(previous);
    expect(resolution.derivedFromSessionTotals).toBe(true);
  });
});
