import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { companyMemberships, instanceUserRoles, principalPermissionGrants } from "@paperwork/db";
import {
  COMPANY_PERMISSION_SCOPE_KEY,
  normalizePermissionScope,
  PERMISSION_KEYS,
  type PermissionKey,
  type PrincipalType,
  type ScopedGrantDescriptor,
} from "@paperwork/shared";
import { badRequest, forbidden } from "../errors.js";
import { canManageTeamRole } from "../routes/authz.js";
import { normalizeRequestedGrants, type PermissionGrantScopeInput } from "./access-scope-resolver.js";

type AccessPermissionReader = {
  isInstanceAdmin: (userId: string | null | undefined) => Promise<boolean>;
  getMembership: (
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
  ) => Promise<{ status: string; membershipRole: string | null } | null>;
  hasPermission: (
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    permissionKey: PermissionKey,
  ) => Promise<boolean>;
  canCoverGrant?: (
    companyId: string,
    userId: string,
    permissionKey: PermissionKey,
    scopeKey: string,
  ) => Promise<boolean>;
};

export type AccessActorLike = {
  type: "board" | "agent" | "none";
  userId?: string;
  source?: "local_implicit" | "session" | "board_key" | "agent_key" | "agent_jwt" | "none";
  isInstanceAdmin?: boolean;
};

const VALID_PERMISSION_KEYS = new Set<string>(PERMISSION_KEYS);
const GRANT_ALL_ROLES = new Set(["owner", "admin"]);

function validateRequestedPermissionKeys(requestedKeys: readonly string[]): PermissionKey[] {
  const keys = Array.from(new Set(requestedKeys));
  for (const key of keys) {
    if (!VALID_PERMISSION_KEYS.has(key)) throw badRequest(`Unknown permission key: ${key}`);
  }
  return keys as PermissionKey[];
}

export function assertUsersManagePermissionsNotRequested(requestedKeys: readonly string[]): void {
  if (requestedKeys.includes("users:manage_permissions")) {
    throw forbidden("users:manage_permissions cannot be delegated through this grant path");
  }
}

export function permissionKeysFromDefaultsPayload(
  defaultsPayload: Record<string, unknown> | null | undefined,
  key: "human" | "agent",
): string[] {
  const scoped = defaultsPayload?.[key];
  if (!scoped || typeof scoped !== "object" || Array.isArray(scoped)) return [];
  const grants = (scoped as Record<string, unknown>).grants;
  if (!Array.isArray(grants)) return [];
  return grants.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const permissionKey = (item as Record<string, unknown>).permissionKey;
    return typeof permissionKey === "string" ? [permissionKey] : [];
  });
}

export function grantsFromDefaultsPayload(
  defaultsPayload: Record<string, unknown> | null | undefined,
  key: "human" | "agent",
): ScopedGrantDescriptor[] {
  const scoped = defaultsPayload?.[key];
  if (!scoped || typeof scoped !== "object" || Array.isArray(scoped)) return [];
  const grants = (scoped as Record<string, unknown>).grants;
  if (!Array.isArray(grants)) return [];
  const result: ScopedGrantDescriptor[] = [];
  for (const item of grants) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.permissionKey !== "string") continue;
    let normalized: ReturnType<typeof normalizePermissionScope>;
    try {
      normalized = normalizePermissionScope(record.scope);
    } catch {
      throw badRequest("Invalid permission grant scope");
    }
    result.push({
      permissionKey: record.permissionKey as PermissionKey,
      scope: normalized.scope,
      scopeKey: normalized.scopeKey,
    });
  }
  return result;
}

export async function assertActorCanGrantPermissions(
  access: AccessPermissionReader,
  companyId: string,
  actor: AccessActorLike,
  requested: readonly PermissionGrantScopeInput[],
): Promise<void> {
  const grants = normalizeRequestedGrants(requested);
  validateRequestedPermissionKeys(grants.map((grant) => grant.permissionKey));
  if (grants.length === 0) return;
  if (actor.source === "local_implicit" || actor.isInstanceAdmin) return;
  if (actor.type !== "board" || !actor.userId) {
    throw forbidden("Permission delegation requires an authenticated board user");
  }
  const userId = actor.userId;
  if (await access.isInstanceAdmin(userId)) return;
  const membership = await access.getMembership(companyId, "user", userId);
  if (membership?.status === "active" && GRANT_ALL_ROLES.has(membership.membershipRole ?? "")) return;
  const canManage = await access.hasPermission(companyId, "user", userId, "users:manage_permissions");
  if (!canManage) throw forbidden("Permission denied");
  for (const grant of grants) {
    const covered = access.canCoverGrant
      ? await access.canCoverGrant(companyId, userId, grant.permissionKey, grant.scopeKey)
      : grant.scopeKey === COMPANY_PERMISSION_SCOPE_KEY
        && await access.hasPermission(companyId, "user", userId, grant.permissionKey);
    if (!covered) {
      throw forbidden(`Cannot grant permissions outside the scopes you personally hold: ${grant.permissionKey}`);
    }
  }
}

export type PermissionGrantActorContext = {
  validBoardActor: boolean;
  systemPrivileged: boolean;
  grantPrivileged: boolean;
  actorRole: string | null;
  canManagePermissions: boolean;
};

