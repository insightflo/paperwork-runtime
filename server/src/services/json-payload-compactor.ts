export type CompactJsonPayloadOptions = {
  stripNulls?: boolean;
  stripEmptyStrings?: boolean;
  stripEmptyContainers?: boolean;
};

export type CompactJsonPayloadResult = {
  text: string;
  validJson: boolean;
  compacted: boolean;
  removedFields: number;
  charsSaved: number;
};

type ResolvedCompactJsonPayloadOptions = Required<CompactJsonPayloadOptions>;

const MAX_PRUNE_DEPTH = 64;

interface PrunedJsonValue {
  value: unknown;
  removedFields: number;
}

function isEmptyContainer(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length === 0;
  return false;
}

function shouldStripPrunedValue(value: unknown, options: ResolvedCompactJsonPayloadOptions): boolean {
  return (options.stripNulls && value === null)
    || (options.stripEmptyStrings && value === "")
    || (options.stripEmptyContainers && isEmptyContainer(value));
}

function pruneJsonValue(
  value: unknown,
  options: ResolvedCompactJsonPayloadOptions,
  depth = 0,
): PrunedJsonValue {
  if (depth >= MAX_PRUNE_DEPTH) {
    // 과도하게 깊은 서브트리는 원본을 유지해 prune 재귀 스택 오버플로를 막는다.
    return { value, removedFields: 0 };
  }

  if (Array.isArray(value)) {
    let removedFields = 0;
    const prunedItems: unknown[] = [];
    for (const item of value) {
      const prunedItem = pruneJsonValue(item, options, depth + 1);
      removedFields += prunedItem.removedFields;
      if (shouldStripPrunedValue(prunedItem.value, options)) {
        removedFields += 1;
        continue;
      }
      prunedItems.push(prunedItem.value);
    }
    return { value: prunedItems, removedFields };
  }

  if (typeof value !== "object" || value === null) {
    return { value, removedFields: 0 };
  }

  const prunedObject = Object.create(null) as Record<string, unknown>;
  let removedFields = 0;

  for (const [key, childValue] of Object.entries(value as Record<string, unknown>)) {
    if (options.stripNulls && childValue === null) {
      removedFields += 1;
      continue;
    }

    if (options.stripEmptyStrings && childValue === "") {
      removedFields += 1;
      continue;
    }

    const prunedChild = pruneJsonValue(childValue, options, depth + 1);
    removedFields += prunedChild.removedFields;

    if (options.stripEmptyContainers && isEmptyContainer(prunedChild.value)) {
      removedFields += 1;
      continue;
    }

    prunedObject[key] = prunedChild.value;
  }

  return { value: prunedObject, removedFields };
}

export function compactJsonPayload(
  raw: string,
  options?: CompactJsonPayloadOptions,
): CompactJsonPayloadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      text: raw,
      validJson: false,
      compacted: false,
      removedFields: 0,
      charsSaved: 0,
    };
  }

  const resolvedOptions: ResolvedCompactJsonPayloadOptions = {
    stripNulls: options?.stripNulls ?? false,
    stripEmptyStrings: options?.stripEmptyStrings ?? false,
    stripEmptyContainers: options?.stripEmptyContainers ?? false,
  };
  const pruned = pruneJsonValue(parsed, resolvedOptions);
  const text = JSON.stringify(pruned.value);

  return {
    text,
    validJson: true,
    compacted: text !== raw,
    removedFields: pruned.removedFields,
    charsSaved: Math.max(0, raw.length - text.length),
  };
}
