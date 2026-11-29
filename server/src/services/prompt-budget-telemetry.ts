export const DEFAULT_PROMPT_WARN_CHARS = 24_000;
export const DEFAULT_PROMPT_CRITICAL_CHARS = 48_000;
export const DEFAULT_CHARS_PER_TOKEN = 4;

export interface PromptSectionSample {
  name: string;
  chars: number;
}

export interface PromptBudgetSummary {
  totalChars: number;
  estimatedTokens: number;
  level: "ok" | "warn" | "critical";
  topDrivers: Array<{
    name: string;
    chars: number;
    sharePct: number;
  }>;
}

function sanitizeChars(chars: number): number {
  if (!Number.isFinite(chars) || chars < 0) return 0;
  return chars;
}

function normalizeTopN(topN: number | undefined): number {
  if (topN === undefined) return 3;
  if (!Number.isFinite(topN)) return 0;
  return Math.max(0, Math.floor(topN));
}

export function summarizePromptBudget(
  sections: PromptSectionSample[],
  opts: {
    warnChars?: number;
    criticalChars?: number;
    topN?: number;
  } = {},
): PromptBudgetSummary {
  const aggregated = new Map<string, number>();

  for (const section of sections) {
    const chars = sanitizeChars(section.chars);
    aggregated.set(section.name, (aggregated.get(section.name) ?? 0) + chars);
  }

  const sortedSections = Array.from(aggregated.entries())
    .map(([name, chars]) => ({ name, chars }))
    .sort((a, b) => {
      if (b.chars !== a.chars) return b.chars - a.chars;
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return 0;
    });

  const totalChars = sortedSections.reduce((sum, section) => sum + section.chars, 0);
  const criticalChars = opts.criticalChars ?? DEFAULT_PROMPT_CRITICAL_CHARS;
  const warnChars = Math.min(opts.warnChars ?? DEFAULT_PROMPT_WARN_CHARS, criticalChars);
  let level: PromptBudgetSummary["level"];
  if (totalChars >= criticalChars) {
    level = "critical";
  } else if (totalChars >= warnChars) {
    level = "warn";
  } else {
    level = "ok";
  }

  return {
    totalChars,
    estimatedTokens: Math.ceil(totalChars / DEFAULT_CHARS_PER_TOKEN),
    level,
    topDrivers: sortedSections.slice(0, normalizeTopN(opts.topN)).map((section) => ({
      name: section.name,
      chars: section.chars,
      sharePct: totalChars === 0
        ? 0
        : Math.round((section.chars / totalChars) * 1_000) / 10,
    })),
  };
}
