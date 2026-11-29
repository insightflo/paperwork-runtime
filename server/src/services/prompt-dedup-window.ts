export interface PromptWindowItem {
  id: string;
  text: string;
}

export interface PromptDedupResult {
  kept: PromptWindowItem[];
  droppedIds: string[];
  savedChars: number;
}

export function dedupPromptWindowItems(
  items: readonly PromptWindowItem[],
  normalizeWhitespace = true,
): PromptDedupResult {
  const keyedItems = items.map((item, index) => ({
    item,
    index,
    key: normalizeWhitespace ? item.text.replace(/\s+/g, " ").trim() : item.text,
  }));
  const lastIndexByKey = new Map<string, number>();

  for (const keyedItem of keyedItems) {
    lastIndexByKey.set(keyedItem.key, keyedItem.index);
  }

  const kept: PromptWindowItem[] = [];
  const droppedIds: string[] = [];
  let savedChars = 0;

  for (const keyedItem of keyedItems) {
    if (lastIndexByKey.get(keyedItem.key) === keyedItem.index) {
      kept.push(keyedItem.item);
    } else {
      droppedIds.push(keyedItem.item.id);
      savedChars += keyedItem.item.text.length;
    }
  }

  return { kept, droppedIds, savedChars };
}
