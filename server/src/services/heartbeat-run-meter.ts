import type { AdapterRuntime } from "@paperwork/adapter-utils";
import { asBoolean, asString, parseObject } from "@paperwork/adapter-utils/server-utils";

export interface HeartbeatRunMeterInput {
  runtime: AdapterRuntime;
  context: Record<string, unknown>;
  config?: Record<string, unknown>;
  resumeSessionId?: string | null;
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

/**
 * Build a compact 1-line informational status meter for the model (inspired by FreeHand).
 * Strictly advisory; never parsed as control-flow authority. Fails open to "" when empty/disabled.
 */
export function buildHeartbeatRunMeterLine(input: HeartbeatRunMeterInput): string {
  const config = input.config ?? {};
  if (asBoolean(config.runMeterEnabled, true) === false) return "";

  const meterObj = parseObject(input.context.runMeter);
  const parts: string[] = [];

  const attemptRaw =
    finiteNonNegative(meterObj.attempt) ??
    (finiteNonNegative(input.context.retryCount) !== null
      ? (finiteNonNegative(input.context.retryCount) as number) + 1
      : null);
  const maxAttempts = finiteNonNegative(meterObj.maxAttempts) ?? finiteNonNegative(input.context.maxAttempts);
  if (attemptRaw !== null) {
    parts.push(maxAttempts !== null && maxAttempts > 0 ? `attempt=${Math.round(attemptRaw)}/${Math.round(maxAttempts)}` : `attempt=${Math.round(attemptRaw)}`);
  }

  const inputTokens = finiteNonNegative(meterObj.inputTokens);
  const cachedTokens = finiteNonNegative(meterObj.cachedInputTokens);
  const outputTokens = finiteNonNegative(meterObj.outputTokens);
  const totalTokens =
    finiteNonNegative(meterObj.totalTokens) ??
    (inputTokens !== null || outputTokens !== null ? (inputTokens ?? 0) + (outputTokens ?? 0) : null);
  if (totalTokens !== null && totalTokens > 0) {
    parts.push(`tokens=${formatCompactTokens(totalTokens)}`);
    if (cachedTokens !== null && inputTokens !== null && inputTokens > 0) {
      const pct = Math.min(100, Math.round((cachedTokens / inputTokens) * 100));
      parts.push(`cache=${pct}%`);
    }
  }

  const pricingStatus = asString(meterObj.costPricingStatus, "").trim().toLowerCase();
  const costUsd = finiteNonNegative(meterObj.costUsd);
  const budgetUsd = finiteNonNegative(meterObj.budgetUsd);
  if (pricingStatus === "zero" || pricingStatus === "unknown") {
    parts.push("cost=unpriced");
  } else if (costUsd !== null) {
    parts.push(budgetUsd !== null && budgetUsd > 0 ? `cost=$${costUsd.toFixed(2)}/$${budgetUsd.toFixed(2)}` : `cost=$${costUsd.toFixed(2)}`);
  }

  const elapsedSec = finiteNonNegative(meterObj.elapsedSeconds);
  if (elapsedSec !== null) {
    parts.push(`elapsed=${Math.round(elapsedSec)}s`);
  }

  if (parts.length === 0) {
    if (config.runMeterEnabled === true) {
      const mode = input.resumeSessionId || input.runtime.sessionId ? "resumed" : "fresh";
      return `[run-meter] session=${mode}`;
    }
    return "";
  }

  return `[run-meter] ${parts.join(" ")}`;
}
