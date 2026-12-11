// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/import/contract.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export const MCP_GATEWAY_TRANSPORTS = ["http", "sse", "stdio"] as const;
export type McpGatewayTransport = (typeof MCP_GATEWAY_TRANSPORTS)[number];

/** Secret *references* only (secret ids); raw header/env values are never persisted here. */
export type McpGatewaySecretRefs = Record<string, string>;

export const mcpGatewayConnections = pgTable(
  "mcp_gateway_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    displayName: text("display_name").notNull(),
    transport: text("transport").$type<McpGatewayTransport>().notNull(),
    endpointUrl: text("endpoint_url"),
    command: text("command"),
    argsJson: jsonb("args_json").$type<string[]>().notNull().default([]),
    headerSecretRefsJson: jsonb("header_secret_refs_json")
      .$type<McpGatewaySecretRefs>()
      .notNull()
      .default({}),
    envSecretRefsJson: jsonb("env_secret_refs_json")
      .$type<McpGatewaySecretRefs>()
      .notNull()
      .default({}),
    sourceCli: text("source_cli"),
    enabled: boolean("enabled").notNull().default(true),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    transportCheck: check(
      "mcp_gateway_connections_transport_chk",
      sql`${t.transport} IN ('http', 'sse', 'stdio')`,
    ),
    transportShapeCheck: check(
      "mcp_gateway_connections_transport_shape_chk",
      sql`(${t.transport} IN ('http', 'sse') AND ${t.endpointUrl} IS NOT NULL AND ${t.endpointUrl} ~* '^https?://' AND ${t.command} IS NULL) OR (${t.transport} = 'stdio' AND ${t.command} IS NOT NULL AND ${t.endpointUrl} IS NULL)`,
    ),
    companySlugUq: uniqueIndex("mcp_gateway_connections_company_slug_uq")
      .on(t.companyId, t.slug)
      .where(sql`${t.deletedAt} IS NULL`),
    companyEnabledIdx: index("idx_mcp_gw_conn_company_enabled")
      .on(t.companyId, t.enabled)
      .where(sql`${t.deletedAt} IS NULL`),
  }),
);

export const mcpGatewayTokens = pgTable(
  "mcp_gateway_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    agentId: uuid("agent_id"),
    scopeJson: jsonb("scope_json").$type<Record<string, unknown>>().notNull().default({}),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    companyActiveIdx: index("idx_mcp_gw_tokens_company_active").on(t.companyId, t.revokedAt),
  }),
);

export const mcpGatewayLegacySessions = pgTable(
  "mcp_gateway_legacy_sessions",
  {
    idHash: text("id_hash").primaryKey(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    tokenId: uuid("token_id").references(() => mcpGatewayTokens.id, { onDelete: "cascade" }),
    viewKey: text("view_key").notNull(),
    protocolVersion: text("protocol_version").notNull(),
    clientJson: jsonb("client_json").$type<Record<string, unknown>>().notNull().default({}),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    companyLruIdx: index("idx_mcp_gw_legacy_company_lru").on(t.companyId, t.lastUsedAt),
  }),
);
