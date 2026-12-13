CREATE UNIQUE INDEX IF NOT EXISTS "agents_company_id_id_uq"
  ON "agents" ("company_id", "id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_memory_facts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "agent_id" uuid NOT NULL,
  "scope_kind" text NOT NULL DEFAULT 'company',
  "scope_id" text NOT NULL DEFAULT '',
  "memory_key" text NOT NULL,
  "value" text NOT NULL,
  "importance" text NOT NULL DEFAULT 'normal',
  "score_hint" real,
  "access_count" integer NOT NULL DEFAULT 0,
  "last_accessed_at" timestamp with time zone NOT NULL DEFAULT now(),
  "expires_at" timestamp with time zone,
  "source_message_id" uuid,
  "source" text NOT NULL DEFAULT 'agent',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "agent_memory_facts_scope_kind_chk"
    CHECK ("scope_kind" IN ('company', 'project', 'mission', 'thread', 'agent')),
  CONSTRAINT "agent_memory_facts_importance_chk"
    CHECK ("importance" IN ('low', 'normal', 'high', 'critical')),
  CONSTRAINT "agent_memory_facts_key_len_chk"
    CHECK (length("memory_key") BETWEEN 1 AND 200),
  CONSTRAINT "agent_memory_facts_scope_id_len_chk"
    CHECK (length("scope_id") <= 200),
  CONSTRAINT "agent_memory_facts_access_count_chk"
    CHECK ("access_count" >= 0),
  CONSTRAINT "agent_memory_facts_score_hint_chk"
    CHECK ("score_hint" IS NULL OR ("score_hint" >= -1000000 AND "score_hint" <= 1000000)),
  CONSTRAINT "agent_memory_facts_agent_tenant_fk"
    FOREIGN KEY ("company_id", "agent_id")
    REFERENCES "agents"("company_id", "id")
    ON DELETE CASCADE ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_memory_facts_scope_key_uq"
  ON "agent_memory_facts" ("company_id", "agent_id", "scope_kind", "scope_id", "memory_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memory_facts_recall"
  ON "agent_memory_facts" ("company_id", "agent_id", "scope_kind", "scope_id", "importance", "last_accessed_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_memory_facts_expiry"
  ON "agent_memory_facts" ("expires_at")
  WHERE "expires_at" IS NOT NULL;
