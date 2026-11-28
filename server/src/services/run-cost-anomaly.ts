export const DEFAULT_WARN_MULTIPLIER = 2.0;
export const DEFAULT_CRITICAL_MULTIPLIER = 3.5;
export const DEFAULT_MIN_BASELINE_SAMPLES = 3;

export interface RunCostAnomalyInput {
  currentTokens: number;
  recentBaselineTokens: number[];
  warnMultiplier?: number;
  criticalMultiplier?: number;
  minBaselineSamples?: number;
  hardCapTokens?: number;
}

export interface RunCostAnomalyResult {
  severity: "normal" | "warn" | "critical";
  ratioToMedian: number | null;
  medianBaselineTokens: number | null;
  reasons: string[];
}

function sanitizeCurrentTokens(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return value;
}

function isValidBaselineSample(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function computeMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function roundRatio(value: number): number {
  return Math.round(value * 100) / 100;
}

export function detectRunCostAnomaly(input: RunCostAnomalyInput): RunCostAnomalyResult {
  const currentTokens = sanitizeCurrentTokens(input.currentTokens);
  const validBaselineTokens = input.recentBaselineTokens.filter(isValidBaselineSample);
  const minBaselineSamples = input.minBaselineSamples ?? DEFAULT_MIN_BASELINE_SAMPLES;
  const warnMultiplier = input.warnMultiplier ?? DEFAULT_WARN_MULTIPLIER;
  const criticalMultiplier = input.criticalMultiplier ?? DEFAULT_CRITICAL_MULTIPLIER;
  const hasEnoughBaselineSamples = validBaselineTokens.length >= minBaselineSamples;
  const medianBaselineTokens = hasEnoughBaselineSamples ? computeMedian(validBaselineTokens) : null;
  const rawRatioToMedian = medianBaselineTokens === null ? null : currentTokens / medianBaselineTokens;
  const ratioToMedian = rawRatioToMedian === null ? null : roundRatio(rawRatioToMedian);
  const reasons: string[] = [];
  let severity: RunCostAnomalyResult["severity"] = "normal";

  if (input.hardCapTokens !== undefined && currentTokens >= input.hardCapTokens) {
    severity = "critical";
    reasons.push("hard_cap_exceeded");
  }

  if (rawRatioToMedian !== null) {
    if (rawRatioToMedian >= criticalMultiplier) {
      severity = "critical";
      reasons.push("critical_spike_vs_median");
    } else if (rawRatioToMedian >= warnMultiplier) {
      if (severity === "normal") severity = "warn";
      reasons.push("warn_spike_vs_median");
    }
  }

  return {
    severity,
    ratioToMedian,
    medianBaselineTokens,
    reasons,
  };
}
