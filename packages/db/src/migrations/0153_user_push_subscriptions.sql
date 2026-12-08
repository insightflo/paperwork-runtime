CREATE TABLE IF NOT EXISTS "user_push_subscriptions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "endpoint" text NOT NULL,
  "p256dh" text NOT NULL,
  "auth" text NOT NULL,
  "notification_level" text NOT NULL DEFAULT 'mentions',
  "muted_until" timestamp with time zone,
  "user_agent" text,
  "last_delivered_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_push_subscriptions_company_user_endpoint_uq'
      AND conrelid = 'public.user_push_subscriptions'::regclass
  ) THEN
    ALTER TABLE "user_push_subscriptions"
      ADD CONSTRAINT "user_push_subscriptions_company_user_endpoint_uq"
      UNIQUE ("company_id", "user_id", "endpoint");
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_push_subscriptions_endpoint_https_check'
      AND conrelid = 'public.user_push_subscriptions'::regclass
  ) THEN
    ALTER TABLE "user_push_subscriptions"
      ADD CONSTRAINT "user_push_subscriptions_endpoint_https_check"
      CHECK (char_length("endpoint") <= 2048 AND "endpoint" ~ '^https://');
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_push_subscriptions_non_blank_fields_check'
      AND conrelid = 'public.user_push_subscriptions'::regclass
  ) THEN
    ALTER TABLE "user_push_subscriptions"
      ADD CONSTRAINT "user_push_subscriptions_non_blank_fields_check"
      CHECK (btrim("user_id") <> '' AND btrim("p256dh") <> '' AND btrim("auth") <> '');
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_push_subscriptions_notification_level_check'
      AND conrelid = 'public.user_push_subscriptions'::regclass
  ) THEN
    ALTER TABLE "user_push_subscriptions"
      ADD CONSTRAINT "user_push_subscriptions_notification_level_check"
      CHECK ("notification_level" IN ('all', 'mentions', 'muted'));
  END IF;
END
$$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "user_push_subscriptions_company_active_endpoint_uq"
  ON "user_push_subscriptions" ("company_id", "endpoint")
  WHERE "revoked_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_push_subscriptions_company_user_active_idx"
  ON "user_push_subscriptions" ("company_id", "user_id")
  WHERE "revoked_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_push_subscriptions_company_active_level_idx"
  ON "user_push_subscriptions" ("company_id", "notification_level")
  WHERE "revoked_at" IS NULL;
