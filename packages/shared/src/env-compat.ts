export type EnvSource = Record<string, string | undefined>;

export interface ResolvedPaperworkEnv {
  key: string;
  value: string | undefined;
  usedLegacy: boolean;
}

const PAPERWORK_PREFIX = "PAPERWORK_";
const PAPERCLIP_PREFIX = "PAPERCLIP_";
const TRUTHY_VALUES = new Set(["1", "true", "yes", "on"]);

/** Convert a `PAPERCLIP_*` (or already `PAPERWORK_*`) env var name to its canonical `PAPERWORK_*` key. */
export function toPaperworkEnvKey(key: string): string {
  if (key.startsWith(PAPERCLIP_PREFIX)) {
    return `${PAPERWORK_PREFIX}${key.slice(PAPERCLIP_PREFIX.length)}`;
  }
  return key;
}

/** Convert a `PAPERWORK_*` (or already `PAPERCLIP_*`) env var name to its legacy `PAPERCLIP_*` fallback key. */
export function toLegacyPaperclipEnvKey(key: string): string {
  if (key.startsWith(PAPERWORK_PREFIX)) {
    return `${PAPERCLIP_PREFIX}${key.slice(PAPERWORK_PREFIX.length)}`;
  }
  return key;
}

function isNonEmptyEnvValue(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/**
 * Resolve an env var checking `PAPERWORK_*` first, then falling back to `PAPERCLIP_*`.
 * Empty or whitespace-only values are treated as unset so blank primary overrides fall back cleanly.
 * Never embeds or logs env values (key names only).
 */
export function resolvePaperworkEnvKey(
  paperworkKey: string,
  legacyKey?: string,
  env: EnvSource = process.env,
): ResolvedPaperworkEnv {
  const primaryKey = toPaperworkEnvKey(paperworkKey);
  const fallbackKey = legacyKey ?? toLegacyPaperclipEnvKey(primaryKey);

  const primaryValue = env[primaryKey];
  if (isNonEmptyEnvValue(primaryValue)) {
    return { key: primaryKey, value: primaryValue, usedLegacy: false };
  }

  if (fallbackKey !== primaryKey) {
    const legacyValue = env[fallbackKey];
    if (isNonEmptyEnvValue(legacyValue)) {
      return { key: fallbackKey, value: legacyValue, usedLegacy: true };
    }
  }

  return { key: primaryKey, value: undefined, usedLegacy: false };
}

/** Read an env var with `PAPERWORK_*` primary and `PAPERCLIP_*` legacy fallback. */
export function readPaperworkEnv(
  paperworkKey: string,
  legacyKey?: string,
  env: EnvSource = process.env,
): string | undefined {
  return resolvePaperworkEnvKey(paperworkKey, legacyKey, env).value;
}

/** Parse a boolean env var (`1`/`true`/`yes`/`on` => `true`, other non-empty => `false`, unset => `undefined`). */
export function readPaperworkBoolEnv(
  paperworkKey: string,
  legacyKey?: string,
  env: EnvSource = process.env,
): boolean | undefined {
  const raw = readPaperworkEnv(paperworkKey, legacyKey, env);
  if (raw === undefined) return undefined;
  return TRUTHY_VALUES.has(raw.trim().toLowerCase());
}
