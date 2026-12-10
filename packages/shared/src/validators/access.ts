import { z } from "zod";
import type { PermissionScope } from "../types/access.js";
import {
  AGENT_ADAPTER_TYPES,
  INVITE_JOIN_TYPES,
  JOIN_REQUEST_STATUSES,
  JOIN_REQUEST_TYPES,
  PERMISSION_KEYS,
} from "../constants.js";

export const permissionScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("company") }).strict(),
  z.object({ kind: z.literal("project"), projectId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("agent_subtree"), rootAgentId: z.string().uuid() }).strict(),
]);

export const COMPANY_PERMISSION_SCOPE_KEY = "company" as const;

export function toPermissionScopeKey(scope: PermissionScope | null | undefined): string {
  if (!scope || scope.kind === "company") return COMPANY_PERMISSION_SCOPE_KEY;
  if (scope.kind === "project") return `project:${scope.projectId.toLowerCase()}`;
  return `agent_subtree:${scope.rootAgentId.toLowerCase()}`;
}

export function normalizePermissionScope(raw: unknown): { scope: PermissionScope | null; scopeKey: string } {
  if (raw === null || raw === undefined) {
    return { scope: null, scopeKey: COMPANY_PERMISSION_SCOPE_KEY };
  }
  const parsed = permissionScopeSchema.parse(raw);
  if (parsed.kind === "company") {
    return { scope: null, scopeKey: COMPANY_PERMISSION_SCOPE_KEY };
  }
  const scope: PermissionScope = parsed.kind === "project"
    ? { kind: "project", projectId: parsed.projectId.toLowerCase() }
    : { kind: "agent_subtree", rootAgentId: parsed.rootAgentId.toLowerCase() };
  return { scope, scopeKey: toPermissionScopeKey(scope) };
}

function validUuid(value: string): boolean {
  return z.string().uuid().safeParse(value).success;
}

export function parsePermissionScopeKey(scopeKey: string): PermissionScope | null | "invalid" {
  if (scopeKey === COMPANY_PERMISSION_SCOPE_KEY) return null;
  if (scopeKey.startsWith("project:")) {
    const projectId = scopeKey.slice("project:".length);
    return validUuid(projectId) ? { kind: "project", projectId: projectId.toLowerCase() } : "invalid";
  }
  if (scopeKey.startsWith("agent_subtree:")) {
    const rootAgentId = scopeKey.slice("agent_subtree:".length);
    return validUuid(rootAgentId) ? { kind: "agent_subtree", rootAgentId: rootAgentId.toLowerCase() } : "invalid";
  }
  return "invalid";
}

type PermissionGrantsInput = {
  grants: Array<{ permissionKey: string; scope?: PermissionScope | null }>;
};

