ALTER TABLE "agent_memory_facts" ADD COLUMN IF NOT EXISTS "kind" text NOT NULL DEFAULT 'rule';
--> statement-breakpoint
ALTER TABLE "agent_memory_facts" ADD COLUMN IF NOT EXISTS "superseded_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "agent_memory_facts" ADD COLUMN IF NOT EXISTS "superseded_by" uuid REFERENCES "agent_memory_facts"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "agent_memory_facts" DROP CONSTRAINT IF EXISTS "agent_memory_facts_kind_check";
--> statement-breakpoint
ALTER TABLE "agent_memory_facts" ADD CONSTRAINT "agent_memory_facts_kind_check" CHECK ("kind" IN ('rule', 'suppression', 'dossier'));
--> statement-breakpoint
ALTER TABLE "agent_memory_facts" DROP CONSTRAINT IF EXISTS "agent_memory_facts_supersede_consistency_check";
--> statement-breakpoint
ALTER TABLE "agent_memory_facts" ADD CONSTRAINT "agent_memory_facts_supersede_consistency_check" CHECK ("superseded_by" IS NULL OR "superseded_at" IS NOT NULL);
--> statement-breakpoint
DROP INDEX IF EXISTS "agent_memory_facts_scope_key_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_memory_facts_active_scope_kind_key_uq" ON "agent_memory_facts" ("company_id", "agent_id", "scope_kind", "scope_id", "kind", "memory_key") WHERE "superseded_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_facts_active_recall_idx" ON "agent_memory_facts" ("company_id", "agent_id", "kind", "scope_kind", "scope_id") WHERE "superseded_at" IS NULL;
