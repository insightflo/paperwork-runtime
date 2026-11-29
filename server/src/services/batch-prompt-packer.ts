export const DEFAULT_MAX_BATCH_CHARS = 10_000;
export const DEFAULT_MAX_BATCH_ITEMS = 8;

export interface PromptPackItem {
  id: string;
  text: string;
}

export interface PackedPromptBatch {
  itemIds: string[];
  totalChars: number;
  oversizedSingleItem: boolean;
}

export function packItemsIntoPromptBatches(
  items: ReadonlyArray<PromptPackItem>,
  opts?: { maxBatchChars?: number; maxBatchItems?: number },
): PackedPromptBatch[] {
  const maxBatchChars = opts?.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS;
  const maxBatchItems = opts?.maxBatchItems ?? DEFAULT_MAX_BATCH_ITEMS;
  const batches: PackedPromptBatch[] = [];
  let currentItemIds: string[] = [];
  let currentTotalChars = 0;

  const flushCurrentBatch = () => {
    if (currentItemIds.length === 0) return;
    batches.push({
      itemIds: currentItemIds,
      totalChars: currentTotalChars,
      oversizedSingleItem: false,
    });
    currentItemIds = [];
    currentTotalChars = 0;
  };

  for (const item of items) {
    const itemChars = item.text.length;

    if (itemChars > maxBatchChars) {
      flushCurrentBatch();
      batches.push({
        itemIds: [item.id],
        totalChars: itemChars,
        oversizedSingleItem: true,
      });
      continue;
    }

    const wouldExceedChars = currentTotalChars + itemChars > maxBatchChars;
    const wouldExceedItems = currentItemIds.length >= maxBatchItems;
    if (currentItemIds.length > 0 && (wouldExceedChars || wouldExceedItems)) {
      flushCurrentBatch();
    }

    currentItemIds.push(item.id);
    currentTotalChars += itemChars;
  }

  flushCurrentBatch();
  return batches;
}
