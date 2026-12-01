-- P0-12/14 lifetime contract: one pending mission human card per mission, kind and logical target.
-- 0129's mission-wide partial unique index is replaced; applied migrations are immutable.
DROP INDEX IF EXISTS "operator_decisions_pending_mission_human_input_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "operator_decisions_pending_mission_human_input_uq" ON "operator_decisions" USING btree (
  "company_id",
  ("source_context" ->> 'missionId'),
  COALESCE(NULLIF("source_context" ->> 'decisionKind', ''), 'legacy'),
  COALESCE(
    NULLIF("source_context" ->> 'humanCardTargetKey', ''),
    CASE
      WHEN "source_context" #>> '{targetSnapshot,stepRunId}' IS NOT NULL THEN 'step:' || ("source_context" #>> '{targetSnapshot,stepRunId}')
      WHEN "source_context" #>> '{targetSnapshot,issueId}' IS NOT NULL THEN 'issue:' || ("source_context" #>> '{targetSnapshot,issueId}') ||
        CASE WHEN NULLIF("source_context" ->> 'decisionPoint', '') IS NOT NULL THEN ':choice:' || ("source_context" ->> 'decisionPoint') ELSE '' END
      WHEN "source_context" #>> '{targetSnapshot,workflowRunId}' IS NOT NULL THEN 'run:' || ("source_context" #>> '{targetSnapshot,workflowRunId}') ||
        CASE WHEN NULLIF("source_context" ->> 'decisionPoint', '') IS NOT NULL THEN ':choice:' || ("source_context" ->> 'decisionPoint') ELSE '' END
      WHEN NULLIF("source_context" ->> 'workflowRunId', '') IS NOT NULL THEN 'run:' || ("source_context" ->> 'workflowRunId') ||
        CASE WHEN NULLIF("source_context" ->> 'decisionPoint', '') IS NOT NULL THEN ':choice:' || ("source_context" ->> 'decisionPoint') ELSE '' END
      WHEN NULLIF("source_context" ->> 'decisionPoint', '') IS NOT NULL THEN 'choice:' || ("source_context" ->> 'decisionPoint')
      ELSE ''
    END
  )
) WHERE "operator_decisions"."source_type" = 'mission_owner_human_input' and "operator_decisions"."status" = 'pending';
