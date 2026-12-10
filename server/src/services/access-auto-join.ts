import { and, eq, gt, isNull } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { companyMemberships, invites, joinRequests, principalPermissionGrants } from "@paperwork/db";
import type { PermissionKey } from "@paperwork/shared";
import { conflict, forbidden } from "../errors.js";
import { insertActivityRecord } from "./activity-log-records.js";
import { extractRequestedHumanInviteRole, grantsFromDefaults } from "./access-membership-guards.js";

type InviteRow = typeof invites.$inferSelect;
type MembershipRow = typeof companyMemberships.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type AcceptHumanCompanyInviteInput = {
  invite: InviteRow;
  userId: string;
  requestEmailSnapshot: string | null;
  requestIp: string;
};

function dedupeGrants(grants: Array<{ permissionKey: PermissionKey; scope: Record<string, unknown> | null }>) {
  return Array.from(new Map(grants.map((grant) => [grant.permissionKey, grant])).values());
}

function assertMembershipCanAutoJoin(membership: MembershipRow | null | undefined) {
  if (membership?.status === "suspended") {
    throw forbidden("Suspended members cannot reactivate themselves with an invite");
  }
  if (membership?.status === "active") {
    throw conflict("User is already an active member of this company");
  }
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "23505");
}

export async function acceptHumanCompanyInvite(db: Db, input: AcceptHumanCompanyInviteInput) {
  const now = new Date();
  try {
    return await db.transaction(async (tx: Tx) => {
      const claimed = await tx
        .update(invites)
        .set({ acceptedAt: now, updatedAt: now })
        .where(and(
          eq(invites.id, input.invite.id),
          isNull(invites.acceptedAt),
          isNull(invites.revokedAt),
          gt(invites.expiresAt, now),
        ))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!claimed) throw conflict("Invite is no longer available");
      const companyId = claimed.companyId;
      if (!companyId) throw conflict("Invite is missing company scope");

      const inviteRole = extractRequestedHumanInviteRole({
        defaultsPayload: claimed.defaultsPayload ?? null,
      }).role;
      const existing = await tx
        .select()
        .from(companyMemberships)
        .where(and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, input.userId),
        ))
        .then((rows) => rows[0] ?? null);
      assertMembershipCanAutoJoin(existing);

      let membership: MembershipRow;
      if (existing) {
        membership = await tx
          .update(companyMemberships)
          .set({ status: "active", membershipRole: inviteRole, updatedAt: now })
          .where(eq(companyMemberships.id, existing.id))
          .returning()
          .then((rows) => rows[0] ?? existing);
      } else {
        membership = await tx
          .insert(companyMemberships)
          .values({
            companyId,
            principalType: "user",
            principalId: input.userId,
            status: "active",
            membershipRole: inviteRole,
          })
          .returning()
          .then((rows) => rows[0]);
      }

      const grants = dedupeGrants(grantsFromDefaults(claimed.defaultsPayload ?? null, "human"));
      if (grants.length > 0) {
        await tx
          .insert(principalPermissionGrants)
          .values(grants.map((grant) => ({
            companyId,
            principalType: "user",
            principalId: input.userId,
            permissionKey: grant.permissionKey,
            scope: grant.scope,
            grantedByUserId: claimed.invitedByUserId,
            createdAt: now,
            updatedAt: now,
          })))
          .onConflictDoNothing();
      }

      const joinRequest = await tx
        .insert(joinRequests)
        .values({
          inviteId: claimed.id,
          companyId,
          requestType: "human",
          status: "approved",
          requestIp: input.requestIp,
          requestingUserId: input.userId,
          requestEmailSnapshot: input.requestEmailSnapshot,
          approvedByUserId: claimed.invitedByUserId,
          approvedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]);

      await insertActivityRecord(tx as unknown as Db, {
        companyId,
        actorType: "user",
        actorId: input.userId,
        action: "invite.human_auto_approved",
        entityType: "invite",
        entityId: claimed.id,
        details: {
          joinRequestId: joinRequest.id,
          userId: input.userId,
          membershipRole: inviteRole,
          grantCount: grants.length,
        },
      });
      return { invite: claimed, membership, joinRequest, grants, autoApproved: true as const };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict("User is already a member of this company");
    throw error;
  }
}
