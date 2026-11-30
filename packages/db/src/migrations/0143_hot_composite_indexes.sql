-- 0143: Hot-path composite/partial indexes from the 2026-11-30 live PostgreSQL scan audit.
-- Idempotent and reversible with DROP INDEX IF EXISTS for each index below.
CREATE INDEX IF NOT EXISTS "workflow_transition_events_event_created_id_idx"
  ON "workflow_transition_events" ("event_type", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "heartbeat_runs_agent_session_created_idx"
  ON "heartbeat_runs" ("agent_id", "session_id_after", "created_at" DESC, "id")
  WHERE "session_id_after" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_comments_issue_created_id_idx"
  ON "issue_comments" ("issue_id", "created_at", "id");
