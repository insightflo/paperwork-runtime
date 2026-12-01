import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { RecoveryOption } from "@paperclipai/shared/validators/recovery-option";
import { companies } from "./companies.js";
import { missions } from "./missions.js";
import { workflowRuns } from "./workflow_runs.js";

export const recoveryAnalyses = pgTable(
  "recovery_analyses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    missionId: uuid("mission_id").notNull().references(() => missions.id, { onDelete: "cascade" }),
    workflowRunId: uuid("workflow_run_id").references(() => workflowRuns.id, { onDelete: "set null" }),
    fingerprint: text("fingerprint").notNull(),
    options: jsonb("options").$type<RecoveryOption[]>().notNull().default([]),
    model: text("model").notNull(),
    durationMs: integer("duration_ms").notNull().default(0),
    status: text("status").notNull(),
    shadow: boolean("shadow").notNull().default(true),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    missionFingerprintUq: uniqueIndex("recovery_analyses_mission_fingerprint_uq").on(table.missionId, table.fingerprint),
    companyCreatedIdx: index("recovery_analyses_company_created_idx").on(table.companyId, table.createdAt, table.id),
    missionCreatedIdx: index("recovery_analyses_mission_created_idx").on(table.missionId, table.createdAt, table.id),
    statusCheck: check("recovery_analyses_status_check", sql`${table.status} in ('running', 'completed', 'failed')`),
  }),
);
