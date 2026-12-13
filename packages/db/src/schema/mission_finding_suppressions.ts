import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { missions } from "./missions.js";

export const MISSION_FINDING_SUPPRESSION_ACTOR_TYPES = ["user", "agent", "system"] as const;
export type MissionFindingSuppressionActorType =
  (typeof MISSION_FINDING_SUPPRESSION_ACTOR_TYPES)[number];

export const missionFindingSuppressions = pgTable(
  "mission_finding_suppressions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    missionId: uuid("mission_id").notNull(),
    findingCode: text("finding_code").notNull(),
    findingKey: text("finding_key").notNull().default(""),
    suppressedUntil: timestamp("suppressed_until", { withTimezone: true }).notNull(),
    reason: text("reason"),
    createdByActorType: text("created_by_actor_type")
      .$type<MissionFindingSuppressionActorType>()
      .notNull()
      .default("system"),
    createdByActorId: text("created_by_actor_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // DB-clock ownership: service UPDATE / ON CONFLICT paths must set updatedAt: sql`now()`.
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    codeCheck: check("mission_finding_suppressions_code_chk", sql`${t.findingCode} ~ '^[a-z0-9_]{1,120}$'`),
    keyLenCheck: check("mission_finding_suppressions_key_len_chk", sql`length(${t.findingKey}) <= 256`),
    actorTypeCheck: check("mission_finding_suppressions_actor_type_chk", sql`${t.createdByActorType} IN ('user', 'agent', 'system')`),
    // Relies on SQL-only unique index missions_company_id_id_uq created in 0159 (0156 precedent; missions.ts intentionally untouched).
    missionTenantFk: foreignKey({
      name: "mission_finding_suppressions_mission_tenant_fk",
      columns: [t.companyId, t.missionId],
      foreignColumns: [missions.companyId, missions.id],
    }).onDelete("cascade"),
    scopeUq: uniqueIndex("mission_finding_suppressions_scope_uq").on(t.companyId, t.missionId, t.findingCode, t.findingKey),
    activeIdx: index("idx_mission_finding_suppressions_active")
      .on(t.companyId, t.missionId, t.suppressedUntil)
      .where(sql`${t.revokedAt} IS NULL`),
    expiryIdx: index("idx_mission_finding_suppressions_expiry").on(t.suppressedUntil),
  }),
);

export type MissionFindingSuppression = typeof missionFindingSuppressions.$inferSelect;
export type NewMissionFindingSuppression = typeof missionFindingSuppressions.$inferInsert;
