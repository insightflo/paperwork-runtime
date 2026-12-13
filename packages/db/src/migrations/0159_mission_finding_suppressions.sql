CREATE UNIQUE INDEX IF NOT EXISTS "missions_company_id_id_uq"
  ON "missions" ("company_id", "id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mission_finding_suppressions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "mission_id" uuid NOT NULL,
  "finding_code" text NOT NULL,
  "finding_key" text NOT NULL DEFAULT '',
  "suppressed_until" timestamp with time zone NOT NULL,
  "reason" text,
  "created_by_actor_type" text NOT NULL DEFAULT 'system',
  "created_by_actor_id" text,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "mission_finding_suppressions_code_chk"
    CHECK ("finding_code" ~ '^[a-z0-9_]{1,120}$'),
  CONSTRAINT "mission_finding_suppressions_key_len_chk"
    CHECK (length("finding_key") <= 256),
  CONSTRAINT "mission_finding_suppressions_actor_type_chk"
    CHECK ("created_by_actor_type" IN ('user', 'agent', 'system')),
  CONSTRAINT "mission_finding_suppressions_mission_tenant_fk"
    FOREIGN KEY ("company_id", "mission_id")
    REFERENCES "missions"("company_id", "id")
    ON DELETE CASCADE ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mission_finding_suppressions_scope_uq"
  ON "mission_finding_suppressions" ("company_id", "mission_id", "finding_code", "finding_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mission_finding_suppressions_active"
  ON "mission_finding_suppressions" ("company_id", "mission_id", "suppressed_until")
  WHERE "revoked_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mission_finding_suppressions_expiry"
  ON "mission_finding_suppressions" ("suppressed_until");
