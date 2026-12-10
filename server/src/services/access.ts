import { and, asc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { createAccessGroupReaders } from "./access-group-readers.js";
import {
  authUsers,
  companyMemberships,
  instanceUserRoles,
  permissionGroupMembers,
  permissionGroups,
  principalPermissionGrants,
} from "@paperwork/db";
import type { PermissionKey, PrincipalType } from "@paperwork/shared";
import { conflict } from "../errors.js";
import {
  removeCompanyMemberWithOwnerLock,
  roleSatisfiesPermissionKey,
  updateCompanyMemberWithOwnerLock,
} from "./access-membership-guards.js";
import {
  canActorCoverRequestedGrant,
  doesHeldScopesCoverTarget,
  extractNormalizedGrants,
  hasInheritedGroupCompanyGrant,
  hasPrincipalCompanyGrant,
  listEffectiveScopeKeys,
  type PermissionScopeTarget,
} from "./access-scope-resolver.js";

type MembershipRow = typeof companyMemberships.$inferSelect;
const ACCESS_INSERT_BATCH_SIZE = 500;
type GrantInput = {
  permissionKey: PermissionKey;
  scope?: Record<string, unknown> | null;
};

export function accessService(db: Db) {
  async function isInstanceAdmin(userId: string | null | undefined): Promise<boolean> {
    if (!userId) return false;
    const row = await db
      .select({ id: instanceUserRoles.id })
      .from(instanceUserRoles)
      .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
      .then((rows) => rows[0] ?? null);
    return Boolean(row);
  }

  async function getMembership(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
  ): Promise<MembershipRow | null> {
    return db
      .select()
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, principalType),
          eq(companyMemberships.principalId, principalId),
        ),
      )
      .then((rows) => rows[0] ?? null);
  }

  // Checks grant row existence only (no membership check). hasPermission/canUser compose this.
  async function hasPrincipalGrant(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    permissionKey: PermissionKey,
  ): Promise<boolean> {
    return hasPrincipalCompanyGrant(db, companyId, principalType, principalId, permissionKey);
  }

  async function hasPermission(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    permissionKey: PermissionKey,
  ): Promise<boolean> {
    const membership = await getMembership(companyId, principalType, principalId);
    if (!membership || membership.status !== "active") return false;
    return hasPrincipalGrant(companyId, principalType, principalId, permissionKey);
  }

  // Returns true if any active group the user belongs to (same company) holds an active grant.
  // groupId is uuid while principalId is text, so cast uuid columns to text in the join.
  // cross-company guard: grant/member/group all share companyId; suspended groups/members excluded.
  async function hasInheritedGroupGrant(
    companyId: string,
    userId: string,
    permissionKey: PermissionKey,
  ): Promise<boolean> {
    return hasInheritedGroupCompanyGrant(db, companyId, userId, permissionKey);
  }

  async function canUser(
    companyId: string,
    userId: string | null | undefined,
    permissionKey: PermissionKey,
  ): Promise<boolean> {
    if (!userId) return false;
    if (await isInstanceAdmin(userId)) return true;
    // rule 3: user must hold an active company membership; this also gates group inheritance.
    const membership = await getMembership(companyId, "user", userId);
    if (!membership || membership.status !== "active") return false;
    if (roleSatisfiesPermissionKey(membership.membershipRole, permissionKey)) return true;
    const directGrant = await hasPrincipalGrant(companyId, "user", userId, permissionKey);
    if (permissionKey === "users:manage_permissions") return directGrant;
    // direct user grant OR inherited active-group grant (group inheritance never confers users:manage_permissions).
    return directGrant || hasInheritedGroupGrant(companyId, userId, permissionKey);
  }

  async function canUserInScope(
    companyId: string,
    userId: string | null | undefined,
    permissionKey: PermissionKey,
    target?: PermissionScopeTarget | null,
  ): Promise<boolean> {
    if (!userId) return false;
    if (await isInstanceAdmin(userId)) return true;
    const membership = await getMembership(companyId, "user", userId);
    if (!membership || membership.status !== "active") return false;
    if (roleSatisfiesPermissionKey(membership.membershipRole, permissionKey)) return true;
    const heldScopeKeys = await listEffectiveScopeKeys(db, companyId, "user", userId, permissionKey);
    return doesHeldScopesCoverTarget(db, companyId, heldScopeKeys, target);
  }

  async function hasPermissionInScope(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    permissionKey: PermissionKey,
    target?: PermissionScopeTarget | null,
  ): Promise<boolean> {
    const membership = await getMembership(companyId, principalType, principalId);
    if (!membership || membership.status !== "active") return false;
    const heldScopeKeys = await listEffectiveScopeKeys(db, companyId, principalType, principalId, permissionKey);
    return doesHeldScopesCoverTarget(db, companyId, heldScopeKeys, target);
  }

  async function canCoverGrant(
    companyId: string,
    userId: string,
    permissionKey: PermissionKey,
    scopeKey: string,
  ): Promise<boolean> {
    return canActorCoverRequestedGrant(db, companyId, userId, permissionKey, scopeKey);
  }

  async function listMembers(companyId: string) {
    return db
      .select({
        id: companyMemberships.id,
        companyId: companyMemberships.companyId,
        principalType: companyMemberships.principalType,
        principalId: companyMemberships.principalId,
        status: companyMemberships.status,
        membershipRole: companyMemberships.membershipRole,
        createdAt: companyMemberships.createdAt,
        updatedAt: companyMemberships.updatedAt,
        user: {
          id: authUsers.id,
          name: authUsers.name,
          email: authUsers.email,
        },
      })
      .from(companyMemberships)
      .leftJoin(
        authUsers,
        and(
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, authUsers.id),
        ),
      )
      .where(eq(companyMemberships.companyId, companyId))
      .orderBy(sql`${companyMemberships.createdAt} desc`);
  }

  async function listActiveUserMemberships(companyId: string) {
    return db
      .select()
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.status, "active"),
        ),
      )
      .orderBy(sql`${companyMemberships.createdAt} asc`);
  }

  async function searchAvailableUsers(companyId: string, query: string, limit: number, exactEmailOnly = false) {
    const trimmed = query.trim();
    if (exactEmailOnly && !trimmed) return [];
    const normalizedEmail = trimmed.toLowerCase();
    const pattern = `%${trimmed}%`;
    const activeMembershipExists = sql`not exists (
      select 1 from company_memberships active_membership
      where active_membership.company_id = ${companyId}
        and active_membership.principal_type = 'user'
        and active_membership.principal_id = ${authUsers.id}
        and active_membership.status = 'active'
    )`;
    const queryMatches = exactEmailOnly
      ? sql`lower(${authUsers.email}) = ${normalizedEmail}`
      : or(ilike(authUsers.name, pattern), ilike(authUsers.email, pattern), eq(authUsers.id, trimmed));
    return db
      .select({ id: authUsers.id, name: authUsers.name, email: authUsers.email })
      .from(authUsers)
      .where(and(activeMembershipExists, trimmed ? queryMatches : undefined))
      .orderBy(asc(authUsers.name), asc(authUsers.email))
      .limit(limit);
  }

  async function addUserMember(companyId: string, userId: string) {
    const user = await db
      .select({ id: authUsers.id })
      .from(authUsers)
      .where(eq(authUsers.id, userId))
      .then((rows) => rows[0] ?? null);
    if (!user) return null;
    const inserted = await db
      .insert(companyMemberships)
      .values({
        companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: "member",
      })
      .onConflictDoNothing({
        target: [
          companyMemberships.companyId,
          companyMemberships.principalType,
          companyMemberships.principalId,
        ],
      })
      .returning()
      .then((rows) => rows[0] ?? null);
    if (inserted) return { membership: inserted, change: "created" as const };

    const reactivated = await db
      .update(companyMemberships)
      .set({ status: "active", updatedAt: new Date() })
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        ne(companyMemberships.status, "active"),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    if (reactivated) return { membership: reactivated, change: "reactivated" as const };

    const existing = await getMembership(companyId, "user", userId);
    return existing ? { membership: existing, change: "unchanged" as const } : null;
  }

  async function getMemberById(companyId: string, memberId: string): Promise<MembershipRow | null> {
    return db
      .select()
      .from(companyMemberships)
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
      .then((rows) => rows[0] ?? null);
  }

  function updateCompanyMember(
    companyId: string,
    memberId: string,
    patch: { membershipRole?: string; status?: "pending" | "active" | "suspended" },
  ): Promise<MembershipRow | null> {
    return updateCompanyMemberWithOwnerLock(db, companyId, memberId, patch);
  }

  function removeCompanyMember(companyId: string, memberId: string): Promise<MembershipRow | null> {
    return removeCompanyMemberWithOwnerLock(db, companyId, memberId);
  }

  async function setMemberPermissions(
    companyId: string,
    memberId: string,
    grants: GrantInput[],
    grantedByUserId: string | null,
  ) {
    const member = await db
      .select()
      .from(companyMemberships)
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
      .then((rows) => rows[0] ?? null);
    if (!member) return null;
    const normalizedGrants = extractNormalizedGrants(grants);

    await db.transaction(async (tx) => {
      await tx
        .delete(principalPermissionGrants)
        .where(and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, member.principalType),
          eq(principalPermissionGrants.principalId, member.principalId),
        ));
      if (normalizedGrants.length > 0) {
        await tx.insert(principalPermissionGrants).values(
          normalizedGrants.map((grant) => ({
            companyId,
            principalType: member.principalType,
            principalId: member.principalId,
            permissionKey: grant.permissionKey,
            scope: grant.scope,
            scopeKey: grant.scopeKey,
            grantedByUserId,
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
        );
      }
    });

    return member;
  }

  async function promoteInstanceAdmin(userId: string) {
    const existing = await db
      .select()
      .from(instanceUserRoles)
      .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
      .then((rows) => rows[0] ?? null);
    if (existing) return existing;
    return db
      .insert(instanceUserRoles)
      .values({
        userId,
        role: "instance_admin",
      })
      .returning()
      .then((rows) => rows[0]);
  }

  async function demoteInstanceAdmin(userId: string) {
    const admins = await db
      .select()
      .from(instanceUserRoles)
      .where(eq(instanceUserRoles.role, "instance_admin"));
    const target = admins.find((row) => row.userId === userId);
    if (!target) return null;
    if (admins.length <= 1) {
      throw conflict("Cannot demote the last instance admin");
    }
    return db
      .delete(instanceUserRoles)
      .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
      .returning()
      .then((rows) => rows[0] ?? null);
  }

  async function listUserCompanyAccess(userId: string) {
    return db
      .select()
      .from(companyMemberships)
      .where(and(eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId)))
      .orderBy(sql`${companyMemberships.createdAt} desc`);
  }

  async function setUserCompanyAccess(userId: string, companyIds: string[]) {
    const existing = await listUserCompanyAccess(userId);
    const existingByCompany = new Map(existing.map((row) => [row.companyId, row]));
    const target = new Set(companyIds);

    await db.transaction(async (tx) => {
      const toDelete = existing.filter((row) => !target.has(row.companyId)).map((row) => row.id);
      if (toDelete.length > 0) {
        await tx.delete(companyMemberships).where(inArray(companyMemberships.id, toDelete));
      }

      const toInsert = Array.from(target)
        .filter((companyId) => !existingByCompany.has(companyId))
        .map((companyId) => ({
          companyId, principalType: "user", principalId: userId,
          status: "active", membershipRole: "member",
        }));
      for (let index = 0; index < toInsert.length; index += ACCESS_INSERT_BATCH_SIZE) {
        await tx.insert(companyMemberships).values(toInsert.slice(index, index + ACCESS_INSERT_BATCH_SIZE));
      }
    });

    return listUserCompanyAccess(userId);
  }

  async function ensureMembership(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    membershipRole: string | null = "member",
    status: "pending" | "active" | "suspended" = "active",
  ) {
    const existing = await getMembership(companyId, principalType, principalId);
    if (existing) {
      if (existing.status !== status || existing.membershipRole !== membershipRole) {
        const updated = await db
          .update(companyMemberships)
          .set({ status, membershipRole, updatedAt: new Date() })
          .where(eq(companyMemberships.id, existing.id))
          .returning()
          .then((rows) => rows[0] ?? null);
        return updated ?? existing;
      }
      return existing;
    }

    return db
      .insert(companyMemberships)
      .values({
        companyId,
        principalType,
        principalId,
        status,
        membershipRole,
      })
      .returning()
      .then((rows) => rows[0]);
  }

  async function setPrincipalGrants(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    grants: GrantInput[],
    grantedByUserId: string | null,
  ) {
    const normalizedGrants = extractNormalizedGrants(grants);
    await db.transaction(async (tx) => {
      await tx
        .delete(principalPermissionGrants)
        .where(and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, principalType),
          eq(principalPermissionGrants.principalId, principalId),
        ));
      if (normalizedGrants.length === 0) return;
      await tx.insert(principalPermissionGrants).values(
        normalizedGrants.map((grant) => ({
          companyId,
          principalType,
          principalId,
          permissionKey: grant.permissionKey,
          scope: grant.scope,
          scopeKey: grant.scopeKey,
          grantedByUserId,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      );
    });
  }

  async function copyActiveUserMemberships(sourceCompanyId: string, targetCompanyId: string) {
    const sourceMemberships = await listActiveUserMemberships(sourceCompanyId);
    for (const membership of sourceMemberships) {
      await ensureMembership(
        targetCompanyId,
        "user",
        membership.principalId,
        membership.membershipRole,
        "active",
      );
    }
    return sourceMemberships;
  }

  async function listPrincipalGrants(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
  ) {
    return db
      .select()
      .from(principalPermissionGrants)
      .where(
        and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, principalType),
          eq(principalPermissionGrants.principalId, principalId),
        ),
      )
      .orderBy(principalPermissionGrants.permissionKey);
  }

  async function setPrincipalPermission(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    permissionKey: PermissionKey,
    enabled: boolean,
    grantedByUserId: string | null,
    scope: Record<string, unknown> | null = null,
  ) {
    if (!enabled) {
      await db
        .delete(principalPermissionGrants)
        .where(and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, principalType),
          eq(principalPermissionGrants.principalId, principalId),
          eq(principalPermissionGrants.permissionKey, permissionKey),
        ));
      return;
    }

    await ensureMembership(companyId, principalType, principalId, "member", "active");

    const existing = await db
      .select()
      .from(principalPermissionGrants)
      .where(
        and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, principalType),
          eq(principalPermissionGrants.principalId, principalId),
          eq(principalPermissionGrants.permissionKey, permissionKey),
        ),
      )
      .then((rows) => rows[0] ?? null);

    if (existing) {
      await db
        .update(principalPermissionGrants)
        .set({
          scope,
          grantedByUserId,
          updatedAt: new Date(),
        })
        .where(eq(principalPermissionGrants.id, existing.id));
      return;
    }

    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType,
      principalId,
      permissionKey,
      scope,
      grantedByUserId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  // --- Permission groups (Phase 2). Every query is scoped by companyId so a
  // cross-company groupId/memberId is treated as not-found rather than leaking. ---

  const { listGroups, getGroup, listGroupMembers, listUserGroupMemberships } = createAccessGroupReaders(db);

  async function createGroup(
    companyId: string,
    input: { name: string; description?: string | null; status?: string },
  ) {
    const [row] = await db
      .insert(permissionGroups)
      .values({
        companyId,
        name: input.name,
        description: input.description ?? null,
        status: input.status ?? "active",
      })
      .returning();
    return row;
  }

  async function updateGroup(
    companyId: string,
    groupId: string,
    patch: { name?: string; description?: string | null; status?: string },
  ) {
    const changes: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.name !== undefined) changes.name = patch.name;
    if (patch.description !== undefined) changes.description = patch.description;
    if (patch.status !== undefined) changes.status = patch.status;
    const [row] = await db
      .update(permissionGroups)
      .set(changes)
      .where(and(eq(permissionGroups.id, groupId), eq(permissionGroups.companyId, companyId)))
      .returning();
    return row ?? null;
  }

  // Delete order: group grants -> members -> group row. A cross-company groupId is a no-op via scoped WHERE.
  async function deleteGroup(companyId: string, groupId: string): Promise<boolean> {
    return db.transaction(async (tx) => {
      await tx
        .delete(principalPermissionGrants)
        .where(and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, "group"),
          eq(principalPermissionGrants.principalId, groupId),
        ));
      await tx
        .delete(permissionGroupMembers)
        .where(
          and(
            eq(permissionGroupMembers.companyId, companyId),
            eq(permissionGroupMembers.groupId, groupId),
          ),
        );
      const removed = await tx
        .delete(permissionGroups)
        .where(
          and(eq(permissionGroups.id, groupId), eq(permissionGroups.companyId, companyId)),
        )
        .returning({ id: permissionGroups.id });
      return removed.length > 0;
    });
  }

  // addUserIds are inserted active (onConflict do nothing guards the unique index);
  // removeUserIds are deleted. All scoped by companyId + groupId.
  async function updateGroupMembers(
    companyId: string,
    groupId: string,
    input: { addUserIds?: string[]; removeUserIds?: string[] },
  ) {
    const add = Array.from(new Set(input.addUserIds ?? []));
    const remove = input.removeUserIds ?? [];
    await db.transaction(async (tx) => {
      if (remove.length > 0) {
        await tx
          .delete(permissionGroupMembers)
          .where(
            and(
              eq(permissionGroupMembers.companyId, companyId),
              eq(permissionGroupMembers.groupId, groupId),
              inArray(permissionGroupMembers.userId, remove),
            ),
          );
      }
      const rows = add.map((userId) => ({ companyId, groupId, userId, status: "active" }));
      for (let index = 0; index < rows.length; index += ACCESS_INSERT_BATCH_SIZE) {
        await tx
          .insert(permissionGroupMembers)
          .values(rows.slice(index, index + ACCESS_INSERT_BATCH_SIZE))
          .onConflictDoNothing();
      }
    });
  }

  return {
    isInstanceAdmin,
    canUser, canUserInScope, canCoverGrant,
    hasPermission, hasPermissionInScope,
    getMembership,
    getMemberById,
    ensureMembership,
    listMembers,
    searchAvailableUsers,
    addUserMember,
    updateCompanyMember,
    removeCompanyMember,
    listActiveUserMemberships,
    copyActiveUserMemberships,
    setMemberPermissions,
    promoteInstanceAdmin,
    demoteInstanceAdmin,
    listUserCompanyAccess,
    setUserCompanyAccess,
    setPrincipalGrants,
    listPrincipalGrants,
    setPrincipalPermission,
    listGroups,
    getGroup,
    createGroup,
    updateGroup,
    deleteGroup,
    listGroupMembers,
    updateGroupMembers,
    listUserGroupMemberships,
  };
}
