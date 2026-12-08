DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approvals_company_id_uq'
      AND conrelid = 'public.approvals'::regclass
  ) THEN
    ALTER TABLE "approvals"
      ADD CONSTRAINT "approvals_company_id_uq" UNIQUE ("company_id", "id");
  END IF;
END
$$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "approval_grant_scopes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "approval_id" uuid,
  "decision" text NOT NULL,
  "scope" text NOT NULL,
  "session_key" text,
  "tool_name" text NOT NULL,
  "prefix_tokens" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "protected_write" boolean NOT NULL DEFAULT false,
  "requirement_id" text,
  "granted_by_user_id" text,
  "expires_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_grant_scopes_company_approval_fk'
      AND conrelid = 'public.approval_grant_scopes'::regclass
  ) THEN
    ALTER TABLE "approval_grant_scopes"
      ADD CONSTRAINT "approval_grant_scopes_company_approval_fk"
      FOREIGN KEY ("company_id", "approval_id")
      REFERENCES "approvals"("company_id", "id")
      ON DELETE SET NULL ("approval_id");
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_grant_scopes_decision_scope_check'
      AND conrelid = 'public.approval_grant_scopes'::regclass
  ) THEN
    ALTER TABLE "approval_grant_scopes"
      ADD CONSTRAINT "approval_grant_scopes_decision_scope_check"
      CHECK (
        ("decision" = 'approved' AND "scope" = 'once')
        OR ("decision" = 'approvedForSession' AND "scope" = 'session')
        OR ("decision" = 'approvedPolicyAmendment' AND "scope" = 'localPersistent')
        OR ("decision" = 'denied' AND "scope" = 'once')
      );
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_grant_scopes_session_key_check'
      AND conrelid = 'public.approval_grant_scopes'::regclass
  ) THEN
    ALTER TABLE "approval_grant_scopes"
      ADD CONSTRAINT "approval_grant_scopes_session_key_check"
      CHECK ("scope" <> 'session' OR ("session_key" IS NOT NULL AND btrim("session_key") <> ''));
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_grant_scopes_protected_write_check'
      AND conrelid = 'public.approval_grant_scopes'::regclass
  ) THEN
    ALTER TABLE "approval_grant_scopes"
      ADD CONSTRAINT "approval_grant_scopes_protected_write_check"
      CHECK (NOT "protected_write" OR "scope" = 'once');
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_grant_scopes_tool_name_check'
      AND conrelid = 'public.approval_grant_scopes'::regclass
  ) THEN
    ALTER TABLE "approval_grant_scopes"
      ADD CONSTRAINT "approval_grant_scopes_tool_name_check"
      CHECK (btrim("tool_name") <> '' AND jsonb_typeof("prefix_tokens") = 'array');
  END IF;
END
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "approval_grant_scopes_company_session_active_idx"
  ON "approval_grant_scopes" ("company_id", "session_key", "tool_name")
  WHERE "scope" = 'session' AND "revoked_at" IS NULL AND "decision" <> 'denied';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "approval_grant_scopes_company_persistent_active_idx"
  ON "approval_grant_scopes" ("company_id", "tool_name")
  WHERE "scope" = 'localPersistent' AND "revoked_at" IS NULL AND "decision" <> 'denied';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "approval_grant_scopes_company_approval_idx"
  ON "approval_grant_scopes" ("company_id", "approval_id")
  WHERE "approval_id" IS NOT NULL;
