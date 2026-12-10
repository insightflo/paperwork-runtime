import { and, eq } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { companyMemberships, instanceUserRoles } from "@paperwork/db";
import { PERMISSION_KEYS, type PermissionKey, type PrincipalType } from "@paperwork/shared";
import { badRequest, forbidden } from "../errors.js";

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

export async function assertActorCanGrantPermissions(
  access: AccessPermissionReader,
  companyId: string,
  actor: AccessActorLike,
  requestedKeys: readonly string[],
): Promise<void> {
  const keys = validateRequestedPermissionKeys(requestedKeys);
  if (keys.length === 0) return;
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
  for (const key of keys) {
    const heldDirectly = await access.hasPermission(companyId, "user", userId, key);
    if (!heldDirectly) throw forbidden("Cannot grant permissions you do not personally hold");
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
