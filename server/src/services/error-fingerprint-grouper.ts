import { createHash } from "node:crypto";

export interface ErrorOccurrence {
  id: string;
  message: string;
  timestampMs: number;
}

export interface ErrorFingerprintGroup {
  fingerprint: string;
  normalizedMessage: string;
  count: number;
  sampleIds: string[];
  firstSeenMs: number;
  lastSeenMs: number;
}

export function normalizeErrorMessage(message: string): string {
  return message
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?/g, "<ts>")
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(/\b\d+\b/g, "<num>");
}

function fingerprintNormalizedMessage(normalizedMessage: string): string {
  return createHash("sha256").update(normalizedMessage, "utf8").digest("hex").slice(0, 16);
}

export function groupErrorOccurrences(
  occurrences: readonly ErrorOccurrence[],
  maxSampleIds = 3,
): ErrorFingerprintGroup[] {
  const sampleLimit = Math.max(1, Math.floor(maxSampleIds));
  const groups = new Map<string, ErrorFingerprintGroup>();
  const chronologicalOccurrences = [...occurrences].sort((left, right) => left.timestampMs - right.timestampMs);

  for (const occurrence of chronologicalOccurrences) {
    const normalizedMessage = normalizeErrorMessage(occurrence.message);
    const fingerprint = fingerprintNormalizedMessage(normalizedMessage);
    const existing = groups.get(fingerprint);

    if (!existing) {
      groups.set(fingerprint, {
        fingerprint,
        normalizedMessage,
        count: 1,
        sampleIds: [occurrence.id],
        firstSeenMs: occurrence.timestampMs,
        lastSeenMs: occurrence.timestampMs,
      });
      continue;
    }

    existing.count += 1;
    existing.firstSeenMs = Math.min(existing.firstSeenMs, occurrence.timestampMs);
    existing.lastSeenMs = Math.max(existing.lastSeenMs, occurrence.timestampMs);
    if (existing.sampleIds.length < sampleLimit) {
      existing.sampleIds.push(occurrence.id);
    }
  }

  return [...groups.values()].sort((left, right) => {
    if (left.count !== right.count) return right.count - left.count;
    if (left.lastSeenMs !== right.lastSeenMs) return right.lastSeenMs - left.lastSeenMs;
    if (left.fingerprint < right.fingerprint) return -1;
    if (left.fingerprint > right.fingerprint) return 1;
    return 0;
  });
}
