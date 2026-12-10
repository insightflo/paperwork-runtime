import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { permissionGroupMembers, permissionGroups, principalPermissionGrants } from "@paperwork/db";
import {
  COMPANY_PERMISSION_SCOPE_KEY,
  normalizePermissionScope,
  parsePermissionScopeKey,
  type PermissionKey,
  type PermissionScope,
  type PrincipalType,
} from "@paperwork/shared";
import { badRequest } from "../errors.js";

export interface PermissionScopeTarget {
  projectId?: string | null;
  agentId?: string | null;
}

function rowsFromExecute(result: unknown): Array<{ id: string }> {
  if (Array.isArray(result)) return result as Array<{ id: string }>;
  if (result && typeof result === "object") {
    const rows = (result as { rows?: unknown }).rows;
    if (Array.isArray(rows)) return rows as Array<{ id: string }>;
  }
  return [];
}

export type PermissionGrantScopeInput = string | {
  permissionKey?: unknown;
  scope?: unknown;
  scopeKey?: unknown;
};

type NormalizedRequestedGrant = { permissionKey: PermissionKey; scopeKey: string };

function normalizeRequestedGrant(entry: PermissionGrantScopeInput): NormalizedRequestedGrant {
  if (typeof entry === "string") {
    return { permissionKey: entry as PermissionKey, scopeKey: COMPANY_PERMISSION_SCOPE_KEY };
  }
  let normalizedScopeKey: string | null = null;
  if (entry.scope !== undefined || typeof entry.scopeKey !== "string" || entry.scopeKey.length === 0) {
    try {
      normalizedScopeKey = normalizePermissionScope(entry.scope).scopeKey;
    } catch {
      throw badRequest("Invalid permission grant scope");
    }
  }
  if (typeof entry.scopeKey === "string" && entry.scopeKey.length > 0) {
    if (normalizedScopeKey && normalizedScopeKey !== entry.scopeKey) {
      throw badRequest("Invalid permission grant scope");
    }
    normalizedScopeKey = entry.scopeKey;
  }
  return {
    permissionKey: (typeof entry.permissionKey === "string" ? entry.permissionKey : "") as PermissionKey,
    scopeKey: normalizedScopeKey ?? COMPANY_PERMISSION_SCOPE_KEY,
  };
}

