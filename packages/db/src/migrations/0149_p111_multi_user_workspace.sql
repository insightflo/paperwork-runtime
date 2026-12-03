CREATE TABLE IF NOT EXISTS "session_turn_leases" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "session_key" text NOT NULL,
  "turn_id" text NOT NULL,
  "kind" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "acquired_at" timestamp with time zone DEFAULT now() NOT NULL,
  "lease_expires_at" timestamp with time zone NOT NULL,
  "preempted_by_turn_id" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "session_turn_leases_kind_check" CHECK ("kind" IN ('user_directed', 'heartbeat', 'cron', 'wake', 'huddle')),
  CONSTRAINT "session_turn_leases_actor_type_check" CHECK ("actor_type" IN ('user', 'agent', 'system'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "session_turn_leases_company_session_uq"
  ON "session_turn_leases" ("company_id", "session_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "session_turn_leases_company_expires_idx"
  ON "session_turn_leases" ("company_id", "lease_expires_at");
--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN IF NOT EXISTS "target_email" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invites_company_target_email_idx"
  ON "invites" ("company_id", "target_email")
  WHERE "target_email" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN IF NOT EXISTS "created_by_user_id" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_missions_company_created_by_user_id"
  ON "missions" ("company_id", "created_by_user_id")
  WHERE "created_by_user_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "workflow_definitions" ADD COLUMN IF NOT EXISTS "created_by_user_id" text;
--> statement-breakpoint
ALTER TABLE "workflow_definitions" ADD COLUMN IF NOT EXISTS "updated_by_user_id" text;
