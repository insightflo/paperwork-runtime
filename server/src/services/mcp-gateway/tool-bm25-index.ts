// Pure BM25 tool indexer for lazy MCP tool loading. No runtime dependencies.

export interface IndexableGatewayTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

const WORD_CHAR = /^[\p{L}\p{M}\p{N}]$/u;
const LOWER = /^\p{Ll}$/u;
const UPPER = /^\p{Lu}$/u;

function splitCamelWord(word: string, out: string[]): void {
  const chars = Array.from(word);
  let start = 0;
  for (let i = 1; i < chars.length; i += 1) {
    const prev = chars[i - 1]!;
    const cur = chars[i]!;
    const next = chars[i + 1];
    const lowerToUpper = LOWER.test(prev) && UPPER.test(cur);
    const acronymToWord = UPPER.test(prev) && UPPER.test(cur) && next !== undefined && LOWER.test(next);
    if (lowerToUpper || acronymToWord) {
      out.push(chars.slice(start, i).join(""));
      start = i;
    }
  }
  out.push(chars.slice(start).join(""));
}

/** Tokenizes mixed identifier/text input without dropping Unicode or Korean word runs. */
export function tokenizeToolText(text: string): string[] {
  const words: string[] = [];
  let current = "";
  for (const ch of Array.from(text)) {
    if (WORD_CHAR.test(ch)) current += ch;
    else if (current) {
      words.push(current);
      current = "";
    }
  }
  if (current) words.push(current);
  const tokens: string[] = [];
  for (const word of words) {
    const parts: string[] = [];
    splitCamelWord(word, parts);
    for (const part of parts) if (part.length >= 1) tokens.push(part.toLowerCase());
  }
  return tokens;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads schema property names and description hints (top-level plus one nested level) without mutating the schema. */
export function extractSchemaPropertyNames(inputSchema?: Record<string, unknown>): string[] {
  if (!isRecord(inputSchema)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string" || value.length === 0 || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  add(inputSchema.description);
  const properties = isRecord(inputSchema.properties) ? inputSchema.properties : {};
  for (const [key, value] of Object.entries(properties)) {
    add(key);
    if (!isRecord(value)) continue;
    add(value.description);
    const nested = isRecord(value.properties) ? value.properties : {};
    for (const [nestedKey, nestedValue] of Object.entries(nested)) {
      add(nestedKey);
      if (isRecord(nestedValue)) add(nestedValue.description);
    }
  }
  return out;
}

interface PreparedTool {
  tool: IndexableGatewayTool;
  index: number;
  frequencies: Map<string, number>;
  length: number;
  nameTokens: Set<string>;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 8;
  return Math.min(25, Math.max(1, Math.trunc(limit)));
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function documentTokens(tool: IndexableGatewayTool): string[] {
  const parameterText = extractSchemaPropertyNames(tool.inputSchema).join(" ");
  return tokenizeToolText([tool.name, tool.description ?? "", parameterText].join(" "));
}

/**
 * Okapi BM25 over full tool metadata. Scores are deterministic; exact-name and
 * prefix/name-token boosts improve precision without truncating the original tool objects.
 */
export function searchGatewayToolsBm25(
  tools: readonly IndexableGatewayTool[],
  query: string,
  opts: { limit?: number; k1?: number; b?: number } = {},
): Array<{ tool: IndexableGatewayTool; score: number }> {
  const limit = clampLimit(opts.limit);
  const prepared: PreparedTool[] = tools.map((tool, index) => {
    const tokens = documentTokens(tool);
    const frequencies = new Map<string, number>();
    for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    return { tool, index, frequencies, length: tokens.length, nameTokens: new Set(tokenizeToolText(tool.name)) };
  });
  const emptyRanked = [...prepared].sort((left, right) => compareNames(left.tool.name, right.tool.name) || left.index - right.index);
  const queryTokens = [...new Set(tokenizeToolText(query))];
  if (queryTokens.length === 0) return emptyRanked.slice(0, limit).map(({ tool }) => ({ tool, score: 0 }));
  if (prepared.length === 0) return [];

  const documentFrequency = new Map<string, number>();
  for (const doc of prepared) {
    for (const term of queryTokens) if (doc.frequencies.has(term)) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  }
  const total = prepared.length;
  const averageLength = prepared.reduce((sum, doc) => sum + doc.length, 0) / total;
  const k1 = opts.k1 ?? 1.2;
  const b = opts.b ?? 0.75;
  const normalizedQuery = query.trim().toLowerCase();

  const ranked = prepared.map((doc) => {
    let score = 0;
    for (const term of queryTokens) {
      const frequency = doc.frequencies.get(term) ?? 0;
      const df = documentFrequency.get(term) ?? 0;
      if (frequency === 0 || df === 0) continue;
      const inverseDocumentFrequency = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      const lengthRatio = averageLength === 0 ? 0 : doc.length / averageLength;
      score += inverseDocumentFrequency * ((frequency * (k1 + 1)) / (frequency + k1 * (1 - b + b * lengthRatio)));
    }
    const lowerName = doc.tool.name.toLowerCase();
    const exactName = normalizedQuery === lowerName;
    const prefixOrTokenInName = lowerName.startsWith(normalizedQuery) || queryTokens.some((term) => doc.nameTokens.has(term));
    if (exactName) score += 5;
    if (prefixOrTokenInName) score += 1.5;
    return { ...doc, score };
  }).filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || compareNames(left.tool.name, right.tool.name) || left.index - right.index);
  return ranked.slice(0, limit).map(({ tool, score }) => ({ tool, score }));
}
