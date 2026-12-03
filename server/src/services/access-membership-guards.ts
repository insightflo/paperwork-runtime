import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships, permissionGroupMembers, principalPermissionGrants } from "@paperclipai/db";
import { PERMISSION_KEYS, type PermissionKey } from "@paperclipai/shared";
import { badRequest, conflict, forbidden } from "../errors.js";

export const INVITE_HUMAN_ROLES = ["admin", "member", "viewer"] as const;
export type InviteHumanRole = (typeof INVITE_HUMAN_ROLES)[number];
export const COMPANY_INVITE_TTL_MS = 10 * 60 * 1000;
export const HUMAN_INVITE_DEFAULT_TTL_HOURS = 72;
export const MAX_INVITE_TTL_HOURS = 168;

type MembershipRow = typeof companyMemberships.$inferSelect;
type DbExecutor = Pick<Db, "select" | "update" | "delete"> & Partial<Pick<Db, "transaction" | "execute">>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function roleSatisfiesPermissionKey(
  membershipRole: string | null | undefined,
  _permissionKey: PermissionKey,
): boolean {
  return membershipRole === "owner" || membershipRole === "admin";
}

export function companyInviteExpiresAt(
  nowMs: number = Date.now(),
  opts?: { allowedJoinTypes?: "human" | "agent" | "both"; expiresInHours?: number },
): Date {
  const hours = opts?.expiresInHours;
  if (typeof hours === "number" && Number.isInteger(hours) && hours >= 1 && hours <= MAX_INVITE_TTL_HOURS) {
    return new Date(nowMs + hours * 3_600_000);
  }
  if (opts?.allowedJoinTypes === "human") {
    return new Date(nowMs + HUMAN_INVITE_DEFAULT_TTL_HOURS * 3_600_000);
  }
  return new Date(nowMs + COMPANY_INVITE_TTL_MS);
}

export function extractRequestedHumanInviteRole(input: {
  humanRole?: InviteHumanRole;
  defaultsPayload?: Record<string, unknown> | null;
}): { role: InviteHumanRole; explicit: boolean } {
  const humanDefaults = isPlainObject(input.defaultsPayload?.human) ? input.defaultsPayload.human : null;
  const raw =
    input.humanRole !== undefined
      ? input.humanRole
      : humanDefaults?.membershipRole !== undefined
        ? humanDefaults.membershipRole
        : input.defaultsPayload?.membershipRole;
  if (raw === undefined) return { role: "member", explicit: false };
  if (typeof raw !== "string" || !(INVITE_HUMAN_ROLES as readonly string[]).includes(raw)) {
    throw badRequest("Invalid human invite role; must be admin, member, or viewer");
  }
  return { role: raw as InviteHumanRole, explicit: true };
}

export function mergeInviteDefaults(
  defaultsPayload: Record<string, unknown> | null | undefined,
  agentMessage: string | null,
  humanRole?: InviteHumanRole,
): Record<string, unknown> | null {
  const merged: Record<string, unknown> =
    defaultsPayload && typeof defaultsPayload === "object" ? { ...defaultsPayload } : {};
  if (agentMessage) merged.agentMessage = agentMessage;
  if (humanRole) {
    merged.human = { ...(isPlainObject(merged.human) ? merged.human : {}), membershipRole: humanRole };
  }
  return Object.keys(merged).length ? merged : null;
}

export function grantsFromDefaults(
  defaultsPayload: Record<string, unknown> | null | undefined,
  key: "human" | "agent",
): Array<{ permissionKey: PermissionKey; scope: Record<string, unknown> | null }> {
  if (!defaultsPayload || typeof defaultsPayload !== "object") return [];
  const scoped = defaultsPayload[key];
  if (!scoped || typeof scoped !== "object") return [];
  const grants = (scoped as Record<string, unknown>).grants;
  if (!Array.isArray(grants)) return [];
  const validPermissionKeys = new Set<string>(PERMISSION_KEYS);
  const result: Array<{ permissionKey: PermissionKey; scope: Record<string, unknown> | null }> = [];
  for (const item of grants) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.permissionKey !== "string" || !validPermissionKeys.has(record.permissionKey)) continue;
    result.push({
      permissionKey: record.permissionKey as PermissionKey,
      scope: isPlainObject(record.scope) ? record.scope : null,
    });
  }
  return result;
}

export function agentJoinGrantsFromDefaults(defaultsPayload: Record<string, unknown> | null | undefined) {
  const grants = grantsFromDefaults(defaultsPayload, "agent");
  if (grants.some((grant) => grant.permissionKey === "tasks:assign")) return grants;
  return [...grants, { permissionKey: "tasks:assign" as PermissionKey, scope: null }];
}

