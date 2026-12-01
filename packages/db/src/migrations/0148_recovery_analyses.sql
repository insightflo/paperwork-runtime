CREATE TABLE IF NOT EXISTS "recovery_analyses" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "mission_id" uuid NOT NULL REFERENCES "missions"("id") ON DELETE CASCADE,
  "workflow_run_id" uuid REFERENCES "workflow_runs"("id") ON DELETE SET NULL,
  "fingerprint" text NOT NULL,
  "options" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "model" text NOT NULL,
  "duration_ms" integer DEFAULT 0 NOT NULL,
  "status" text NOT NULL,
  "shadow" boolean DEFAULT true NOT NULL,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "recovery_analyses_status_check" CHECK ("status" in ('running', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "recovery_analyses_mission_fingerprint_uq"
  ON "recovery_analyses" ("mission_id", "fingerprint");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recovery_analyses_company_created_idx"
  ON "recovery_analyses" ("company_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recovery_analyses_mission_created_idx"
  ON "recovery_analyses" ("mission_id", "created_at", "id");
