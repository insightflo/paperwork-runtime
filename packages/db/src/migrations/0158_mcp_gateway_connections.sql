CREATE TABLE IF NOT EXISTS "mcp_gateway_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "slug" text NOT NULL,
  "display_name" text NOT NULL,
  "transport" text NOT NULL,
  "endpoint_url" text,
  "command" text,
  "args_json" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "header_secret_refs_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "env_secret_refs_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "source_cli" text,
  "enabled" boolean NOT NULL DEFAULT true,
  "deleted_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "mcp_gateway_connections_transport_chk"
    CHECK ("transport" IN ('http', 'sse', 'stdio')),
  CONSTRAINT "mcp_gateway_connections_transport_shape_chk"
    CHECK (
      ("transport" IN ('http', 'sse') AND "endpoint_url" IS NOT NULL AND "endpoint_url" ~* '^https?://' AND "command" IS NULL)
      OR ("transport" = 'stdio' AND "command" IS NOT NULL AND "endpoint_url" IS NULL)
    )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_gateway_connections_company_slug_uq"
  ON "mcp_gateway_connections" ("company_id", "slug") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mcp_gw_conn_company_enabled"
  ON "mcp_gateway_connections" ("company_id", "enabled") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_gateway_tokens" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "token_hash" text NOT NULL UNIQUE,
  "agent_id" uuid,
  "scope_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "revoked_at" timestamp with time zone,
  "expires_at" timestamp with time zone,
  "last_used_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mcp_gw_tokens_company_active"
  ON "mcp_gateway_tokens" ("company_id", "revoked_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_gateway_legacy_sessions" (
  "id_hash" text PRIMARY KEY NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "token_id" uuid REFERENCES "mcp_gateway_tokens"("id") ON DELETE CASCADE,
  "view_key" text NOT NULL,
  "protocol_version" text NOT NULL,
  "client_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "last_used_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mcp_gw_legacy_company_lru"
  ON "mcp_gateway_legacy_sessions" ("company_id", "last_used_at");
