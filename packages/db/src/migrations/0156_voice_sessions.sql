CREATE UNIQUE INDEX IF NOT EXISTS "collab_threads_company_channel_id_uq"
  ON "collab_threads" ("company_id", "channel_id", "id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "voice_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "channel_id" uuid,
  "thread_id" uuid,
  "agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
  "initiated_by_user_id" text NOT NULL,
  "room_name" text NOT NULL,
  "model" text NOT NULL DEFAULT 'gpt-realtime',
  "status" text NOT NULL DEFAULT 'active',
  "started_at" timestamp with time zone NOT NULL DEFAULT now(),
  "ended_at" timestamp with time zone,
  "duration_sec" integer NOT NULL DEFAULT 0,
  "input_audio_tokens" integer NOT NULL DEFAULT 0,
  "output_audio_tokens" integer NOT NULL DEFAULT 0,
  "input_text_tokens" integer NOT NULL DEFAULT 0,
  "output_text_tokens" integer NOT NULL DEFAULT 0,
  "cost_cents" integer NOT NULL DEFAULT 0,
  "summary_message_id" uuid REFERENCES "collab_messages"("id") ON DELETE SET NULL,
  "cost_event_id" uuid REFERENCES "cost_events"("id") ON DELETE SET NULL,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "voice_sessions_status_chk"
    CHECK ("status" IN ('active', 'completed', 'failed', 'cancelled')),
  CONSTRAINT "voice_sessions_channel_thread_pair_chk"
    CHECK (("channel_id" IS NULL) = ("thread_id" IS NULL)),
  CONSTRAINT "voice_sessions_thread_fk"
    FOREIGN KEY ("company_id", "channel_id", "thread_id")
    REFERENCES "collab_threads"("company_id", "channel_id", "id")
    ON DELETE SET NULL ("channel_id", "thread_id") ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "voice_sessions_company_room_uq"
  ON "voice_sessions" ("company_id", "room_name");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "voice_sessions_company_status_idx"
  ON "voice_sessions" ("company_id", "status", "started_at");