export function normalizeRequestedGrants(
  requested: readonly PermissionGrantScopeInput[],
): NormalizedRequestedGrant[] {
  const seen = new Set<string>();
  const normalized: NormalizedRequestedGrant[] = [];
  for (const entry of requested) {
    const grant = normalizeRequestedGrant(entry);
    const dedupeKey = `${grant.permissionKey}::${grant.scopeKey}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push(grant);
  }
  return normalized;
}

export async function resolveAgentSubtree(
  db: Db,
  companyId: string,
  rootAgentId: string,
): Promise<Set<string>> {
  const result = await db.execute(sql`
    WITH RECURSIVE tree AS (
      SELECT id, ARRAY[id] AS path, 0 AS depth
      FROM agents
      WHERE company_id = ${companyId} AND id = ${rootAgentId}
      UNION ALL
      SELECT a.id, tree.path || a.id, tree.depth + 1
      FROM agents a
      JOIN tree ON a.reports_to = tree.id
      WHERE a.company_id = ${companyId}
        AND NOT (a.id = ANY(tree.path))
        AND tree.depth < 32
    )
    SELECT id FROM tree
  `);
  return new Set(rowsFromExecute(result).map((row) => row.id));
}

export async function isAgentInSubtree(
  db: Db,
  companyId: string,
  rootAgentId: string,
  targetAgentId: string,
): Promise<boolean> {
  return (await resolveAgentSubtree(db, companyId, rootAgentId)).has(targetAgentId);
}

export function extractNormalizedGrants(
  grants: readonly { permissionKey: PermissionKey; scope?: unknown }[],
): Array<{ permissionKey: PermissionKey; scope: PermissionScope | null; scopeKey: string }> {
  const seen = new Set<string>();
  return grants.map((grant) => {
    let normalized: { scope: PermissionScope | null; scopeKey: string };
    try {
      normalized = normalizePermissionScope(grant.scope);
    } catch {
      throw badRequest("Invalid permission grant scope");
    }
    const dedupeKey = `${grant.permissionKey}::${normalized.scopeKey}`;
    if (seen.has(dedupeKey)) {
      throw badRequest(`Duplicate permission grant for ${grant.permissionKey} (${normalized.scopeKey})`);
    }
    seen.add(dedupeKey);
    return { permissionKey: grant.permissionKey, ...normalized };
  });
}

export async function hasPrincipalCompanyGrant(
  db: Db,
  companyId: string,
  principalType: PrincipalType,
  principalId: string,
  permissionKey: PermissionKey,
): Promise<boolean> {
  const grant = await db
    .select({ id: principalPermissionGrants.id })
    .from(principalPermissionGrants)
    .where(and(
      eq(principalPermissionGrants.companyId, companyId),
      eq(principalPermissionGrants.principalType, principalType),
      eq(principalPermissionGrants.principalId, principalId),
      eq(principalPermissionGrants.permissionKey, permissionKey),
      eq(principalPermissionGrants.scopeKey, COMPANY_PERMISSION_SCOPE_KEY),
    ))
    .then((rows) => rows[0] ?? null);
  return Boolean(grant);
}

export async function hasInheritedGroupCompanyGrant(
  db: Db,
  companyId: string,
  userId: string,
  permissionKey: PermissionKey,
): Promise<boolean> {
  if (permissionKey === "users:manage_permissions") return false;
  const row = await db
    .select({ id: principalPermissionGrants.id })
    .from(principalPermissionGrants)
    .innerJoin(
      permissionGroupMembers,
      and(
        eq(permissionGroupMembers.companyId, principalPermissionGrants.companyId),
        sql`${permissionGroupMembers.groupId}::text = ${principalPermissionGrants.principalId}`,
        eq(permissionGroupMembers.userId, userId),
        eq(permissionGroupMembers.status, "active"),
      ),
    )
    .innerJoin(
      permissionGroups,
      and(
        sql`${permissionGroups.id}::text = ${principalPermissionGrants.principalId}`,
        eq(permissionGroups.companyId, principalPermissionGrants.companyId),
        eq(permissionGroups.status, "active"),
      ),
    )
    .where(and(
      eq(principalPermissionGrants.companyId, companyId),
      eq(principalPermissionGrants.principalType, "group"),
      eq(principalPermissionGrants.permissionKey, permissionKey),
      eq(principalPermissionGrants.scopeKey, COMPANY_PERMISSION_SCOPE_KEY),
    ))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return Boolean(row);
}

export async function listEffectiveScopeKeys(
  db: Db,
  companyId: string,
  principalType: PrincipalType,
  principalId: string,
  permissionKey: PermissionKey,
): Promise<string[]> {
  const directRows = await db
    .select({ scopeKey: principalPermissionGrants.scopeKey })
    .from(principalPermissionGrants)
    .where(and(
      eq(principalPermissionGrants.companyId, companyId),
      eq(principalPermissionGrants.principalType, principalType),
      eq(principalPermissionGrants.principalId, principalId),
      eq(principalPermissionGrants.permissionKey, permissionKey),
    ));
  const keys = new Set(directRows.map((row) => row.scopeKey));
  if (principalType !== "user" || permissionKey === "users:manage_permissions") return Array.from(keys);

  const groupRows = await db
    .select({ scopeKey: principalPermissionGrants.scopeKey })
    .from(principalPermissionGrants)
    .innerJoin(
      permissionGroupMembers,
      and(
        eq(permissionGroupMembers.companyId, principalPermissionGrants.companyId),
        sql`${permissionGroupMembers.groupId}::text = ${principalPermissionGrants.principalId}`,
        eq(permissionGroupMembers.userId, principalId),
        eq(permissionGroupMembers.status, "active"),
      ),
    )
    .innerJoin(
      permissionGroups,
      and(
        sql`${permissionGroups.id}::text = ${principalPermissionGrants.principalId}`,
        eq(permissionGroups.companyId, principalPermissionGrants.companyId),
        eq(permissionGroups.status, "active"),
      ),
    )
    .where(and(
      eq(principalPermissionGrants.companyId, companyId),
      eq(principalPermissionGrants.principalType, "group"),
      eq(principalPermissionGrants.permissionKey, permissionKey),
    ));
  for (const row of groupRows) keys.add(row.scopeKey);
  return Array.from(keys);
}

export async function doesHeldScopesCoverTarget(
  db: Db,
  companyId: string,
  heldScopeKeys: readonly string[],
  target?: PermissionScopeTarget | null,
): Promise<boolean> {
  if (heldScopeKeys.includes(COMPANY_PERMISSION_SCOPE_KEY)) return true;
  if (!target) return false;
  if (target.projectId && heldScopeKeys.includes(`project:${target.projectId.toLowerCase()}`)) return true;
  if (target.agentId) {
    for (const scopeKey of heldScopeKeys) {
      if (!scopeKey.startsWith("agent_subtree:")) continue;
      const rootId = scopeKey.slice("agent_subtree:".length);
      if (await isAgentInSubtree(db, companyId, rootId, target.agentId)) return true;
    }
  }
  return false;
}

export async function canActorCoverRequestedGrant(
  db: Db,
  companyId: string,
  actorUserId: string,
  permissionKey: PermissionKey,
  requestedScopeKey: string,
): Promise<boolean> {
  if (parsePermissionScopeKey(requestedScopeKey) === "invalid") return false;
  const heldScopeKeys = await listEffectiveScopeKeys(db, companyId, "user", actorUserId, permissionKey);
  if (heldScopeKeys.includes(COMPANY_PERMISSION_SCOPE_KEY)) return true;
  if (requestedScopeKey === COMPANY_PERMISSION_SCOPE_KEY) return false;
  if (requestedScopeKey.startsWith("project:")) return heldScopeKeys.includes(requestedScopeKey);
  if (!requestedScopeKey.startsWith("agent_subtree:")) return false;
  const requestedRoot = requestedScopeKey.slice("agent_subtree:".length);
  for (const heldScopeKey of heldScopeKeys) {
    if (!heldScopeKey.startsWith("agent_subtree:")) continue;
    const actorRoot = heldScopeKey.slice("agent_subtree:".length);
    if (await isAgentInSubtree(db, companyId, actorRoot, requestedRoot)) return true;
  }
  return false;
}
