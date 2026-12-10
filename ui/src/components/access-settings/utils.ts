import { toPermissionScopeKey, type PermissionKey, type PermissionScope } from "@paperwork/shared";
import type { AccessGrantInput, CompanyAccessMember, PermissionGroup, PermissionGroupDetail } from "../../api/access";

export type GrantLike = {
  permissionKey: PermissionKey;
  scope?: PermissionScope | null;
  scopeKey?: string;
};

export type ScopeOptionItem = { id: string; name: string };

export const PERMISSION_LABELS: Record<PermissionKey, string> = {
  "agents:create": "Create agents",
  "users:invite": "Invite users",
  "users:manage_permissions": "Manage permissions",
  "tasks:assign": "Assign tasks",
  "tasks:assign_scope": "Assign scoped tasks",
  "joins:approve": "Approve joins",
};

export const PERMISSION_DESCRIPTIONS: Record<PermissionKey, string> = {
  "agents:create": "Can create or hire agents in this company.",
  "users:invite": "Can create human or agent invites.",
  "users:manage_permissions": "Can change user and group access grants.",
  "tasks:assign": "Can assign tasks to agents.",
  "tasks:assign_scope": "Can assign tasks with scoped routing controls.",
  "joins:approve": "Can approve pending join requests.",
};

export function getErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

export function canonicalizeScope(scope: PermissionScope | null | undefined): PermissionScope | null {
  if (!scope || scope.kind === "company") return null;
  if (scope.kind === "project") return { kind: "project", projectId: scope.projectId };
  return { kind: "agent_subtree", rootAgentId: scope.rootAgentId };
}

export function grantScopeKey(grant: Pick<GrantLike, "scope" | "scopeKey">): string {
  return grant.scope ? toPermissionScopeKey(grant.scope) : (grant.scopeKey ?? toPermissionScopeKey(null));
}

export function formatScopeBadge(
  scope: PermissionScope | null | undefined,
  opts?: { projects?: readonly ScopeOptionItem[]; agents?: readonly ScopeOptionItem[] },
): string {
  if (!scope || scope.kind === "company") return "회사 전체";
  if (scope.kind === "project") {
    const name = opts?.projects?.find((item) => item.id === scope.projectId)?.name ?? shortId(scope.projectId);
    return `프로젝트: ${name}`;
  }
  const name = opts?.agents?.find((item) => item.id === scope.rootAgentId)?.name ?? shortId(scope.rootAgentId);
  return `하위 트리: ${name}`;
}

export function hasGrant(grants: readonly GrantLike[] | undefined, permissionKey: PermissionKey) {
  return !!grants?.some((grant) => grant.permissionKey === permissionKey);
}

export function serializeGrantsForUpdate(grants: readonly GrantLike[] | undefined): AccessGrantInput[] {
  const seen = new Set<string>();
  const result: AccessGrantInput[] = [];
  for (const grant of grants ?? []) {
    const scope = canonicalizeScope(grant.scope);
    const scopeKey = grant.scope ? toPermissionScopeKey(scope) : (grant.scopeKey ?? toPermissionScopeKey(scope));
    const dedupeKey = `${grant.permissionKey}\u0000${scopeKey}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push({ permissionKey: grant.permissionKey, scope });
  }
  return result;
}

export function toggleGrant(
  grants: readonly GrantLike[] | undefined,
  permissionKey: PermissionKey,
  checked: boolean,
): AccessGrantInput[] {
  const preserved = serializeGrantsForUpdate(grants);
  if (checked) {
    return hasGrant(preserved, permissionKey) ? preserved : [...preserved, { permissionKey, scope: null }];
  }
  return preserved.filter((grant) => grant.permissionKey !== permissionKey);
}

export function addScopedGrant(
  grants: readonly GrantLike[] | undefined,
  permissionKey: PermissionKey,
  scope: PermissionScope | null,
): AccessGrantInput[] {
  return serializeGrantsForUpdate([...(grants ?? []), { permissionKey, scope: canonicalizeScope(scope) }]);
}

export function removeScopedGrant(
  grants: readonly GrantLike[] | undefined,
  permissionKey: PermissionKey,
  scopeKey: string,
): AccessGrantInput[] {
  return serializeGrantsForUpdate(
    (grants ?? []).filter((grant) => !(grant.permissionKey === permissionKey && grantScopeKey(grant) === scopeKey)),
  );
}

export function updateGrantScope(
  grants: readonly GrantLike[] | undefined,
  permissionKey: PermissionKey,
  prevScopeKey: string,
  nextScope: PermissionScope | null,
): AccessGrantInput[] {
  let replaced = false;
  const normalized = canonicalizeScope(nextScope);
  const updated = (grants ?? []).map((grant) => {
    if (!replaced && grant.permissionKey === permissionKey && grantScopeKey(grant) === prevScopeKey) {
      replaced = true;
      return { permissionKey, scope: normalized };
    }
    return grant;
  });
  return serializeGrantsForUpdate(updated);
}

export function collectInheritedPermissionKeys(
  userMembers: readonly CompanyAccessMember[],
  groupById: ReadonlyMap<string, PermissionGroup>,
  groupIds: readonly string[],
  groupDetails: readonly (PermissionGroupDetail | undefined)[],
): Map<string, Set<string>> {
  const grantsByGroup = new Map<string, Set<string>>();
  groupIds.forEach((groupId, index) => {
    const detail = groupDetails[index];
    if (detail) grantsByGroup.set(groupId, new Set(detail.grants.map((g) => g.permissionKey).filter(Boolean)));
  });
  const map = new Map<string, Set<string>>();
  for (const member of userMembers) {
    const keys = new Set<string>();
    for (const membership of member.groupMemberships) {
      if (membership.status !== "active" || groupById.get(membership.groupId)?.status !== "active") continue;
      for (const key of grantsByGroup.get(membership.groupId) ?? []) keys.add(key);
    }
    map.set(member.id, keys);
  }
  return map;
}

export function memberDisplayName(member: CompanyAccessMember) {
  return member.user?.name || member.user?.email || shortId(member.principalId);
}

export function shortId(value: string) {
  return value.length <= 12 ? value : `${value.slice(0, 8)}...`;
}