async function resolvePermissionGrantActor(
  access: AccessPermissionReader,
  companyId: string,
  actor: AccessActorLike,
): Promise<PermissionGrantActorContext> {
  const systemContext = { validBoardActor: true, systemPrivileged: true, grantPrivileged: true, actorRole: null, canManagePermissions: false };
  const invalidContext = { validBoardActor: false, systemPrivileged: false, grantPrivileged: false, actorRole: null, canManagePermissions: false };
  if (actor.source === "local_implicit" || actor.isInstanceAdmin) return systemContext;
  if (actor.type !== "board" || !actor.userId) return invalidContext;
  if (await access.isInstanceAdmin(actor.userId)) return systemContext;
  const membership = await access.getMembership(companyId, "user", actor.userId);
  const actorRole = membership?.status === "active" ? membership.membershipRole : null;
  return {
    validBoardActor: true,
    systemPrivileged: false,
    grantPrivileged: GRANT_ALL_ROLES.has(actorRole ?? ""),
    actorRole,
    canManagePermissions: await access.hasPermission(companyId, "user", actor.userId, "users:manage_permissions"),
  };
}

export async function assertCanManagePermissionGrantTarget(input: {
  access: AccessPermissionReader;
  companyId: string;
  actor: AccessActorLike;
  targetCurrentRole: string | null | undefined;
  actorContext?: PermissionGrantActorContext;
}): Promise<void> {
  const context = input.actorContext
    ?? await resolvePermissionGrantActor(input.access, input.companyId, input.actor);
  if (context.systemPrivileged) return;
  if (!context.validBoardActor) throw forbidden("Insufficient role to manage this member");
  const currentRole = input.targetCurrentRole ?? "member";
  if (canManageTeamRole(context.actorRole, currentRole)) return;
  const delegatedManager = context.actorRole !== "owner" && context.actorRole !== "admin"
    && (currentRole === "member" || currentRole === "viewer")
    && context.canManagePermissions;
  if (!delegatedManager) throw forbidden("Insufficient role to manage this member");
}

export type AccessGroupReader = AccessPermissionReader & {
  getGroup: (companyId: string, groupId: string) => Promise<{ id: string } | null>;
};

export async function assertActorCanModifyGroupMembers(input: {
  db: Db;
  access: AccessGroupReader;
  companyId: string;
  actor: AccessActorLike;
  groupId: string;
  addUserIds?: string[];
  removeUserIds?: string[];
}): Promise<void> {
  const group = await input.access.getGroup(input.companyId, input.groupId);
  if (!group) return;
  const actorContext = await resolvePermissionGrantActor(input.access, input.companyId, input.actor);
  if (actorContext.grantPrivileged) return;
  const addUserIds = Array.from(new Set(input.addUserIds ?? []));
  if (addUserIds.length > 0) {
    const grantRows = await input.db
      .select({
        permissionKey: principalPermissionGrants.permissionKey,
        scope: principalPermissionGrants.scope,
        scopeKey: principalPermissionGrants.scopeKey,
      })
      .from(principalPermissionGrants)
      .where(and(
        eq(principalPermissionGrants.companyId, input.companyId),
        eq(principalPermissionGrants.principalType, "group"),
        eq(principalPermissionGrants.principalId, input.groupId),
      ));
    assertUsersManagePermissionsNotRequested(grantRows.map((row) => row.permissionKey));
    await assertActorCanGrantPermissions(input.access, input.companyId, input.actor, grantRows);
  }
  const targetUserIds = Array.from(new Set([...addUserIds, ...(input.removeUserIds ?? [])]));
  if (targetUserIds.length === 0) return;
  if (!actorContext.validBoardActor) throw forbidden("Insufficient role to manage this member");
  const targetMemberships = await input.db
    .select({ userId: companyMemberships.principalId, membershipRole: companyMemberships.membershipRole })
    .from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, input.companyId),
      eq(companyMemberships.principalType, "user"),
      inArray(companyMemberships.principalId, targetUserIds),
    ));
  const rolesByUserId = new Map(targetMemberships.map((row) => [row.userId, row.membershipRole]));
  for (const userId of targetUserIds) {
    await assertCanManagePermissionGrantTarget({
      access: input.access,
      companyId: input.companyId,
      actor: input.actor,
      targetCurrentRole: rolesByUserId.get(userId) ?? null,
      actorContext,
    });
  }
}

export type SignupStatus = "active" | "pending" | "suspended";

export function signupStatusFromMembershipCounts(input: {
  isInstanceAdmin: boolean;
  activeMemberships: number;
  suspendedMemberships: number;
}): SignupStatus {
  if (input.isInstanceAdmin || input.activeMemberships > 0) return "active";
  if (input.activeMemberships === 0 && input.suspendedMemberships > 0) return "suspended";
  return "pending";
}

export async function deriveUserAccessState(
  db: Db,
  actor: AccessActorLike,
): Promise<{
  signupStatus: SignupStatus;
  isInstanceAdmin: boolean;
  companyIds: string[];
  rolesByCompany: Record<string, string | null>;
}> {
  const userId = actor.userId ?? null;
  const roleRow = userId
    ? await db
        .select({ id: instanceUserRoles.id })
        .from(instanceUserRoles)
        .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
        .then((rows) => rows[0] ?? null)
    : null;
  const isInstanceAdmin = Boolean(actor.isInstanceAdmin || roleRow);
  const memberships = userId
    ? await db
        .select({
          companyId: companyMemberships.companyId,
          status: companyMemberships.status,
          membershipRole: companyMemberships.membershipRole,
        })
        .from(companyMemberships)
        .where(and(eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId)))
    : [];
  const active = memberships.filter((row) => row.status === "active");
  const suspended = memberships.filter((row) => row.status === "suspended");
  const signupStatus = actor.source === "local_implicit"
    ? "active"
    : signupStatusFromMembershipCounts({
        isInstanceAdmin,
        activeMemberships: active.length,
        suspendedMemberships: suspended.length,
      });
  return {
    signupStatus,
    isInstanceAdmin,
    companyIds: active.map((row) => row.companyId),
    rolesByCompany: Object.fromEntries(active.map((row) => [row.companyId, row.membershipRole])),
  };
}
