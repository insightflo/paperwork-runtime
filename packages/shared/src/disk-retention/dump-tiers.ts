export type DbDumpTier = "daily" | "pre-migration" | "pre-cutover" | "rollback" | "manual";

export const DB_DUMP_TIERS: readonly DbDumpTier[] = ["daily", "pre-migration", "pre-cutover", "rollback", "manual"] as const;

export const PROTECTED_DB_DUMP_TIERS: ReadonlySet<DbDumpTier> = new Set<DbDumpTier>([
  "pre-migration",
  "pre-cutover",
  "rollback",
  "manual",
]);

export interface DbDumpMetaManifest {
  schemaVersion: 1;
  tier: DbDumpTier;
  createdAt: string;
  protected: boolean;
  source?: string;
}

export const PRIMARY_DUMP_SUFFIXES = [".sql.gz", ".dump.gz", ".pgdump.gz", ".sql", ".dump", ".pgdump"] as const;

export const SIDECAR_DUMP_SUFFIXES = [
  ".company-skills.tar.gz",
  ".storage.tar.gz",
  ".manifest.json",
  ".master.key",
  ".sha256sum",
  ".meta.json",
  ".sha256",
  ".log",
] as const;

const PROTECTED_FILENAME_TAG_RE = /(?:^|[-_.])(pre[-_]?cutover|pre[-_]?migration|rollback)(?:$|[-_.])/i;
const MANUAL_FILENAME_TAG_RE = /(?:^|[-_.])manual(?:$|[-_.])/i;

export function isProtectedDumpTier(tier: DbDumpTier): boolean {
  return PROTECTED_DB_DUMP_TIERS.has(tier);
}

export function parseDumpBundleFilename(
  filename: string,
): { role: "primary" | "sidecar"; stem: string; suffix: string } | null {
  const lower = filename.toLowerCase();
  if (!lower || lower.endsWith(".partial")) return null;
  for (const suffix of PRIMARY_DUMP_SUFFIXES) {
    if (lower.endsWith(suffix) && filename.length > suffix.length) {
      return { role: "primary", stem: filename.slice(0, -suffix.length), suffix };
    }
  }
  for (const suffix of SIDECAR_DUMP_SUFFIXES) {
    if (lower.endsWith(suffix) && filename.length > suffix.length) {
      return { role: "sidecar", stem: filename.slice(0, -suffix.length), suffix };
    }
  }
  return null;
}

export interface DumpBundleGroup<T extends { name: string }> {
  stem: string;
  primary: T | null;
  sidecars: T[];
  metaEntry: T | null;
}

export function groupDumpBundleFiles<T extends { name: string }>(entries: readonly T[]): DumpBundleGroup<T>[] {
  const groups = new Map<string, DumpBundleGroup<T>>();
  for (const entry of entries) {
    const parsed = parseDumpBundleFilename(entry.name);
    if (!parsed) continue;
    let group = groups.get(parsed.stem);
    if (!group) {
      group = { stem: parsed.stem, primary: null, sidecars: [], metaEntry: null };
      groups.set(parsed.stem, group);
    }
    if (parsed.role === "primary") {
      group.primary = entry;
    } else {
      group.sidecars.push(entry);
      if (parsed.suffix === ".meta.json") {
        group.metaEntry = entry;
      }
    }
  }
  return [...groups.values()];
}

export function parseDumpTierFromFilename(filename: string): DbDumpTier | null {
  const match = PROTECTED_FILENAME_TAG_RE.exec(filename);
  if (match?.[1]) {
    const normalized = match[1].toLowerCase().replace(/_/g, "-");
    if (normalized === "precutover" || normalized === "pre-cutover") return "pre-cutover";
    if (normalized === "premigration" || normalized === "pre-migration") return "pre-migration";
    return "rollback";
  }
  if (MANUAL_FILENAME_TAG_RE.test(filename)) return "manual";
  return null;
}

export type ParseDumpMetaResult =
  | { ok: true; manifest: DbDumpMetaManifest; protected: boolean }
  | { ok: false; protected: true; reason: string };

export function parseDumpMetaManifest(rawJson: string): ParseDumpMetaResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, protected: true, reason: "meta_json_parse_error" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, protected: true, reason: "meta_json_not_object" };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.schemaVersion !== 1) {
    return { ok: false, protected: true, reason: "meta_invalid_schema_version" };
  }
  if (typeof rec.tier !== "string" || !DB_DUMP_TIERS.includes(rec.tier as DbDumpTier)) {
    return { ok: false, protected: true, reason: "meta_invalid_tier" };
  }
  if (typeof rec.createdAt !== "string" || rec.createdAt.trim().length === 0) {
    return { ok: false, protected: true, reason: "meta_invalid_created_at" };
  }
  if (typeof rec.protected !== "boolean") {
    return { ok: false, protected: true, reason: "meta_invalid_protected_flag" };
  }
  if (rec.source !== undefined && typeof rec.source !== "string") {
    return { ok: false, protected: true, reason: "meta_invalid_source" };
  }
  const tier = rec.tier as DbDumpTier;
  const manifest: DbDumpMetaManifest = {
    schemaVersion: 1,
    tier,
    createdAt: rec.createdAt,
    protected: rec.protected,
    ...(rec.source !== undefined ? { source: rec.source } : {}),
  };
  return {
    ok: true,
    manifest,
    protected: manifest.protected || isProtectedDumpTier(tier),
  };
}

export function classifyDumpBundleTier(input: {
  filename: string;
  rawMetaJson?: string | null;
  metaReadError?: boolean;
}): { tier: DbDumpTier; protected: boolean; reason: string } {
  const filenameTier = parseDumpTierFromFilename(input.filename);
  if (filenameTier && filenameTier !== "manual") {
    return { tier: filenameTier, protected: true, reason: `filename_protected_${filenameTier}` };
  }
  if (input.metaReadError) {
    return { tier: filenameTier ?? "manual", protected: true, reason: "meta_unreadable" };
  }
  if (input.rawMetaJson !== undefined && input.rawMetaJson !== null) {
    const metaResult = parseDumpMetaManifest(input.rawMetaJson);
    if (!metaResult.ok) {
      return { tier: filenameTier ?? "manual", protected: true, reason: metaResult.reason };
    }
    return {
      tier: metaResult.manifest.tier,
      protected: metaResult.protected,
      reason: metaResult.protected ? `meta_protected_${metaResult.manifest.tier}` : "meta_daily",
    };
  }
  if (filenameTier === "manual") {
    return { tier: "manual", protected: true, reason: "filename_manual" };
  }
  return { tier: "daily", protected: false, reason: "default_daily" };
}

export function buildDumpMetaFilename(primaryOrStem: string): string {
  const parsed = parseDumpBundleFilename(primaryOrStem);
  const stem = parsed ? parsed.stem : primaryOrStem;
  return `${stem}.meta.json`;
}
