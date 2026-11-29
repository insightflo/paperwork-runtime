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

interface PrunedJsonValue {
  value: unknown;
  removedFields: number;
}

function isEmptyContainer(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length === 0;
  return false;
}

function pruneJsonValue(value: unknown, options: ResolvedCompactJsonPayloadOptions): PrunedJsonValue {
  if (Array.isArray(value)) {
    let removedFields = 0;
    const prunedItems = value.map((item) => {
      const prunedItem = pruneJsonValue(item, options);
      removedFields += prunedItem.removedFields;
      return prunedItem.value;
    });
    return { value: prunedItems, removedFields };
  }

  if (typeof value !== "object" || value === null) {
    return { value, removedFields: 0 };
  }

  const prunedObject: Record<string, unknown> = {};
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

    const prunedChild = pruneJsonValue(childValue, options);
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
