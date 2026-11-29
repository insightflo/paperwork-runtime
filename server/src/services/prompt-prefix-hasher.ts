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

export function computeRollingPrefixHashes(
  segments: readonly PrefixSegment[],
): PrefixHashEntry[] {
  const entries: PrefixHashEntry[] = [];
  const rolling = createHash("sha256");
  let cumulativeChars = 0;

  for (const segment of segments) {
    const normalizedText = normalizeSegmentText(segment.text);
    // 길이 프리픽스 프레이밍으로 세그먼트 경계를 비모호하게 만든다.
    const framedText = `${normalizedText.length}:${normalizedText}`;
    if (entries.length > 0) {
      rolling.update(PREFIX_SEPARATOR, "utf8");
      cumulativeChars += PREFIX_SEPARATOR.length;
    }
    rolling.update(framedText, "utf8");
    cumulativeChars += framedText.length;

    entries.push({
      id: segment.id,
      cumulativeChars,
      prefixHash: rolling.copy().digest("hex").slice(0, 24),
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
