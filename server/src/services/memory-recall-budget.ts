export const DEFAULT_MAX_MEMORY_ITEMS = 6;
export const DEFAULT_MAX_MEMORY_CHARS = 2400;

export interface RecalledMemoryItem {
  id: string;
  text: string;
  score: number;
  importance?: "low" | "normal" | "high" | "critical";
  updatedAtMs?: number;
}

export interface MemoryRecallBudgetResult {
  selected: RecalledMemoryItem[];
  droppedCount: number;
  deduplicatedCount: number;
  totalChars: number;
}

const IMPORTANCE_WEIGHTS: Record<NonNullable<RecalledMemoryItem["importance"]>, number> = {
  critical: 4,
  high: 3,
  normal: 2,
  low: 1,
};

function importanceWeight(item: RecalledMemoryItem): number {
  return IMPORTANCE_WEIGHTS[item.importance ?? "normal"];
}

function compareRecalledMemories(a: RecalledMemoryItem, b: RecalledMemoryItem): number {
  const importanceDelta = importanceWeight(b) - importanceWeight(a);
  if (importanceDelta !== 0) return importanceDelta;

  if (b.score !== a.score) return b.score - a.score;

  const updatedAtDelta = (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
  if (updatedAtDelta !== 0) return updatedAtDelta;

  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function normalizeMemoryText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeLimit(value: number | undefined, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  return Math.max(0, Math.floor(value));
}

export function selectMemoriesWithinBudget(
  items: RecalledMemoryItem[],
  opts: { maxItems?: number; maxChars?: number } = {},
): MemoryRecallBudgetResult {
  const maxItems = normalizeLimit(opts.maxItems, DEFAULT_MAX_MEMORY_ITEMS);
  const maxChars = normalizeLimit(opts.maxChars, DEFAULT_MAX_MEMORY_CHARS);
  const rankedItems = [...items].sort(compareRecalledMemories);
  const seenTexts = new Set<string>();
  const selected: RecalledMemoryItem[] = [];
  let droppedCount = 0;
  let deduplicatedCount = 0;
  let totalChars = 0;

  for (const item of rankedItems) {
    const normalizedText = normalizeMemoryText(item.text);
    if (seenTexts.has(normalizedText)) {
      deduplicatedCount += 1;
      continue;
    }
    seenTexts.add(normalizedText);

    const itemChars = item.text.trim().length;
    if (selected.length < maxItems && totalChars + itemChars <= maxChars) {
      selected.push(item);
      totalChars += itemChars;
    } else {
      droppedCount += 1;
    }
  }

  return {
    selected,
    droppedCount,
    deduplicatedCount,
    totalChars,
  };
}
