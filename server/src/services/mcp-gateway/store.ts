// Drizzle store for MCP gateway connections + gateway tokens (BB W18-A1). Secrets are stored by reference only.
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import {
  mcpGatewayConnections,
  mcpGatewayTokens,
  type Db,
  type McpGatewaySecretRefs,
  type McpGatewayTransport,
} from "@paperwork/db";
import { assertSafeMcpEgressSyntax, assertSafeMcpStdioCommand, type EgressOptions } from "./egress-policy.js";
import { isValidSlug } from "./names.js";

export const GATEWAY_TOKEN_PREFIX = "pw_mcp_";
const SECRET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface GatewayConnectionInput {
  slug: string;
  displayName: string;
  transport: McpGatewayTransport;
  endpointUrl?: string | null;
  command?: string | null;
  args?: string[];
  headerSecretRefs?: McpGatewaySecretRefs;
  envSecretRefs?: McpGatewaySecretRefs;
  sourceCli?: string | null;
  enabled?: boolean;
}

export type GatewayConnectionRow = typeof mcpGatewayConnections.$inferSelect;

/** Raw secrets must never be persisted: every ref has to be a secret id (uuid). */
function assertSecretRefs(refs: McpGatewaySecretRefs | undefined): McpGatewaySecretRefs {
  const out: McpGatewaySecretRefs = {};
  for (const [name, ref] of Object.entries(refs ?? {})) {
    if (typeof ref !== "string" || !SECRET_ID.test(ref)) throw new Error(`mcp_gateway_secret_ref_invalid:${name}`);
    out[name] = ref;
  }
  return out;
}

function validateConnection(input: GatewayConnectionInput, policy: GatewayPolicyOptions) {
  if (!isValidSlug(input.slug)) throw new Error("mcp_gateway_slug_invalid");
  if (!input.displayName.trim()) throw new Error("mcp_gateway_display_name_required");
  if (input.transport === "stdio") {
    if (!input.command || input.endpointUrl) throw new Error("mcp_gateway_transport_shape_invalid");
    assertSafeMcpStdioCommand(input.command, { env: policy.env });
    return { endpointUrl: null, command: input.command };
  }
  if (input.transport !== "http" && input.transport !== "sse") throw new Error("mcp_gateway_transport_invalid");
  if (!input.endpointUrl || input.command) throw new Error("mcp_gateway_transport_shape_invalid");
  assertSafeMcpEgressSyntax(input.endpointUrl, policy);
  return { endpointUrl: input.endpointUrl, command: null };
}

export type GatewayPolicyOptions = EgressOptions;

export async function createGatewayConnection(
  db: Db,
  companyId: string,
  input: GatewayConnectionInput,
  policy: GatewayPolicyOptions = {},
): Promise<GatewayConnectionRow> {
  const shape = validateConnection(input, policy);
  const [row] = await db
    .insert(mcpGatewayConnections)
    .values({
      companyId,
      slug: input.slug,
      displayName: input.displayName.trim(),
      transport: input.transport,
      ...shape,
      argsJson: input.args ?? [],
      headerSecretRefsJson: assertSecretRefs(input.headerSecretRefs),
      envSecretRefsJson: assertSecretRefs(input.envSecretRefs),
      sourceCli: input.sourceCli ?? null,
      enabled: input.enabled ?? true,
    })
    .returning();
  return row!;
}

export async function listGatewayConnections(db: Db, companyId: string): Promise<GatewayConnectionRow[]> {
  return db
    .select()
    .from(mcpGatewayConnections)
    .where(and(eq(mcpGatewayConnections.companyId, companyId), isNull(mcpGatewayConnections.deletedAt)))
    .orderBy(mcpGatewayConnections.slug);
}

export async function getGatewayConnection(db: Db, companyId: string, id: string) {
  const [row] = await db
    .select()
    .from(mcpGatewayConnections)
    .where(and(eq(mcpGatewayConnections.id, id), eq(mcpGatewayConnections.companyId, companyId), isNull(mcpGatewayConnections.deletedAt)))
    .limit(1);
  return row ?? null;
}

/** Re-validates the merged record so an update can never bypass the SSRF/stdio guards. */
export async function updateGatewayConnection(
  db: Db,
  companyId: string,
  id: string,
  patch: Partial<GatewayConnectionInput>,
  policy: GatewayPolicyOptions = {},
): Promise<GatewayConnectionRow | null> {
  const current = await getGatewayConnection(db, companyId, id);
  if (!current) return null;
  const merged: GatewayConnectionInput = {
    slug: patch.slug ?? current.slug,
    displayName: patch.displayName ?? current.displayName,
    transport: patch.transport ?? current.transport,
    endpointUrl: "endpointUrl" in patch ? patch.endpointUrl : current.endpointUrl,
    command: "command" in patch ? patch.command : current.command,
  };
  const shape = validateConnection(merged, policy);
  const [row] = await db
    .update(mcpGatewayConnections)
    .set({
      slug: merged.slug,
      displayName: merged.displayName.trim(),
      transport: merged.transport,
      ...shape,
      ...(patch.args ? { argsJson: patch.args } : {}),
      ...(patch.headerSecretRefs ? { headerSecretRefsJson: assertSecretRefs(patch.headerSecretRefs) } : {}),
      ...(patch.envSecretRefs ? { envSecretRefsJson: assertSecretRefs(patch.envSecretRefs) } : {}),
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      updatedAt: new Date(),
    })
    .where(and(eq(mcpGatewayConnections.id, id), eq(mcpGatewayConnections.companyId, companyId)))
    .returning();
  return row ?? null;
}

