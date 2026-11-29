export interface PromptSlotEntry {
  slot: string;
  content: string;
  priority: number;
  override?: boolean;
}

export interface MergedSlot {
  slot: string;
  content: string;
  sourceCount: number;
}

export interface SlotMergeResult {
  slots: MergedSlot[];
  rendered: string;
  totalChars: number;
}

interface IndexedPromptSlotEntry {
  content: string;
  priority: number;
  override?: boolean;
  index: number;
}

export function mergePromptSlots(
  entries: readonly PromptSlotEntry[],
  separator = "\n\n",
): SlotMergeResult {
  const entriesBySlot = new Map<string, IndexedPromptSlotEntry[]>();

  entries.forEach((entry, index) => {
    const slot = entry.slot.trim();
    const content = entry.content.trim();
    if (slot.length === 0 || content.length === 0) return;

    const indexedEntry: IndexedPromptSlotEntry = {
      content,
      priority: entry.priority,
      override: entry.override,
      index,
    };
    const slotEntries = entriesBySlot.get(slot);
    if (slotEntries) {
      slotEntries.push(indexedEntry);
    } else {
      entriesBySlot.set(slot, [indexedEntry]);
    }
  });

  const slots: MergedSlot[] = [];
  for (const [slot, slotEntries] of entriesBySlot) {
    const sortedEntries = [...slotEntries].sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.index - b.index;
    });
    const highestPriorityEntry = sortedEntries[0];
    if (!highestPriorityEntry) continue;

    let content: string;
    let sourceCount: number;
    if (highestPriorityEntry.override === true) {
      content = highestPriorityEntry.content;
      sourceCount = 1;
    } else {
      const seenContents = new Set<string>();
      const uniqueContents: string[] = [];
      for (const entry of sortedEntries) {
        if (seenContents.has(entry.content)) continue;
        seenContents.add(entry.content);
        uniqueContents.push(entry.content);
      }
      content = uniqueContents.join("\n");
      sourceCount = uniqueContents.length;
    }

    slots.push({ slot, content, sourceCount });
  }

  const rendered = slots
    .map((slot) => `[${slot.slot}]\n${slot.content}`)
    .join(separator);

  return {
    slots,
    rendered,
    totalChars: rendered.length,
  };
}
