import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { activityLog, bots, channels, clientTerminals, teams, type Db } from "@paperwork/db";
import { badRequest, conflict, notFound } from "../errors.js";
import { isPgUniqueViolation } from "./pg-error.js";

export interface EnterpriseTeamActor {
  userId: string;
}

export interface EnterpriseTeamInput {
  name: string;
  slug?: string;
}

export interface EnterpriseTeamRecord {
  id: string;
  companyId: string;
  name: string;
  slug: string;
  createdAt: Date;
  updatedAt: Date;
}

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG_LENGTH = 64;

function normalizeDerivedSlug(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/^-+|-+$/g, "");
}

export function normalizeTeamSlug(name: string, explicitSlug?: string): string {
  if (explicitSlug !== undefined) {
    const slug = explicitSlug.trim().toLowerCase();
    if (slug.length > MAX_SLUG_LENGTH || !SLUG_PATTERN.test(slug)) throw badRequest("invalid_team_slug");
    return slug;
  }
  return normalizeDerivedSlug(name) || `team-${randomUUID().slice(0, 8)}`;
}

function validateTeamName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 120) throw badRequest("invalid_team_name");
  return trimmed;
}

function activity(actor: EnterpriseTeamActor, action: string, teamId: string, details: Record<string, unknown>) {
  return { actorType: "user", actorId: actor.userId, action, entityType: "team", entityId: teamId, details };
}

async function referenceCount(tx: unknown, table: typeof bots | typeof clientTerminals | typeof channels, companyId: string, teamId: string) {
  const rows = await (tx as Db)
    .select({ count: sql<number>`count(*)::int` })
    .from(table)
    .where(and(eq(table.companyId, companyId), eq(table.teamId, teamId)));
  return Number(rows[0]?.count ?? 0);
}

export async function createEnterpriseTeam(
  db: Db,
  companyId: string,
  actor: EnterpriseTeamActor,
  input: EnterpriseTeamInput,
): Promise<EnterpriseTeamRecord> {
  const name = validateTeamName(input.name);
  const slug = normalizeTeamSlug(name, input.slug);
  try {
    return await db.transaction(async (tx) => {
      const [team] = await tx.insert(teams).values({ companyId, name, slug }).returning();
      await tx.insert(activityLog).values({
        companyId,
        ...activity(actor, "enterprise_team.created", team.id, { name, slug }),
      });
      return team;
    });
  } catch (error) {
    if (isPgUniqueViolation(error)) throw conflict("team_slug_exists");
    throw error;
  }
}

export async function deleteEnterpriseTeam(
  db: Db,
  companyId: string,
  actor: EnterpriseTeamActor,
  teamId: string,
): Promise<{ deleted: true; teamId: string }> {
  return db.transaction(async (tx) => {
    const [team] = await tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
      .for("update")
      .limit(1);
    if (!team) throw notFound("team_not_found");

    const botCount = await referenceCount(tx, bots, companyId, teamId);
    const terminalCount = await referenceCount(tx, clientTerminals, companyId, teamId);
    const channelCount = await referenceCount(tx, channels, companyId, teamId);
    if (botCount > 0 || terminalCount > 0 || channelCount > 0) {
      throw conflict("team_in_use", { bots: botCount, terminals: terminalCount, channels: channelCount });
    }

    await tx.delete(teams).where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)));
    await tx.insert(activityLog).values({
      companyId,
      ...activity(actor, "enterprise_team.deleted", teamId, { teamId }),
    });
    return { deleted: true as const, teamId };
  });
}
