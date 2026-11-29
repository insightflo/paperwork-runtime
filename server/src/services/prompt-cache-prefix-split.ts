export interface PromptBlock {
  id: string;
  content: string;
  stability: "static" | "session" | "ephemeral";
  estimatedTokens: number;
}

export interface CachePrefixSplitOptions {
  minCacheableTokens?: number;
  includeSessionInPrefix?: boolean;
}

export interface CachePrefixSplitResult {
  cacheablePrefix: PromptBlock[];
  dynamicSuffix: PromptBlock[];
  prefixTokens: number;
  suffixTokens: number;
  cacheEligible: boolean;
  cacheHitRatioPotential: number;
}

function sanitizeEstimatedTokens(estimatedTokens: number): number {
  return Math.max(0, Math.floor(Number.isFinite(estimatedTokens) ? estimatedTokens : 0));
}

function normalizeBlock(block: PromptBlock): PromptBlock {
  return {
    id: block.id,
    content: block.content,
    stability: block.stability,
    estimatedTokens: sanitizeEstimatedTokens(block.estimatedTokens),
  };
}

function sumTokens(blocks: readonly PromptBlock[]): number {
  return blocks.reduce((total, block) => total + block.estimatedTokens, 0);
}

export function splitPromptForPrefixCache(
  blocks: readonly PromptBlock[],
  options: CachePrefixSplitOptions = {},
): CachePrefixSplitResult {
  const normalizedBlocks = blocks.map(normalizeBlock);
  const staticBlocks = normalizedBlocks.filter((block) => block.stability === "static");
  const sessionBlocks = normalizedBlocks.filter((block) => block.stability === "session");
  const ephemeralBlocks = normalizedBlocks.filter((block) => block.stability === "ephemeral");
  const includeSessionInPrefix = options.includeSessionInPrefix !== false;

  const cacheablePrefix = includeSessionInPrefix
    ? [...staticBlocks, ...sessionBlocks]
    : staticBlocks;
  const dynamicSuffix = includeSessionInPrefix
    ? ephemeralBlocks
    : [...sessionBlocks, ...ephemeralBlocks];

  const prefixTokens = sumTokens(cacheablePrefix);
  const suffixTokens = sumTokens(dynamicSuffix);
  const minTokens = Math.max(0, Math.floor(options.minCacheableTokens ?? 1024));
  const totalTokens = prefixTokens + suffixTokens;

  return {
    cacheablePrefix,
    dynamicSuffix,
    prefixTokens,
    suffixTokens,
    cacheEligible: prefixTokens >= minTokens && cacheablePrefix.length > 0,
    cacheHitRatioPotential: totalTokens > 0
      ? Math.round((prefixTokens / totalTokens) * 1000) / 10
      : 0,
  };
}
