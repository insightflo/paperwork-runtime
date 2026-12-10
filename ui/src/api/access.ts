import type {
  AgentAdapterType,
  CompanyMembership,
  JoinRequest,
  PermissionKey,
  PermissionScope,
  PrincipalPermissionGrant,
} from "@paperwork/shared";
import type { CompanyUserSearchResult } from "@paperwork/shared";
import { api } from "./client";

type InviteSummary = {
  id: string;
  companyId: string | null;
  inviteType: "company_join" | "bootstrap_ceo";
  allowedJoinTypes: "human" | "agent" | "both";
  expiresAt: string;
  onboardingPath?: string;
  onboardingUrl?: string;
  onboardingTextPath?: string;
  onboardingTextUrl?: string;
  skillIndexPath?: string;
  skillIndexUrl?: string;
  inviteMessage?: string | null;
};

type AcceptInviteInput =
  | { requestType: "human" }
  | {
    requestType: "agent";
    agentName: string;
    adapterType?: AgentAdapterType;
    capabilities?: string | null;
    agentDefaultsPayload?: Record<string, unknown> | null;
  };

type AgentJoinRequestAccepted = JoinRequest & {
  claimSecret: string;
  claimApiKeyPath: string;
  onboarding?: Record<string, unknown>;
  diagnostics?: Array<{
    code: string;
    level: "info" | "warn";
    message: string;
    hint?: string;
  }>;
};

type InviteOnboardingManifest = {
  invite: InviteSummary;
  onboarding: {
    inviteMessage?: string | null;
    connectivity?: {
      guidance?: string;
      connectionCandidates?: string[];
      testResolutionEndpoint?: {
        method?: string;
        path?: string;
        url?: string;
      };
    };
    textInstructions?: {
      url?: string;
    };
  };
};

type BoardClaimStatus = {
  status: "available" | "claimed" | "expired";
  requiresSignIn: boolean;
  expiresAt: string | null;
  claimedByUserId: string | null;
};

type CliAuthChallengeStatus = {
  id: string;
  status: "pending" | "approved" | "cancelled" | "expired";
  command: string;
  clientName: string | null;
  requestedAccess: "board" | "instance_admin_required";
  requestedCompanyId: string | null;
  requestedCompanyName: string | null;
  approvedAt: string | null;
  cancelledAt: string | null;
  expiresAt: string;
  approvedByUser: { id: string; name: string; email: string } | null;
  requiresSignIn: boolean;
  canApprove: boolean;
  currentUserId: string | null;
};

type CompanyInviteCreated = {
  id: string;
  token: string;
  inviteUrl: string;
  expiresAt: string;
  allowedJoinTypes: "human" | "agent" | "both";
  onboardingTextPath?: string;
  onboardingTextUrl?: string;
  inviteMessage?: string | null;
};

export type AccessGrantInput = {
  permissionKey: PermissionKey;
  scope?: PermissionScope | null;
  scopeKey?: string;
};

export type PermissionGroup = {
  id: string;
  companyId: string;
  name: string;
  description: string | null;
  status: "active" | "suspended";
  createdAt: string;
  updatedAt: string;
};

export type PermissionGroupMember = {
  id: string;
  companyId: string;
  groupId: string;
  userId: string;
  status: "active" | "suspended";
  createdAt: string;
  updatedAt: string;
};

export type CompanyAccessMember = CompanyMembership & {
  grants: PrincipalPermissionGrant[];
  groupMemberships: Array<{ groupId: string; status: string }>;
  user?: {
    id: string;
    name: string | null;
    email: string | null;
  } | null;
};

export type PermissionGroupDetail = PermissionGroup & {
  members: PermissionGroupMember[];
  grants: PrincipalPermissionGrant[];
};

export type AccessMeState = {
  signupStatus: "active" | "pending" | "suspended";
  isInstanceAdmin: boolean;
  companyIds: string[];
  rolesByCompany: Record<string, string>;
};
export type AdminUserMembership = { companyId: string; companyName: string; membershipRole: string | null; status: string };
export type AdminUserSummary = {
  id: string; email: string | null; name: string | null; createdAt: string;
  isInstanceAdmin: boolean; signupStatus: "active" | "pending" | "suspended"; memberships: AdminUserMembership[];
};
export type AdminUsersListResponse = {
  users: AdminUserSummary[]; total: number; counts: { all: number; pending: number; suspended: number; active: number };
};

