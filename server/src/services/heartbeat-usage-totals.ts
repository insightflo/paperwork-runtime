import type { UsageSummary } from "../adapters/index.js";
import { parseObject, asNumber } from "../adapters/utils.js";

export type UsageTotals = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

const PER_PROCESS_USAGE_ADAPTER_TYPES = new Set(["pi_local"]);

export function usageAdapterReportsSessionCumulativeTotals(adapterType: string | null | undefined): boolean {
  return !PER_PROCESS_USAGE_ADAPTER_TYPES.has((adapterType ?? "").trim());
}

export function resolveSessionUsageDelta(
  current: UsageTotals | null,
  previous: UsageTotals | null,
  adapterType: string | null | undefined,
): {
  normalizedUsage: UsageTotals | null;
  previousRawUsage: UsageTotals | null;
  derivedFromSessionTotals: boolean;
} {
  if (!usageAdapterReportsSessionCumulativeTotals(adapterType)) {
    return {
      normalizedUsage: current,
      previousRawUsage: null,
      derivedFromSessionTotals: false,
    };
  }
  return {
    normalizedUsage: deriveNormalizedUsageDelta(current, previous),
    previousRawUsage: previous,
    derivedFromSessionTotals: previous !== null,
  };
}

export function normalizeUsageTotals(usage: UsageSummary | null | undefined): UsageTotals | null {
  if (!usage) return null;
  return {
    inputTokens: Math.max(0, Math.floor(asNumber(usage.inputTokens, 0))),
    cachedInputTokens: Math.max(0, Math.floor(asNumber(usage.cachedInputTokens, 0))),
    outputTokens: Math.max(0, Math.floor(asNumber(usage.outputTokens, 0))),
  };
}

export function readRawUsageTotals(usageJson: unknown): UsageTotals | null {
  const parsed = parseObject(usageJson);
  if (Object.keys(parsed).length === 0) return null;

  const inputTokens = Math.max(
    0,
    Math.floor(asNumber(parsed.rawInputTokens, asNumber(parsed.inputTokens, 0))),
  );
  const cachedInputTokens = Math.max(
    0,
    Math.floor(asNumber(parsed.rawCachedInputTokens, asNumber(parsed.cachedInputTokens, 0))),
  );
  const outputTokens = Math.max(
    0,
    Math.floor(asNumber(parsed.rawOutputTokens, asNumber(parsed.outputTokens, 0))),
  );

  if (inputTokens <= 0 && cachedInputTokens <= 0 && outputTokens <= 0) {
    return null;
  }

  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
  };
}

export function deriveNormalizedUsageDelta(current: UsageTotals | null, previous: UsageTotals | null): UsageTotals | null {
  if (!current) return null;
  if (!previous) return { ...current };

  const inputTokens = current.inputTokens >= previous.inputTokens
    ? current.inputTokens - previous.inputTokens
    : current.inputTokens;
  const cachedInputTokens = current.cachedInputTokens >= previous.cachedInputTokens
    ? current.cachedInputTokens - previous.cachedInputTokens
    : current.cachedInputTokens;
  const outputTokens = current.outputTokens >= previous.outputTokens
    ? current.outputTokens - previous.outputTokens
    : current.outputTokens;

  return {
    inputTokens: Math.max(0, inputTokens),
    cachedInputTokens: Math.max(0, cachedInputTokens),
    outputTokens: Math.max(0, outputTokens),
  };
}

export function formatCount(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  return value.toLocaleString("en-US");
}
