import { api } from "./client";

export type McpGatewayTransport = "http" | "sse" | "stdio";
export type McpImportSource = "claude-user" | "claude-project" | "mcp-json" | "codex-config" | "opencode" | "gemini";
export type McpPolicyStatus = "allowed" | "requires_stdio_opt_in" | "blocked";

/** Mirrors `GatewayConnectionRow` from `GET /companies/:id/mcp-gateway/connections` (secret refs are ids, never values). */
export interface McpGatewayConnection {
  id: string;
  companyId: string;
  slug: string;
  displayName: string;
  transport: McpGatewayTransport;
  endpointUrl: string | null;
  command: string | null;
  argsJson: string[];
  headerSecretRefsJson: Record<string, string>;
  envSecretRefsJson: Record<string, string>;
  sourceCli: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Mirrors `GatewayTokenView`; the hash is never returned. */
export interface McpGatewayToken {
  id: string;
  companyId: string;
  name: string;
  agentId: string | null;
  expiresAt: string | null;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

/** `token` is the raw gateway token; it is returned exactly once (create / rotate). */
export interface McpGatewayIssuedToken {
  token: string;
  record: McpGatewayToken;
}

/** Header/env VALUES are never carried by the importer — names only. */
export interface McpImportEntry {
  source: McpImportSource;
  name: string;
  kind: "local" | "remote";
  transport: McpGatewayTransport;
  url: string | null;
  command: string | null;
  args: string[];
  envVarNames: string[];
  headerNames: string[];
  hasHeadersHelper: boolean;
  malformed: boolean;
  policyStatus: McpPolicyStatus;
  policyReason: string | null;
}

export interface McpImportPreview {
  entries: McpImportEntry[];
  malformed: boolean;
}

export interface McpImportApplyResult {
  malformed: boolean;
  created: McpGatewayConnection[];
  skipped: Array<{ name: string; reason: string }>;
}

const base = (companyId: string, suffix = "") => `/companies/${encodeURIComponent(companyId)}/mcp-gateway${suffix}`;
const part = (id: string) => encodeURIComponent(id);

export const mcpGatewayApi = {
  listConnections: async (companyId: string) =>
    (await api.get<{ connections: McpGatewayConnection[] }>(base(companyId, "/connections"))).connections,
  setEnabled: (companyId: string, id: string, enabled: boolean) =>
    api.patch<McpGatewayConnection>(base(companyId, `/connections/${part(id)}`), { enabled }),
  deleteConnection: (companyId: string, id: string) => api.delete<void>(base(companyId, `/connections/${part(id)}`)),
  previewImport: (companyId: string, source: McpImportSource, text: string) =>
    api.post<McpImportPreview>(base(companyId, "/import/preview"), { source, text }),
  applyImport: (companyId: string, source: McpImportSource, text: string, names: string[], allowStdio: boolean) =>
    api.post<McpImportApplyResult>(base(companyId, "/import/apply"), { source, text, names, allowStdio }),
  listTokens: async (companyId: string) => (await api.get<{ tokens: McpGatewayToken[] }>(base(companyId, "/tokens"))).tokens,
  createToken: (companyId: string, name: string) => api.post<McpGatewayIssuedToken>(base(companyId, "/tokens"), { name }),
  rotateToken: (companyId: string, id: string) => api.post<McpGatewayIssuedToken>(base(companyId, `/tokens/${part(id)}/rotate`), {}),
  revokeToken: (companyId: string, id: string) => api.delete<void>(base(companyId, `/tokens/${part(id)}`)),
};
