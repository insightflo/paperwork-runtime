-- 0151: Link durable endpoint tasks to collab threads and claim replies at most once.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'collab_threads_company_channel_id_uq'
      AND conrelid = '"collab_threads"'::regclass
  ) THEN
    ALTER TABLE "collab_threads"
      ADD CONSTRAINT "collab_threads_company_channel_id_uq"
      UNIQUE ("company_id", "channel_id", "id");
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "personal_endpoint_tasks" ADD COLUMN IF NOT EXISTS "collab_channel_id" uuid;
--> statement-breakpoint
ALTER TABLE "personal_endpoint_tasks" ADD COLUMN IF NOT EXISTS "collab_thread_id" uuid;
--> statement-breakpoint
ALTER TABLE "personal_endpoint_tasks" ADD COLUMN IF NOT EXISTS "reply_posted_at" timestamp with time zone;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'personal_endpoint_tasks_thread_link_check'
      AND conrelid = '"personal_endpoint_tasks"'::regclass
  ) THEN
    ALTER TABLE "personal_endpoint_tasks"
      ADD CONSTRAINT "personal_endpoint_tasks_thread_link_check"
      CHECK ((("collab_channel_id" IS NULL AND "collab_thread_id" IS NULL) OR ("collab_channel_id" IS NOT NULL AND "collab_thread_id" IS NOT NULL)));
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'personal_endpoint_tasks_collab_thread_fk'
      AND conrelid = '"personal_endpoint_tasks"'::regclass
  ) THEN
    ALTER TABLE "personal_endpoint_tasks"
      ADD CONSTRAINT "personal_endpoint_tasks_collab_thread_fk"
      FOREIGN KEY ("company_id", "collab_channel_id", "collab_thread_id")
      REFERENCES "public"."collab_threads"("company_id", "channel_id", "id")
      ON DELETE SET NULL ("collab_channel_id", "collab_thread_id") ON UPDATE NO ACTION;
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "personal_endpoint_tasks_thread_reply_idx" ON "personal_endpoint_tasks" USING btree ("company_id", "collab_thread_id", "task_id") WHERE "collab_thread_id" IS NOT NULL AND "reply_posted_at" IS NULL;
