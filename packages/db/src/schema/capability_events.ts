import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { missions } from "./missions.js";
import { workflowStepRuns } from "./workflow_step_runs.js";

export type CapabilityEventActor = {
  type: string;
  id: string;
};

export const capabilityEvents = pgTable(
  "capability_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    missionId: uuid("mission_id").notNull().references(() => missions.id, { onDelete: "cascade" }),
    stepRunId: uuid("step_run_id").references(() => workflowStepRuns.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    actor: jsonb("actor").$type<CapabilityEventActor>().notNull(),
    riskClass: text("risk_class").notNull(),
    outcome: text("outcome").notNull(),
    reason: text("reason").notNull(),
    requestKey: text("request_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    requestOutcomeUq: uniqueIndex("capability_events_request_outcome_uq").on(table.requestKey, table.outcome),
    companyCreatedIdx: index("capability_events_company_created_idx").on(table.companyId, table.createdAt, table.id),
    missionCreatedIdx: index("capability_events_mission_created_idx").on(table.missionId, table.createdAt, table.id),
    stepRunIdx: index("capability_events_step_run_idx").on(table.stepRunId),
    riskClassCheck: check("capability_events_risk_class_check", sql`${table.riskClass} in ('low', 'high')`),
    outcomeCheck: check(
      "capability_events_outcome_check",
      sql`${table.outcome} in ('issued', 'consumed', 'denied', 'expired')`,
    ),
  }),
);