// Preserve mock-DB compatibility (auth-hardening-s18) when db.transaction/tx.execute are absent.
async function runInOptionalTx<T>(db: Db, fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
  const maybeDb = db as unknown as { transaction?: (cb: (tx: DbExecutor) => Promise<T>) => Promise<T> };
  return typeof maybeDb.transaction === "function"
    ? maybeDb.transaction((tx) => fn(tx))
    : fn(db as unknown as DbExecutor);
}

async function lockCompanyAndLoadMember(
  tx: DbExecutor,
  companyId: string,
  memberId: string,
): Promise<MembershipRow | null> {
  if (typeof tx.execute === "function") {
    await tx.execute(sql`select id from companies where id = ${companyId} for update`);
  }
  return tx
    .select()
    .from(companyMemberships)
    .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
    .then((rows) => rows[0] ?? null);
}

async function assertNotLastActiveOwner(
  tx: DbExecutor,
  companyId: string,
  member: MembershipRow,
  errorMessage: string,
) {
  if (member.principalType !== "user" || member.status !== "active" || member.membershipRole !== "owner") return;
  const activeOwners = await tx
    .select({ id: companyMemberships.id })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active"),
        eq(companyMemberships.membershipRole, "owner"),
      ),
    );
  if (activeOwners.length <= 1) throw conflict(errorMessage);
}

export async function updateCompanyMemberWithOwnerLock(
  db: Db,
  companyId: string,
  memberId: string,
  patch: { membershipRole?: string; status?: "pending" | "active" | "suspended" },
): Promise<MembershipRow | null> {
  return runInOptionalTx(db, async (tx) => {
    const member = await lockCompanyAndLoadMember(tx, companyId, memberId);
    if (!member) return null;
    const nextRole = patch.membershipRole ?? member.membershipRole;
    const nextStatus = patch.status ?? member.status;
    if (nextRole !== "owner" || nextStatus !== "active") {
      await assertNotLastActiveOwner(tx, companyId, member, "Cannot demote or suspend the last active company owner");
    }
    const changes: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.membershipRole !== undefined) changes.membershipRole = patch.membershipRole;
    if (patch.status !== undefined) changes.status = patch.status;
    const [updated] = await tx
      .update(companyMemberships)
      .set(changes)
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)))
      .returning();
    return updated ?? null;
  });
}

export async function removeCompanyMemberWithOwnerLock(
  db: Db,
  companyId: string,
  memberId: string,
): Promise<MembershipRow | null> {
  return runInOptionalTx(db, async (tx) => {
    const member = await lockCompanyAndLoadMember(tx, companyId, memberId);
    if (!member) return null;
    await assertNotLastActiveOwner(tx, companyId, member, "Cannot remove the last active company owner");
    await tx
      .delete(principalPermissionGrants)
      .where(
        and(
          eq(principalPermissionGrants.companyId, companyId),
          eq(principalPermissionGrants.principalType, member.principalType),
          eq(principalPermissionGrants.principalId, member.principalId),
        ),
      );
    if (member.principalType === "user") {
      await tx
        .delete(permissionGroupMembers)
        .where(and(eq(permissionGroupMembers.companyId, companyId), eq(permissionGroupMembers.userId, member.principalId)));
    }
    await tx
      .delete(companyMemberships)
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.id, memberId)));
    return member;
  });
}

export function normalizeInviteTargetEmail(
  targetEmail: string | null | undefined,
  allowedJoinTypes: "human" | "agent" | "both",
): string | null {
  if (targetEmail == null) return null;
  const normalized = targetEmail.trim().toLowerCase();
  if (!normalized) return null;
  if (allowedJoinTypes === "agent") {
    throw badRequest("targetEmail is only supported for human invites");
  }
  return normalized;
}

export function assertInviteTargetEmailMatch(
  inviteTargetEmail: string | null | undefined,
  requestType: "human" | "agent",
  actorEmail: string | null | undefined,
): void {
  if (!inviteTargetEmail) return;
  if (requestType !== "human") {
    throw forbidden("Email-targeted invite only allows human joins");
  }
  const expected = inviteTargetEmail.trim().toLowerCase();
  const actual = (actorEmail ?? "").trim().toLowerCase();
  if (!actual || actual !== expected) {
    throw forbidden("Invite is restricted to a different email address");
  }
}

export function isInviteTokenHashCollisionError(error: unknown): boolean {
  const candidates = [
    error,
    (error as { cause?: unknown } | null)?.cause ?? null,
  ];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const code =
      "code" in candidate && typeof candidate.code === "string"
        ? candidate.code
        : null;
    const message =
      "message" in candidate && typeof candidate.message === "string"
        ? candidate.message
        : "";
    const constraint =
      "constraint" in candidate && typeof candidate.constraint === "string"
        ? candidate.constraint
        : null;
    if (code !== "23505") continue;
    if (constraint === "invites_token_hash_unique_idx") return true;
    if (message.includes("invites_token_hash_unique_idx")) return true;
  }
  return false;
}
