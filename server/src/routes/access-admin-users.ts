import { Router } from "express";
import type { Request } from "express";
import { and, asc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { authUsers, companies, companyMemberships, instanceUserRoles } from "@paperwork/db";
import { adminApproveUserSchema, adminListUsersQuerySchema } from "@paperwork/shared/validators/access";
import { conflict, forbidden, notFound, unauthorized } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { insertActivityRecord } from "../services/activity-log-records.js";
import {
  deriveUserAccessState,
  signupStatusFromMembershipCounts,
  type SignupStatus,
} from "../services/access-rbac-guards.js";
import { updateCompanyMemberWithOwnerLock } from "../services/access-membership-guards.js";

type MembershipSummary = {
  companyId: string;
  companyName: string;
  membershipRole: string | null;
  status: string;
};

function isLocalImplicit(req: Request) {
  return req.actor.type === "board" && req.actor.source === "local_implicit";
}

async function assertInstanceAdmin(db: Db, req: Request) {
  if (req.actor.type !== "board") throw unauthorized();
  if (isLocalImplicit(req) || req.actor.isInstanceAdmin) return;
  if (!req.actor.userId) throw forbidden("Instance admin required");
  const row = await db
    .select({ id: instanceUserRoles.id })
    .from(instanceUserRoles)
    .where(and(eq(instanceUserRoles.userId, req.actor.userId), eq(instanceUserRoles.role, "instance_admin")))
    .then((rows) => rows[0] ?? null);
  if (!row) throw forbidden("Instance admin required");
}

function emptyCounts() {
  return { all: 0, pending: 0, suspended: 0, active: 0 };
}

function isUniqueViolation(error: unknown): boolean {
  const candidates = [error, (error as { cause?: unknown } | null)?.cause ?? null];
  return candidates.some((candidate) => Boolean(
    candidate && typeof candidate === "object" && "code" in candidate
      && (candidate as { code?: unknown }).code === "23505",
  ));
}

export function accessAdminUserRoutes(db: Db) {
  const router = Router();

  router.get("/access/me", async (req, res) => {
    if (req.actor.type !== "board" || (!req.actor.userId && !isLocalImplicit(req))) {
      throw unauthorized("Board authentication required");
    }
    res.json(await deriveUserAccessState(db, req.actor));
  });

  router.get("/admin/users", async (req, res) => {
    await assertInstanceAdmin(db, req);
    const query = adminListUsersQuerySchema.parse(req.query);
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const search = query.search?.trim() ?? "";
    const pattern = `%${search}%`;
    const userRows = await db
      .select({
        id: authUsers.id,
        email: authUsers.email,
        name: authUsers.name,
        createdAt: authUsers.createdAt,
      })
      .from(authUsers)
      .where(search ? or(ilike(authUsers.email, pattern), ilike(authUsers.name, pattern)) : sql`true`)
      .orderBy(asc(authUsers.createdAt), asc(authUsers.id));
    const userIds = userRows.map((row) => row.id);
    const [adminRows, membershipRows] = userIds.length === 0
      ? [[], []]
      : await Promise.all([
          db
            .select({ userId: instanceUserRoles.userId })
            .from(instanceUserRoles)
            .where(and(eq(instanceUserRoles.role, "instance_admin"), inArray(instanceUserRoles.userId, userIds))),
          db
            .select({
              userId: companyMemberships.principalId,
              companyId: companyMemberships.companyId,
              companyName: companies.name,
              membershipRole: companyMemberships.membershipRole,
              status: companyMemberships.status,
            })
            .from(companyMemberships)
            .innerJoin(companies, eq(companies.id, companyMemberships.companyId))
            .where(and(eq(companyMemberships.principalType, "user"), inArray(companyMemberships.principalId, userIds))),
        ]);
    const instanceAdminIds = new Set(adminRows.map((row) => row.userId));
    const membershipsByUser = new Map<string, MembershipSummary[]>();
    for (const row of membershipRows) {
      const rows = membershipsByUser.get(row.userId) ?? [];
      rows.push({
        companyId: row.companyId,
        companyName: row.companyName,
        membershipRole: row.membershipRole,
        status: row.status,
      });
      membershipsByUser.set(row.userId, rows);
    }

    const counts = emptyCounts();
    const enriched = userRows.map((user) => {
      const memberships = (membershipsByUser.get(user.id) ?? []).sort((a, b) => a.companyName.localeCompare(b.companyName));
      const isInstanceAdmin = instanceAdminIds.has(user.id);
      const activeMemberships = memberships.filter((row) => row.status === "active").length;
      const suspendedMemberships = memberships.filter((row) => row.status === "suspended").length;
      const signupStatus: SignupStatus = signupStatusFromMembershipCounts({
        isInstanceAdmin,
        activeMemberships,
        suspendedMemberships,
      });
      counts.all += 1;
      counts[signupStatus] += 1;
      return { ...user, isInstanceAdmin, signupStatus, memberships };
    });
    const status = query.status ?? "all";
    const filtered = status === "all" ? enriched : enriched.filter((row) => row.signupStatus === status);
    res.json({ users: filtered.slice(offset, offset + limit), total: filtered.length, counts });
  });

  router.post(
    "/admin/users/:userId/approve",
    validate(adminApproveUserSchema),
    async (req, res) => {
      await assertInstanceAdmin(db, req);
      const userId = req.params.userId as string;
      const { companyId, role, reactivateSuspended } = req.body as {
        companyId: string;
        role: "viewer" | "member" | "admin" | "owner";
        reactivateSuspended?: boolean;
      };
      const [user, company] = await Promise.all([
        db.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.id, userId)).then((rows) => rows[0] ?? null),
        db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).then((rows) => rows[0] ?? null),
      ]);
      if (!user) throw notFound("User not found");
      if (!company) throw notFound("Company not found");

      const approval = await (async () => {
        try {
          return await db.transaction(async (tx) => {
            const existing = await tx
              .select()
              .from(companyMemberships)
              .where(and(
                eq(companyMemberships.companyId, companyId),
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, userId),
              ))
              .then((rows) => rows[0] ?? null);
            if (existing?.status === "suspended" && reactivateSuspended !== true) {
              throw conflict("Membership is suspended; explicit reactivateSuspended=true is required");
            }
            const membership = existing
              ? await updateCompanyMemberWithOwnerLock(tx as unknown as Db, companyId, existing.id, { membershipRole: role, status: "active" })
              : await tx
                  .insert(companyMemberships)
                  .values({
                    companyId,
                    principalType: "user",
                    principalId: userId,
                    membershipRole: role,
                    status: "active",
                  })
                  .returning()
                  .then((rows) => rows[0] ?? null);
            if (!membership) throw notFound("Membership not found");
            return { membership, reactivatedSuspended: existing?.status === "suspended" };
          });
        } catch (error) {
          if (isUniqueViolation(error)) throw conflict("Membership already exists");
          throw error;
        }
      })();
      const { membership, reactivatedSuspended: wasSuspended } = approval;

      await insertActivityRecord(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "admin_user.approved",
        entityType: "company_membership",
        entityId: membership.id,
        details: {
          targetUserId: userId,
          membershipRole: role,
          reactivatedSuspended: wasSuspended,
        },
      });
      res.json(membership);
    },
  );

  return router;
}
