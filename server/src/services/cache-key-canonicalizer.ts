import { createHash } from "node:crypto";

export interface CanonicalCacheKeyResult {
  canonicalJson: string;
  sha256: string;
  key: string;
}

function compareObjectKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unsupportedJsonValue(): never {
  throw new TypeError("cache_key_canonicalizer_not_json_compatible");
}

function canonicalizeArrayEntry(value: unknown, activeObjects: Set<object>): string {
  return value === undefined ? "null" : canonicalizeValue(value, activeObjects);
}

function canonicalizeObjectEntries(value: Record<string, unknown>, activeObjects: Set<object>): string {
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([leftKey], [rightKey]) => compareObjectKeys(leftKey, rightKey))
    .map(([entryKey, entryValue]) => `${JSON.stringify(entryKey)}:${canonicalizeValue(entryValue, activeObjects)}`);
  return `{${entries.join(",")}}`;
}

function canonicalizeObject(value: object, activeObjects: Set<object>): string {
  if (activeObjects.has(value)) unsupportedJsonValue();
  activeObjects.add(value);
  try {
    if (Array.isArray(value)) {
      const arrayValue: readonly unknown[] = value;
      const entries = Array.from({ length: arrayValue.length }, (_, index) => (
        canonicalizeArrayEntry(arrayValue[index], activeObjects)
      ));
      return `[${entries.join(",")}]`;
    }
    if (!isPlainObject(value)) unsupportedJsonValue();
    return canonicalizeObjectEntries(value, activeObjects);
  } finally {
    activeObjects.delete(value);
  }
}

function canonicalizeValue(value: unknown, activeObjects: Set<object>): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === "object") return canonicalizeObject(value, activeObjects);
  return unsupportedJsonValue();
}

export function canonicalizeJsonValue(value: unknown): string {
  return canonicalizeValue(value, new Set<object>());
}

function normalizeKeyPart(value: string, fallback: string): string {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

export function buildCanonicalCacheKey(
  namespace: string,
  payload: unknown,
  version = "v1",
): CanonicalCacheKeyResult {
  const normalizedNamespace = normalizeKeyPart(namespace, "default");
  const normalizedVersion = normalizeKeyPart(version, "v1");
  const canonicalJson = canonicalizeJsonValue(payload);
  const sha256 = createHash("sha256")
    .update(JSON.stringify([normalizedNamespace, normalizedVersion, canonicalJson]), "utf8")
    .digest("hex");
  return {
    canonicalJson,
    sha256,
    key: `${normalizedNamespace}:${normalizedVersion}:${sha256.slice(0, 32)}`,
  };
}
