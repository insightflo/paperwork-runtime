import type {
  AgentAdapterType,
  InstanceUserRole,
  InviteJoinType,
  InviteType,
  JoinRequestStatus,
  JoinRequestType,
  MembershipStatus,
  PermissionKey,
  PrincipalType,
} from "../constants.js";

export type PermissionScopeKind = "company" | "project" | "agent_subtree";

export type PermissionScope =
  | { kind: "company" }
  | { kind: "project"; projectId: string }
  | { kind: "agent_subtree"; rootAgentId: string };

export interface CompanyMembership {
  id: string;
  companyId: string;
  principalType: PrincipalType;
  principalId: string;
  status: MembershipStatus;
  membershipRole: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CompanyUserSearchResult {
  id: string;
  name: string | null;
  email: string | null;
}

export interface PrincipalPermissionGrant {
  id: string;
  companyId: string;
  principalType: PrincipalType;
  principalId: string;
  permissionKey: PermissionKey;
  scope: PermissionScope | null;
  scopeKey?: string;
  grantedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type ScopedGrantDescriptor = {
  permissionKey: PermissionKey;
  scope?: PermissionScope | null;
  scopeKey?: string;
};

export interface PermissionGroup {
  id: string;
  companyId: string;
  name: string;
  description: string | null;
  status: MembershipStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface PermissionGroupMember {
  id: string;
  companyId: string;
  groupId: string;
  userId: string;
  status: MembershipStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface Invite {
  id: string;
  companyId: string | null;
  inviteType: InviteType;
  tokenHash: string;
  allowedJoinTypes: InviteJoinType;
  targetEmail?: string | null;
  defaultsPayload: Record<string, unknown> | null;
  expiresAt: Date;
  invitedByUserId: string | null;
  revokedAt: Date | null;
  acceptedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface JoinRequest {
  id: string;
  inviteId: string;
  companyId: string;
  requestType: JoinRequestType;
  status: JoinRequestStatus;
  requestIp: string;
  requestingUserId: string | null;
  requestEmailSnapshot: string | null;
  agentName: string | null;
  adapterType: AgentAdapterType | null;
  capabilities: string | null;
  agentDefaultsPayload: Record<string, unknown> | null;
  claimSecretExpiresAt: Date | null;
  claimSecretConsumedAt: Date | null;
  createdAgentId: string | null;
  approvedByUserId: string | null;
  approvedAt: Date | null;
  rejectedByUserId: string | null;
  rejectedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface InstanceUserRoleGrant {
  id: string;
  userId: string;
  role: InstanceUserRole;
  createdAt: Date;
  updatedAt: Date;
}
