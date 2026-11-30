-- 0144: Wakeup and workflow step-run partial/expression indexes from the 2026-11-30 seq-scan audit.
-- Idempotent and reversible with DROP INDEX IF EXISTS for each index below.
CREATE INDEX IF NOT EXISTS "agent_wakeup_requests_run_id_idx"
  ON "agent_wakeup_requests" ("run_id")
  WHERE "run_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_wakeup_requests_payload_mission_expr_idx"
  ON "agent_wakeup_requests" ("company_id", (("payload" ->> 'missionId')))
  WHERE "payload" ? 'missionId';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_wakeup_requests_payload_issue_expr_idx"
  ON "agent_wakeup_requests" ("company_id", (("payload" ->> 'issueId')))
  WHERE "payload" ? 'issueId';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_step_runs_terminal_toolqueue_sweep_idx"
  ON "workflow_step_runs" ("completed_at", "id")
  WHERE "status" IN ('failed', 'completed', 'cancelled')
    AND (("metadata" -> 'toolQueue') ->> 'status') IN ('claimed', 'queued');
