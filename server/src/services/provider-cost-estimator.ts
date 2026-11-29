export interface TokenCostInput {
  adapterType: string;
  model: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
}

export interface TokenCostEstimate {
  totalUsd: number;
  uncachedInputUsd: number;
  cachedInputUsd: number;
  outputUsd: number;
  cacheSavingsUsd: number;
  isFreeLocal: boolean;
}

export interface ProviderTokenCostRate {
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  outputPerMillionUsd: number;
  isFreeLocal: boolean;
}

export const PROVIDER_TOKEN_COST_RATES: Readonly<Record<string, ProviderTokenCostRate>> = {
  devin_local: { inputPerMillionUsd: 0, cachedInputPerMillionUsd: 0, outputPerMillionUsd: 0, isFreeLocal: true },
  "claude-opus": { inputPerMillionUsd: 5, cachedInputPerMillionUsd: 0.5, outputPerMillionUsd: 25, isFreeLocal: false },
  "claude-sonnet": { inputPerMillionUsd: 3, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15, isFreeLocal: false },
  "claude-haiku": { inputPerMillionUsd: 1, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 5, isFreeLocal: false },
  "gpt-6.2-astra": { inputPerMillionUsd: 8, cachedInputPerMillionUsd: 0.4, outputPerMillionUsd: 40, isFreeLocal: false },
  "gpt-5.6-terra": { inputPerMillionUsd: 4, cachedInputPerMillionUsd: 0.4, outputPerMillionUsd: 20, isFreeLocal: false },
  "gpt-5.4-mini": { inputPerMillionUsd: 0.75, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 4.5, isFreeLocal: false },
  "gpt-5.4-nano": { inputPerMillionUsd: 0.2, cachedInputPerMillionUsd: 0.02, outputPerMillionUsd: 1.25, isFreeLocal: false },
};

export const UNKNOWN_NON_LOCAL_TOKEN_COST_RATE: ProviderTokenCostRate = {
  inputPerMillionUsd: 8,
  cachedInputPerMillionUsd: 0.8,
  outputPerMillionUsd: 40,
  isFreeLocal: false,
};

const TOKENS_PER_MILLION = 1_000_000;

function normalizeAdapterType(adapterType: string): string {
  return adapterType.trim().toLowerCase();
}

function normalizeModel(model: string): string {
  const normalized = model.trim().toLowerCase();
  const providerSeparator = normalized.lastIndexOf("/");
  return providerSeparator >= 0 ? normalized.slice(providerSeparator + 1) : normalized;
}

function sanitizeTokenCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function lookupTokenCostRate(adapterType: string, model: string): ProviderTokenCostRate {
  if (normalizeAdapterType(adapterType) === "devin_local") {
    return PROVIDER_TOKEN_COST_RATES.devin_local;
  }

  const normalizedModel = normalizeModel(model);
  let bestMatchKey: string | null = null;
  for (const key of Object.keys(PROVIDER_TOKEN_COST_RATES)) {
    if (key === "devin_local") continue;
    const matches = normalizedModel === key || normalizedModel.startsWith(`${key}-`);
    if (matches && (bestMatchKey === null || key.length > bestMatchKey.length)) {
      bestMatchKey = key;
    }
  }

  return bestMatchKey === null
    ? UNKNOWN_NON_LOCAL_TOKEN_COST_RATE
    : PROVIDER_TOKEN_COST_RATES[bestMatchKey];
}

function costUsd(tokens: number, ratePerMillionUsd: number): number {
  return (tokens * ratePerMillionUsd) / TOKENS_PER_MILLION;
}

function roundUsd(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function estimateRunTokenCostUsd(input: TokenCostInput): TokenCostEstimate {
  const rate = lookupTokenCostRate(input.adapterType, input.model);
  const inputTokens = sanitizeTokenCount(input.inputTokens);
  const outputTokens = sanitizeTokenCount(input.outputTokens);
  const cachedInputTokens = Math.min(sanitizeTokenCount(input.cachedInputTokens), inputTokens);
  const uncachedInputTokens = inputTokens - cachedInputTokens;

  const uncachedInputCostUsd = costUsd(uncachedInputTokens, rate.inputPerMillionUsd);
  const cachedInputCostUsd = costUsd(cachedInputTokens, rate.cachedInputPerMillionUsd);
  const outputCostUsd = costUsd(outputTokens, rate.outputPerMillionUsd);
  const uncachedInputUsd = roundUsd(uncachedInputCostUsd);
  const cachedInputUsd = roundUsd(cachedInputCostUsd);
  const outputUsd = roundUsd(outputCostUsd);
  const cacheSavingsUsd = roundUsd(
    costUsd(cachedInputTokens, rate.inputPerMillionUsd - rate.cachedInputPerMillionUsd),
  );
  const totalUsd = roundUsd(uncachedInputCostUsd + cachedInputCostUsd + outputCostUsd);

  return {
    totalUsd,
    uncachedInputUsd,
    cachedInputUsd,
    outputUsd,
    cacheSavingsUsd,
    isFreeLocal: rate.isFreeLocal,
  };
}
