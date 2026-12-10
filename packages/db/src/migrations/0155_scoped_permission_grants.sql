ALTER TABLE "principal_permission_grants" ADD COLUMN IF NOT EXISTS "scope_key" text NOT NULL DEFAULT 'company';
--> statement-breakpoint
UPDATE "principal_permission_grants"
SET "scope_key" = CASE
  WHEN "scope" = '{}'::jsonb OR "scope"->>'kind' = 'company' THEN 'company'
  WHEN "scope"->>'kind' = 'project'
    AND ("scope"->>'projectId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN 'project:' || lower("scope"->>'projectId')
  WHEN "scope"->>'kind' = 'agent_subtree'
    AND ("scope"->>'rootAgentId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN 'agent_subtree:' || lower("scope"->>'rootAgentId')
  ELSE 'invalid:' || "id"::text
END
WHERE "scope" IS NOT NULL;
--> statement-breakpoint
DROP INDEX IF EXISTS "principal_permission_grants_unique_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "principal_permission_grants_unique_idx"
  ON "principal_permission_grants" USING btree
  ("company_id","principal_type","principal_id","permission_key","scope_key");
