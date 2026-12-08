import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export type PushNotificationLevel = "all" | "mentions" | "muted";

export const userPushSubscriptions = pgTable(
  "user_push_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    notificationLevel: text("notification_level").$type<PushNotificationLevel>().notNull().default("mentions"),
    mutedUntil: timestamp("muted_until", { withTimezone: true }),
    userAgent: text("user_agent"),
    lastDeliveredAt: timestamp("last_delivered_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    companyUserEndpointUq: unique("user_push_subscriptions_company_user_endpoint_uq").on(
      t.companyId,
      t.userId,
      t.endpoint,
    ),
    endpointHttpsCheck: check(
      "user_push_subscriptions_endpoint_https_check",
      sql`char_length(${t.endpoint}) <= 2048 AND ${t.endpoint} ~ '^https://'`,
    ),
    nonBlankFieldsCheck: check(
      "user_push_subscriptions_non_blank_fields_check",
      sql`btrim(${t.userId}) <> '' AND btrim(${t.p256dh}) <> '' AND btrim(${t.auth}) <> ''`,
    ),
    notificationLevelCheck: check(
      "user_push_subscriptions_notification_level_check",
      sql`${t.notificationLevel} IN ('all', 'mentions', 'muted')`,
    ),
    companyActiveEndpointUq: uniqueIndex("user_push_subscriptions_company_active_endpoint_uq")
      .on(t.companyId, t.endpoint)
      .where(sql`${t.revokedAt} IS NULL`),
    companyUserActiveIdx: index("user_push_subscriptions_company_user_active_idx")
      .on(t.companyId, t.userId)
      .where(sql`${t.revokedAt} IS NULL`),
    companyActiveLevelIdx: index("user_push_subscriptions_company_active_level_idx")
      .on(t.companyId, t.notificationLevel)
      .where(sql`${t.revokedAt} IS NULL`),
  }),
);
