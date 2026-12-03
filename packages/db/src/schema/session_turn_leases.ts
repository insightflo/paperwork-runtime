import { pgTable, uuid, text, timestamp, index, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies.js";

export const sessionTurnLeases = pgTable(
  "session_turn_leases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    sessionKey: text("session_key").notNull(),
    turnId: text("turn_id").notNull(),
    kind: text("kind").notNull(),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id").notNull(),
    acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull().defaultNow(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }).notNull(),
    preemptedByTurnId: text("preempted_by_turn_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companySessionUq: uniqueIndex("session_turn_leases_company_session_uq").on(
      table.companyId,
      table.sessionKey,
    ),
    companyExpiresIdx: index("session_turn_leases_company_expires_idx").on(
      table.companyId,
      table.leaseExpiresAt,
    ),
    kindCheck: check(
      "session_turn_leases_kind_check",
      sql`${table.kind} IN ('user_directed', 'heartbeat', 'cron', 'wake', 'huddle')`,
    ),
    actorTypeCheck: check(
      "session_turn_leases_actor_type_check",
      sql`${table.actorType} IN ('user', 'agent', 'system')`,
    ),
  }),
);