function rejectDuplicateGrantScopes(data: PermissionGrantsInput, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  data.grants.forEach((grant, index) => {
    const scopeKey = toPermissionScopeKey(grant.scope);
    const dedupeKey = `${grant.permissionKey}\u0000${scopeKey}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      return;
    }
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["grants", index, "scope"],
      message: `duplicate grant for permissionKey/scopeKey: ${grant.permissionKey}/${scopeKey}`,
    });
  });
}

export const createCompanyInviteSchema = z.object({
  allowedJoinTypes: z.enum(INVITE_JOIN_TYPES).default("both"),
  targetEmail: z.string().trim().email().max(320).optional().nullable(),
  defaultsPayload: z.record(z.string(), z.unknown()).optional().nullable(),
  agentMessage: z.string().max(4000).optional().nullable(),
  expiresInHours: z.number().int().min(1).max(168).optional(),
  humanRole: z.enum(["admin", "member", "viewer"]).optional(),
});

export type CreateCompanyInvite = z.infer<typeof createCompanyInviteSchema>;

export const acceptInviteSchema = z.object({
  requestType: z.enum(JOIN_REQUEST_TYPES),
  agentName: z.string().min(1).max(120).optional(),
  adapterType: z.enum(AGENT_ADAPTER_TYPES).optional(),
  capabilities: z.string().max(4000).optional().nullable(),
  agentDefaultsPayload: z.record(z.string(), z.unknown()).optional().nullable(),
  // Optional webhook join compatibility fields accepted at top level.
  responsesWebhookUrl: z.string().max(4000).optional().nullable(),
  responsesWebhookMethod: z.string().max(32).optional().nullable(),
  responsesWebhookHeaders: z.record(z.string(), z.unknown()).optional().nullable(),
  paperclipApiUrl: z.string().max(4000).optional().nullable(),
  webhookAuthHeader: z.string().max(4000).optional().nullable(),
});

export type AcceptInvite = z.infer<typeof acceptInviteSchema>;

export const listJoinRequestsQuerySchema = z.object({
  status: z.enum(JOIN_REQUEST_STATUSES).optional(),
  requestType: z.enum(JOIN_REQUEST_TYPES).optional(),
});

export type ListJoinRequestsQuery = z.infer<typeof listJoinRequestsQuerySchema>;

export const claimJoinRequestApiKeySchema = z.object({
  claimSecret: z.string().min(16).max(256),
});

export type ClaimJoinRequestApiKey = z.infer<typeof claimJoinRequestApiKeySchema>;

export const boardCliAuthAccessLevelSchema = z.enum([
  "board",
  "instance_admin_required",
]);

export type BoardCliAuthAccessLevel = z.infer<typeof boardCliAuthAccessLevelSchema>;

export const createCliAuthChallengeSchema = z.object({
  command: z.string().min(1).max(240),
  clientName: z.string().max(120).optional().nullable(),
  requestedAccess: boardCliAuthAccessLevelSchema.default("board"),
  requestedCompanyId: z.string().uuid().optional().nullable(),
});

export type CreateCliAuthChallenge = z.infer<typeof createCliAuthChallengeSchema>;

export const resolveCliAuthChallengeSchema = z.object({
  token: z.string().min(16).max(256),
  reviewAcknowledged: z.literal(true).optional(),
});

export type ResolveCliAuthChallenge = z.infer<typeof resolveCliAuthChallengeSchema>;

export const updateMemberPermissionsSchema = z.object({
  grants: z.array(
    z.object({
      permissionKey: z.enum(PERMISSION_KEYS),
      scope: permissionScopeSchema.nullable().optional(),
    }),
  ),
}).superRefine(rejectDuplicateGrantScopes);

export type UpdateMemberPermissions = z.infer<typeof updateMemberPermissionsSchema>;

export const searchCompanyUsersQuerySchema = z.object({
  q: z.string().trim().max(120).default(""),
  limit: z.coerce.number().int().catch(10).transform((value) => Math.min(Math.max(value, 1), 25)),
});

export type SearchCompanyUsersQuery = z.infer<typeof searchCompanyUsersQuerySchema>;

export const addCompanyMemberSchema = z.object({
  userId: z.string().trim().min(1).max(256),
});

export type AddCompanyMember = z.infer<typeof addCompanyMemberSchema>;

export const updateUserCompanyAccessSchema = z.object({
  companyIds: z.array(z.string().uuid()).default([]),
});

export type UpdateUserCompanyAccess = z.infer<typeof updateUserCompanyAccessSchema>;

export const adminApproveUserSchema = z.object({
  companyId: z.string().uuid(),
  role: z.enum(["viewer", "member", "admin", "owner"]).default("viewer"),
  reactivateSuspended: z.boolean().optional(),
});
export type AdminApproveUser = z.infer<typeof adminApproveUserSchema>;

export const adminListUsersQuerySchema = z.object({
  status: z.enum(["all", "pending", "suspended", "active"]).optional(),
  search: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
export type AdminListUsersQuery = z.infer<typeof adminListUsersQuerySchema>;

// --- Permission groups (Phase 1: shared shapes consumed by Phase 2 routes) ---

// Group/member status is intentionally active|suspended (no pending); canUser only honors active.
const groupStatusEnum = z.enum(["active", "suspended"]);

export const createPermissionGroupSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional().nullable(),
  status: groupStatusEnum.default("active"),
});
export type CreatePermissionGroup = z.infer<typeof createPermissionGroupSchema>;

export const updatePermissionGroupSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).optional().nullable(),
  status: groupStatusEnum.optional(),
});
export type UpdatePermissionGroup = z.infer<typeof updatePermissionGroupSchema>;

export const updatePermissionGroupMembersSchema = z.object({
  addUserIds: z.array(z.string()).default([]),
  removeUserIds: z.array(z.string()).default([]),
});
export type UpdatePermissionGroupMembers = z.infer<typeof updatePermissionGroupMembersSchema>;

export const updatePermissionGroupGrantsSchema = z.object({
  grants: z.array(
    z.object({
      permissionKey: z.enum(PERMISSION_KEYS),
      scope: permissionScopeSchema.nullable().optional(),
    }),
  ),
}).superRefine(rejectDuplicateGrantScopes);
export type UpdatePermissionGroupGrants = z.infer<typeof updatePermissionGroupGrantsSchema>;
