-- BB W17-A: nullable RFC 9449 DPoP key binding (JWK thumbprint) for endpoint bots and client terminals.
-- Strictly additive and idempotent; NULL keeps the legacy bearer-only behaviour.
ALTER TABLE "personal_endpoint_bots" ADD COLUMN IF NOT EXISTS "dpop_jkt" text;
--> statement-breakpoint
ALTER TABLE "client_terminals" ADD COLUMN IF NOT EXISTS "dpop_jkt" text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'personal_endpoint_bots_dpop_jkt_check') THEN
    ALTER TABLE "personal_endpoint_bots" ADD CONSTRAINT "personal_endpoint_bots_dpop_jkt_check"
      CHECK ("dpop_jkt" IS NULL OR "dpop_jkt" ~ '^[A-Za-z0-9_-]{43}$');
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_terminals_dpop_jkt_check') THEN
    ALTER TABLE "client_terminals" ADD CONSTRAINT "client_terminals_dpop_jkt_check"
      CHECK ("dpop_jkt" IS NULL OR "dpop_jkt" ~ '^[A-Za-z0-9_-]{43}$');
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_personal_endpoint_bots_company_dpop_jkt"
  ON "personal_endpoint_bots" ("company_id", "dpop_jkt") WHERE "dpop_jkt" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_client_terminals_company_dpop_jkt"
  ON "client_terminals" ("company_id", "dpop_jkt") WHERE "dpop_jkt" IS NOT NULL;
