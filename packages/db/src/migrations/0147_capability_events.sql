-- 0147: Durable audit events for recovery capability issuance, consumption, denial, and expiry.
-- Additive only; idempotent for fresh and live databases.
CREATE TABLE IF NOT EXISTS "capability_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "mission_id" uuid NOT NULL REFERENCES "missions"("id") ON DELETE CASCADE,
  "step_run_id" uuid REFERENCES "workflow_step_runs"("id") ON DELETE SET NULL,
  "action" text NOT NULL,
  "actor" jsonb NOT NULL,
  "risk_class" text NOT NULL,
  "outcome" text NOT NULL,
  "reason" text NOT NULL,
  "request_key" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "capability_events_risk_class_check" CHECK ("risk_class" in ('low', 'high')),
  CONSTRAINT "capability_events_outcome_check" CHECK ("outcome" in ('issued', 'consumed', 'denied', 'expired'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "capability_events_request_outcome_uq"
  ON "capability_events" ("request_key", "outcome");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "capability_events_company_created_idx"
  ON "capability_events" ("company_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "capability_events_mission_created_idx"
  ON "capability_events" ("mission_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "capability_events_step_run_idx"
  ON "capability_events" ("step_run_id");