export const accessApi = {
  createCompanyInvite: (
    companyId: string,
    input: {
      allowedJoinTypes?: "human" | "agent" | "both";
      defaultsPayload?: Record<string, unknown> | null;
      agentMessage?: string | null;
    } = {},
  ) =>
    api.post<CompanyInviteCreated>(`/companies/${companyId}/invites`, input),

  getInvite: (token: string) => api.get<InviteSummary>(`/invites/${token}`),
  getInviteOnboarding: (token: string) =>
    api.get<InviteOnboardingManifest>(`/invites/${token}/onboarding`),

  acceptInvite: (token: string, input: AcceptInviteInput) =>
    api.post<AgentJoinRequestAccepted | JoinRequest | { bootstrapAccepted: true; userId: string }>(
      `/invites/${token}/accept`,
      input,
    ),

  listJoinRequests: (companyId: string, status: "pending_approval" | "approved" | "rejected" = "pending_approval") =>
    api.get<JoinRequest[]>(`/companies/${companyId}/join-requests?status=${status}`),

  listMembers: (companyId: string) =>
    api.get<CompanyAccessMember[]>(`/companies/${companyId}/members`),

  searchUsers: (companyId: string, query: string, limit: number = 10) =>
    api.get<CompanyUserSearchResult[]>(
      `/companies/${companyId}/users/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    ),

  addMember: (companyId: string, userId: string) =>
    api.post<CompanyMembership>(`/companies/${companyId}/members`, { userId }),

  updateMemberPermissions: (
    companyId: string,
    memberId: string,
    grants: AccessGrantInput[],
  ) =>
    api.patch<CompanyMembership>(`/companies/${companyId}/members/${memberId}/permissions`, {
      grants,
    }),

  listPermissionGroups: (companyId: string) =>
    api.get<PermissionGroup[]>(`/companies/${companyId}/permission-groups`),

  createPermissionGroup: (
    companyId: string,
    input: { name: string; description?: string | null; status?: "active" | "suspended" },
  ) => api.post<PermissionGroup>(`/companies/${companyId}/permission-groups`, input),

  getPermissionGroup: (companyId: string, groupId: string) =>
    api.get<PermissionGroupDetail>(`/companies/${companyId}/permission-groups/${groupId}`),

  updatePermissionGroup: (
    companyId: string,
    groupId: string,
    input: { name?: string; description?: string | null; status?: "active" | "suspended" },
  ) => api.patch<PermissionGroup>(`/companies/${companyId}/permission-groups/${groupId}`, input),

  deletePermissionGroup: (companyId: string, groupId: string) =>
    api.delete<void>(`/companies/${companyId}/permission-groups/${groupId}`),

  updatePermissionGroupMembers: (
    companyId: string,
    groupId: string,
    input: { addUserIds?: string[]; removeUserIds?: string[] },
  ) =>
    api.put<PermissionGroupMember[]>(
      `/companies/${companyId}/permission-groups/${groupId}/members`,
      input,
    ),

  updatePermissionGroupPermissions: (
    companyId: string,
    groupId: string,
    grants: AccessGrantInput[],
  ) =>
    api.patch<PrincipalPermissionGrant[]>(
      `/companies/${companyId}/permission-groups/${groupId}/permissions`,
      { grants },
    ),

  approveJoinRequest: (companyId: string, requestId: string) =>
    api.post<JoinRequest>(`/companies/${companyId}/join-requests/${requestId}/approve`, { reviewAcknowledged: true }),

  rejectJoinRequest: (companyId: string, requestId: string) =>
    api.post<JoinRequest>(`/companies/${companyId}/join-requests/${requestId}/reject`, {}),

  claimJoinRequestApiKey: (requestId: string, claimSecret: string) =>
    api.post<{ keyId: string; token: string; agentId: string; createdAt: string }>(
      `/join-requests/${requestId}/claim-api-key`,
      { claimSecret },
    ),

  getBoardClaimStatus: (token: string, code: string) =>
    api.get<BoardClaimStatus>(`/board-claim/${token}?code=${encodeURIComponent(code)}`),

  claimBoard: (token: string, code: string) =>
    api.post<{ claimed: true; userId: string }>(`/board-claim/${token}/claim`, { code }),

  getCliAuthChallenge: (id: string, token: string) =>
    api.get<CliAuthChallengeStatus>(`/cli-auth/challenges/${id}?token=${encodeURIComponent(token)}`),

  approveCliAuthChallenge: (id: string, token: string) =>
    api.post<{ approved: boolean; status: string; userId: string; keyId: string | null; expiresAt: string }>(
      `/cli-auth/challenges/${id}/approve`,
      { token, reviewAcknowledged: true },
    ),

  cancelCliAuthChallenge: (id: string, token: string) =>
    api.post<{ cancelled: boolean; status: string }>(`/cli-auth/challenges/${id}/cancel`, { token }),

  getMe: () => api.get<AccessMeState>("/access/me"),
  listAdminUsers: (params?: { status?: "all" | "pending" | "suspended" | "active"; search?: string; limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.search) qs.set("search", params.search);
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString();
    return api.get<AdminUsersListResponse>(`/admin/users${suffix ? `?${suffix}` : ""}`);
  },
  approveAdminUser: (userId: string, body: { companyId: string; role: "viewer" | "member" | "admin" | "owner"; reactivateSuspended?: boolean }) =>
    api.post<CompanyMembership>(`/admin/users/${encodeURIComponent(userId)}/approve`, body),
  promoteInstanceAdmin: (userId: string) =>
    api.post<{ id: string; userId: string; role: string }>(`/admin/users/${encodeURIComponent(userId)}/promote-instance-admin`, {}),
  demoteInstanceAdmin: (userId: string) =>
    api.post<{ id: string; userId: string; role: string }>(`/admin/users/${encodeURIComponent(userId)}/demote-instance-admin`, {}),
  updateUserCompanyAccess: (userId: string, companyIds: string[]) =>
    api.put<CompanyMembership[]>(`/admin/users/${encodeURIComponent(userId)}/company-access`, { companyIds }),
};
