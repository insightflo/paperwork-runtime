import { createHash } from "node:crypto";

export interface PrefixSegment {
  id: string;
  text: string;
}

export interface PrefixHashEntry {
  id: string;
  cumulativeChars: number;
  prefixHash: string;
}

const PREFIX_SEPARATOR = "\n\0\n";

function normalizeSegmentText(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function hashNormalizedPrefix(normalizedPrefix: string): string {
  return createHash("sha256").update(normalizedPrefix, "utf8").digest("hex").slice(0, 24);
}

export function computeRollingPrefixHashes(
  segments: readonly PrefixSegment[],
): PrefixHashEntry[] {
  const entries: PrefixHashEntry[] = [];
  let normalizedPrefix = "";

  for (const segment of segments) {
    const normalizedText = normalizeSegmentText(segment.text);
    normalizedPrefix = entries.length === 0
      ? normalizedText
      : `${normalizedPrefix}${PREFIX_SEPARATOR}${normalizedText}`;

    entries.push({
      id: segment.id,
      cumulativeChars: normalizedPrefix.length,
      prefixHash: hashNormalizedPrefix(normalizedPrefix),
    });
  }

  return entries;
}

export function findLongestSharedPrefixIndex(
  a: readonly PrefixHashEntry[],
  b: readonly PrefixHashEntry[],
): number {
  if (a.length === 0 || b.length === 0 || a[0].prefixHash !== b[0].prefixHash) {
    return -1;
  }

  const sharedLimit = Math.min(a.length, b.length);
  let longestSharedIndex = -1;

  for (let index = 0; index < sharedLimit; index += 1) {
    if (a[index].prefixHash !== b[index].prefixHash) break;
    longestSharedIndex = index;
  }

  return longestSharedIndex;
}
