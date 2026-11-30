import type { UsageSummary } from "../adapters/index.js";
import { parseObject, asNumber } from "../adapters/utils.js";

export type UsageTotals = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  peakTurnContextTokens?: number;
  lastTurnContextTokens?: number;
};

export type SessionRotationTokenTrigger = {
  source: "turn_context" | "raw_input" | "cached_input";
  tokens: number;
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

function optionalTokenCount(value: unknown): number | undefined {
  const parsed = asNumber(value, Number.NaN);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : undefined;
}

export function normalizeUsageTotals(usage: UsageSummary | null | undefined): UsageTotals | null {
  if (!usage) return null;
  const peakTurnContextTokens = optionalTokenCount(usage.peakTurnContextTokens);
  const lastTurnContextTokens = optionalTokenCount(usage.lastTurnContextTokens);
  return {
    inputTokens: Math.max(0, Math.floor(asNumber(usage.inputTokens, 0))),
    cachedInputTokens: Math.max(0, Math.floor(asNumber(usage.cachedInputTokens, 0))),
    outputTokens: Math.max(0, Math.floor(asNumber(usage.outputTokens, 0))),
    ...(peakTurnContextTokens !== undefined ? { peakTurnContextTokens } : {}),
    ...(lastTurnContextTokens !== undefined ? { lastTurnContextTokens } : {}),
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
  const peakTurnContextTokens = optionalTokenCount(parsed.peakTurnContextTokens);
  const lastTurnContextTokens = optionalTokenCount(parsed.lastTurnContextTokens);

  if (
    inputTokens <= 0 &&
    cachedInputTokens <= 0 &&
    outputTokens <= 0 &&
    peakTurnContextTokens === undefined &&
    lastTurnContextTokens === undefined
  ) {
    return null;
  }

  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    ...(peakTurnContextTokens !== undefined ? { peakTurnContextTokens } : {}),
    ...(lastTurnContextTokens !== undefined ? { lastTurnContextTokens } : {}),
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
    ...(current.peakTurnContextTokens !== undefined ? { peakTurnContextTokens: current.peakTurnContextTokens } : {}),
    ...(current.lastTurnContextTokens !== undefined ? { lastTurnContextTokens: current.lastTurnContextTokens } : {}),
  };
}

export function resolveSessionRotationTokenTrigger(
  usage: UsageTotals | null,
  maxRawInputTokens: number,
): SessionRotationTokenTrigger | null {
  if (!usage || maxRawInputTokens <= 0) return null;

  const turnContextTokens = usage.lastTurnContextTokens ?? usage.peakTurnContextTokens;
  if (turnContextTokens !== undefined) {
    return turnContextTokens >= maxRawInputTokens
      ? { source: "turn_context", tokens: turnContextTokens }
      : null;
  }

  if (usage.inputTokens >= maxRawInputTokens) {
    return { source: "raw_input", tokens: usage.inputTokens };
  }
  if (usage.cachedInputTokens >= maxRawInputTokens) {
    return { source: "cached_input", tokens: usage.cachedInputTokens };
  }
  return null;
}

export function formatCount(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  return value.toLocaleString("en-US");
}
