import { performance } from "node:perf_hooks";

type MemoEntry = {
  expiresAtMs: number;
  value: unknown;
};

export type RustResultMemo = {
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T): void;
  clear(): void;
};

/**
 * Bounded short-TTL memo for successful, shape-validated Rust SSOT results.
 * Keys are exact serialized wire inputs plus the resolved binary path; values are
 * cloned on write/read so callers cannot mutate a cached object into later hits.
 */
export function createRustResultMemo(options: {
  ttlMs: number;
  maxEntries?: number;
  maxKeyChars?: number;
  now?: () => number;
}): RustResultMemo {
  const maxEntries = options.maxEntries ?? 128;
  const maxKeyChars = options.maxKeyChars ?? 8 * 1024;
  const now = options.now ?? (() => performance.now());
  const entries = new Map<string, MemoEntry>();

  const pruneExpired = (atMs: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAtMs <= atMs) entries.delete(key);
    }
  };

  return {
    get<T>(key: string): T | undefined {
      if (key.length > maxKeyChars) return undefined;
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      const atMs = now();
      if (entry.expiresAtMs <= atMs) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, entry);
      return structuredClone(entry.value) as T;
    },

    set<T>(key: string, value: T): void {
      if (key.length > maxKeyChars) return;
      const atMs = now();
      pruneExpired(atMs);
      entries.delete(key);
      entries.set(key, {
        expiresAtMs: atMs + options.ttlMs,
        value: structuredClone(value),
      });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },

    clear(): void {
      entries.clear();
    },
  };
}

/** NUL-separated memo key. Binary paths cannot contain NUL and JSON escapes NUL in strings. */
export function rustMemoKey(
  bin: string,
  subcommand: string,
  serializedPayload: string,
  extraKey = "",
): string {
  return [bin, subcommand, extraKey, serializedPayload].join("\0");
}
