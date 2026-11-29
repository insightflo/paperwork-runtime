import { createHash } from "node:crypto";

export interface PromptCacheKeyInput {
  adapterType: string;
  model: string;
  systemPrompt: string;
  toolSchemaHash?: string | null;
  companyId?: string | null;
}

export interface PromptCacheKeyResult {
  cacheKey: string;
  normalizedPrefixChars: number;
  volatileTokensStripped: number;
}

const ISO_8601_TIMESTAMP_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})\b/g;
const EPOCH_MS_TIMESTAMP_PATTERN = /\b1\d{12}\b/g;
const HEX_UUID_PATTERN = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;

export function normalizeVolatilePromptPrefix(text: string): { normalized: string; strippedCount: number } {
  let strippedCount = 0;
  const withoutTimestamps = text.replace(ISO_8601_TIMESTAMP_PATTERN, () => {
    strippedCount += 1;
    return "<ISO_TS>";
  });
  const withoutEpochMs = withoutTimestamps.replace(EPOCH_MS_TIMESTAMP_PATTERN, () => {
    strippedCount += 1;
    return "<EPOCH_MS>";
  });
  const normalized = withoutEpochMs.replace(HEX_UUID_PATTERN, () => {
    strippedCount += 1;
    return "<UUID>";
  });
  return { normalized, strippedCount };
}

export function buildStablePromptCacheKey(input: PromptCacheKeyInput): PromptCacheKeyResult {
  const { normalized, strippedCount } = normalizeVolatilePromptPrefix(input.systemPrompt);
  const hashInput = `${input.adapterType}|${input.model}|${input.companyId ?? ""}|${input.toolSchemaHash ?? ""}|${normalized}`;
  const cacheKey = createHash("sha256").update(hashInput, "utf8").digest("hex").slice(0, 24);

  return {
    cacheKey,
    normalizedPrefixChars: normalized.length,
    volatileTokensStripped: strippedCount,
  };
}
