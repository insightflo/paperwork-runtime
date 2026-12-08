CREATE INDEX IF NOT EXISTS "personal_endpoint_tasks_collab_thread_fk_idx"
  ON "personal_endpoint_tasks" ("company_id", "collab_channel_id", "collab_thread_id")
  WHERE "collab_thread_id" IS NOT NULL;
