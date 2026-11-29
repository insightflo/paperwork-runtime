import { and, eq, inArray, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companySecrets, companySecretVersions } from "@paperclipai/db";
import type { EnvBinding, SecretProvider } from "@paperclipai/shared";
import { envBindingSchema } from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { getSecretProvider } from "../secrets/provider-registry.js";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type CanonicalEnvBinding =
  | { type: "plain"; value: string }
  | { type: "secret_ref"; secretId: string; version: number | "latest" };

type ParsedEnvEntry = { key: string; binding: CanonicalEnvBinding };
type ResolveSecretValue = (
  companyId: string,
  secretId: string,
  version: number | "latest",
) => Promise<string>;

function canonicalizeBinding(binding: EnvBinding): CanonicalEnvBinding {
  if (typeof binding === "string") {
    return { type: "plain", value: binding };
  }
  if (binding.type === "plain") {
    return { type: "plain", value: String(binding.value) };
  }
  return {
    type: "secret_ref",
    secretId: binding.secretId,
    version: binding.version ?? "latest",
  };
}

export function parseEnvBinding(key: string, rawBinding: unknown): CanonicalEnvBinding {
  if (!ENV_KEY_RE.test(key)) {
    throw unprocessable(`Invalid environment variable name: ${key}`);
  }
  const parsed = envBindingSchema.safeParse(rawBinding);
  if (!parsed.success) {
    throw unprocessable(`Invalid environment binding for key: ${key}`);
  }
  return canonicalizeBinding(parsed.data as EnvBinding);
}

function parseEnvEntries(record: Record<string, unknown>) {
  const entries: ParsedEnvEntry[] = [];
  let error: unknown = null;
  for (const [key, rawBinding] of Object.entries(record)) {
    try {
      entries.push({ key, binding: parseEnvBinding(key, rawBinding) });
    } catch (parseError) {
      error = parseError;
      break;
    }
  }
  return { entries, error };
}

function secretVersionKey(secretId: string, version: number) {
  return `${secretId}:${version}`;
}

async function resolveParsedEnvEntries(
  db: Db,
  companyId: string,
  entries: ParsedEnvEntry[],
): Promise<{ env: Record<string, string>; secretKeys: Set<string> }> {
  const secretIds = [...new Set(entries.flatMap((entry) =>
    entry.binding.type === "secret_ref" ? [entry.binding.secretId] : [],
  ))];
  const secretRows = secretIds.length > 0
    ? await db.select().from(companySecrets).where(inArray(companySecrets.id, secretIds))
    : [];
  const secretById = new Map(secretRows.map((secret) => [secret.id, secret]));

  const versionRequests = new Map<string, { secretId: string; version: number }>();
  for (const entry of entries) {
    if (entry.binding.type !== "secret_ref") continue;
    const secret = secretById.get(entry.binding.secretId);
    if (!secret || secret.companyId !== companyId) continue;
    const version = entry.binding.version === "latest" ? secret.latestVersion : entry.binding.version;
    versionRequests.set(secretVersionKey(entry.binding.secretId, version), {
      secretId: entry.binding.secretId,
      version,
    });
  }

  const versionPredicates = [...versionRequests.values()].map((request) =>
    and(
      eq(companySecretVersions.secretId, request.secretId),
      eq(companySecretVersions.version, request.version),
    ),
  );
  const versionRows = versionPredicates.length > 0
    ? await db.select().from(companySecretVersions).where(
      versionPredicates.length === 1 ? versionPredicates[0]! : or(...versionPredicates)!,
    )
    : [];
  const versionByKey = new Map(versionRows.map((row) => [
    secretVersionKey(row.secretId, row.version),
    row,
  ]));

  const env: Record<string, string> = {};
  const secretKeys = new Set<string>();
  for (const entry of entries) {
    if (entry.binding.type === "plain") {
      env[entry.key] = entry.binding.value;
      continue;
    }

    const secret = secretById.get(entry.binding.secretId);
    if (!secret) throw notFound("Secret not found");
    if (secret.companyId !== companyId) throw unprocessable("Secret must belong to same company");
    const resolvedVersion = entry.binding.version === "latest" ? secret.latestVersion : entry.binding.version;
    const versionRow = versionByKey.get(secretVersionKey(secret.id, resolvedVersion));
    if (!versionRow) throw notFound("Secret version not found");
    const provider = getSecretProvider(secret.provider as SecretProvider);
    env[entry.key] = await provider.resolveVersion({
      material: versionRow.material as Record<string, unknown>,
      externalRef: secret.externalRef,
    });
    secretKeys.add(entry.key);
  }
  return { env, secretKeys };
}

export async function resolveEnvRecordWithBatching(input: {
  db: Db;
  companyId: string;
  record: Record<string, unknown>;
  resolveSecretValue: ResolveSecretValue;
}): Promise<{ env: Record<string, string>; secretKeys: Set<string> }> {
  const { entries, error } = parseEnvEntries(input.record);
  if (error) {
    for (const entry of entries) {
      if (entry.binding.type === "secret_ref") {
        await input.resolveSecretValue(input.companyId, entry.binding.secretId, entry.binding.version);
      }
    }
    throw error;
  }
  return resolveParsedEnvEntries(input.db, input.companyId, entries);
}
