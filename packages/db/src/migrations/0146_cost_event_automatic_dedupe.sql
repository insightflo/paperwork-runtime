-- 0145: Durable idempotency identity for automatic heartbeat cost aggregates.
-- Nullable so manually posted cost events for the same run remain independent.
ALTER TABLE "cost_events" ADD COLUMN IF NOT EXISTS "automatic_dedupe_key" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cost_events_automatic_dedupe_key_uniq"
  ON "cost_events" ("automatic_dedupe_key");