export async function softDeleteGatewayConnection(db: Db, companyId: string, id: string): Promise<boolean> {
  const rows = await db
    .update(mcpGatewayConnections)
    .set({ deletedAt: new Date(), enabled: false, updatedAt: new Date() })
    .where(and(eq(mcpGatewayConnections.id, id), eq(mcpGatewayConnections.companyId, companyId), isNull(mcpGatewayConnections.deletedAt)))
    .returning({ id: mcpGatewayConnections.id });
  return rows.length > 0;
}

// ---- tokens ----

export function hashGatewayToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function generateRawGatewayToken(): string {
  return `${GATEWAY_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export interface CreateGatewayTokenInput {
  name: string;
  agentId?: string | null;
  scope?: Record<string, unknown>;
  expiresAt?: Date | null;
}

export type GatewayTokenView = Omit<typeof mcpGatewayTokens.$inferSelect, "tokenHash">;

function toView(row: typeof mcpGatewayTokens.$inferSelect): GatewayTokenView {
  const { tokenHash: _omit, ...view } = row;
  return view;
}

/** The raw token is returned exactly once; only its SHA-256 hex is persisted. */
export async function createGatewayToken(
  db: Db,
  companyId: string,
  input: CreateGatewayTokenInput,
): Promise<{ token: string; record: GatewayTokenView }> {
  if (!input.name.trim()) throw new Error("mcp_gateway_token_name_required");
  const token = generateRawGatewayToken();
  const [row] = await db
    .insert(mcpGatewayTokens)
    .values({
      companyId,
      name: input.name.trim(),
      tokenHash: hashGatewayToken(token),
      agentId: input.agentId ?? null,
      scopeJson: input.scope ?? {},
      expiresAt: input.expiresAt ?? null,
    })
    .returning();
  return { token, record: toView(row!) };
}

/** Exact-hash lookup (unique index, no raw-token comparison); revoked/expired tokens are rejected. */
export async function lookupActiveGatewayToken(db: Db, rawToken: string, now: Date = new Date()) {
  if (!rawToken.startsWith(GATEWAY_TOKEN_PREFIX)) return null;
  const [row] = await db
    .select()
    .from(mcpGatewayTokens)
    .where(eq(mcpGatewayTokens.tokenHash, hashGatewayToken(rawToken)))
    .limit(1);
  if (!row || row.revokedAt) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return null;
  await db.update(mcpGatewayTokens).set({ lastUsedAt: now }).where(eq(mcpGatewayTokens.id, row.id));
  return toView(row);
}

export async function revokeGatewayToken(db: Db, companyId: string, id: string): Promise<boolean> {
  const rows = await db
    .update(mcpGatewayTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(mcpGatewayTokens.id, id), eq(mcpGatewayTokens.companyId, companyId), isNull(mcpGatewayTokens.revokedAt)))
    .returning({ id: mcpGatewayTokens.id });
  return rows.length > 0;
}

/** Atomically revokes the old token and issues a replacement with the same name/scope/agent. */
export async function rotateGatewayToken(db: Db, companyId: string, id: string) {
  return db.transaction(async (tx) => {
    const [old] = await tx
      .select()
      .from(mcpGatewayTokens)
      .where(and(eq(mcpGatewayTokens.id, id), eq(mcpGatewayTokens.companyId, companyId), isNull(mcpGatewayTokens.revokedAt)))
      .for("update");
    if (!old) return null;
    await tx.update(mcpGatewayTokens).set({ revokedAt: new Date() }).where(eq(mcpGatewayTokens.id, id));
    const token = generateRawGatewayToken();
    const [row] = await tx
      .insert(mcpGatewayTokens)
      .values({
        companyId, name: old.name, tokenHash: hashGatewayToken(token), agentId: old.agentId,
        scopeJson: old.scopeJson, expiresAt: old.expiresAt,
      })
      .returning();
    return { token, record: toView(row!) };
  });
}

export async function listGatewayTokens(db: Db, companyId: string): Promise<GatewayTokenView[]> {
  const rows = await db
    .select()
    .from(mcpGatewayTokens)
    .where(eq(mcpGatewayTokens.companyId, companyId))
    .orderBy(desc(mcpGatewayTokens.createdAt));
  return rows.map(toView);
}
