import type { PermissionKey } from "./constants.js";

export const WORKSPACE_TEAM_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type WorkspaceTeamRole = (typeof WORKSPACE_TEAM_ROLES)[number];

const WORKSPACE_ROLE_RANK: Record<WorkspaceTeamRole, number> = {
  owner: 0,
  admin: 1,
  member: 2,
  viewer: 3,
};

export function isWorkspaceTeamRole(role: unknown): role is WorkspaceTeamRole {
  return typeof role === "string" && (WORKSPACE_TEAM_ROLES as readonly string[]).includes(role);
}

export interface WorkspaceActionRule {
  readonly minRole: WorkspaceTeamRole;
  readonly grantOverride?: PermissionKey;
  readonly agentAllowed: boolean | "with_grant";
  readonly auditRequired: boolean;
}

export const WORKSPACE_ACTION_POLICY = {
  "workspace:read": { minRole: "viewer", agentAllowed: true, auditRequired: false },
  "mission:write": {
    minRole: "member",
    grantOverride: "tasks:assign",
    agentAllowed: true,
    auditRequired: true,
  },
  "mission:supervise": {
    minRole: "member",
    grantOverride: "tasks:assign",
    agentAllowed: true,
    auditRequired: true,
  },
  "workflow:edit": { minRole: "member", agentAllowed: true, auditRequired: true },
  "workflow:run": { minRole: "member", agentAllowed: true, auditRequired: true },
  "channel:post": { minRole: "member", agentAllowed: true, auditRequired: true },
  "agent:invoke": { minRole: "member", agentAllowed: true, auditRequired: true },
  "memory:propose": { minRole: "member", agentAllowed: true, auditRequired: true },
  "kb:edit": { minRole: "member", agentAllowed: true, auditRequired: true },
  "human_card:resolve": { minRole: "member", agentAllowed: false, auditRequired: true },
  "workflow:admin_config": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "human_card:cancel": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "approval:decide": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "channel:huddle_decide": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "tool:manage": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "secret:manage": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "memory:approve": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "kb:certify": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "billing:manage": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "org:settings": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "runtime:ops": { minRole: "admin", agentAllowed: false, auditRequired: true },
  "agent:create": {
    minRole: "admin",
    grantOverride: "agents:create",
    agentAllowed: "with_grant",
    auditRequired: true,
  },
  "skill:manage": {
    minRole: "admin",
    grantOverride: "agents:create",
    agentAllowed: "with_grant",
    auditRequired: true,
  },
  "agent:manage": {
    minRole: "admin",
    grantOverride: "agents:create",
    agentAllowed: false,
    auditRequired: true,
  },
  "invites:create": {
    minRole: "admin",
    grantOverride: "users:invite",
    agentAllowed: "with_grant",
    auditRequired: true,
  },
  "joins:approve": {
    minRole: "admin",
    grantOverride: "joins:approve",
    agentAllowed: "with_grant",
    auditRequired: true,
  },
  "members:manage": {
    minRole: "admin",
    grantOverride: "users:manage_permissions",
    agentAllowed: false,
    auditRequired: true,
  },
  "org:delete": { minRole: "owner", agentAllowed: false, auditRequired: true },
} as const satisfies Record<string, WorkspaceActionRule>;

export type WorkspaceActionKey = keyof typeof WORKSPACE_ACTION_POLICY;
export const WORKSPACE_ACTION_KEYS = Object.keys(
  WORKSPACE_ACTION_POLICY,
) as WorkspaceActionKey[];

export const AGENT_TURN_KINDS = [
  "user_directed",
  "heartbeat",
  "cron",
  "wake",
  "huddle",
] as const;
export type AgentTurnKind = (typeof AGENT_TURN_KINDS)[number];

export interface AgentTurnKindRule {
  readonly allowedToolCategories: readonly string[];
  readonly orgMemoryWriteMode: "propose_only" | "none";
  readonly canEmitHumanCard: boolean;
  readonly userPreemptible: boolean;
  readonly reservesUserHostSlot: boolean;
  readonly promptLayers: readonly string[];
}

export const AGENT_TURN_KIND_POLICY = {
  user_directed: {
    allowedToolCategories: ["read", "kb", "mcp_allowed", "channel_reply", "artifact"],
    orgMemoryWriteMode: "propose_only",
    canEmitHumanCard: true,
    userPreemptible: false,
    reservesUserHostSlot: true,
    promptLayers: ["org_instructions", "org_memory", "kb_l0", "thread_history", "user_prompt"],
  },
  heartbeat: {
    allowedToolCategories: ["read", "kb", "mcp_allowed", "workflow_granted", "artifact"],
    orgMemoryWriteMode: "propose_only",
    canEmitHumanCard: true,
    userPreemptible: true,
    reservesUserHostSlot: false,
    promptLayers: ["org_instructions", "org_memory", "agent_wiki", "step_contract"],
  },
  cron: {
    allowedToolCategories: ["read", "kb", "mcp_allowed", "routine_granted"],
    orgMemoryWriteMode: "propose_only",
    canEmitHumanCard: true,
    userPreemptible: true,
    reservesUserHostSlot: false,
    promptLayers: ["org_instructions", "org_memory", "routine_prompt"],
  },
  wake: {
    allowedToolCategories: ["read", "kb", "mcp_allowed", "mission_control", "artifact"],
    orgMemoryWriteMode: "propose_only",
    canEmitHumanCard: true,
    userPreemptible: true,
    reservesUserHostSlot: false,
    promptLayers: ["org_instructions", "org_memory", "mission_rolling_state", "wake_context"],
  },
  huddle: {
    allowedToolCategories: ["read", "kb", "mcp_allowed", "channel_reply"],
    orgMemoryWriteMode: "propose_only",
    canEmitHumanCard: true,
    userPreemptible: true,
    reservesUserHostSlot: false,
    promptLayers: ["org_instructions", "org_memory", "kb_l0", "thread_history", "huddle_context"],
  },
} as const satisfies Record<AgentTurnKind, AgentTurnKindRule>;

export interface WorkspaceCapabilityEvalInput {
  role: WorkspaceTeamRole | string | null | undefined;
  grants?: ReadonlyArray<PermissionKey | string>;
  isLocalImplicit?: boolean;
  isInstanceAdmin?: boolean;
  isAgent?: boolean;
}

export interface CanPerformWorkspaceActionInput extends WorkspaceCapabilityEvalInput {
  action: WorkspaceActionKey;
}

export interface WorkspaceCapabilitiesSnapshot {
  companyId: string;
  role: WorkspaceTeamRole;
  isInstanceAdmin: boolean;
  isLocalImplicit: boolean;
  grants: PermissionKey[];
  allowedActions: WorkspaceActionKey[];
  actions: Record<WorkspaceActionKey, boolean>;
  agentTurnPolicy: typeof AGENT_TURN_KIND_POLICY;
}

function hasGrant(
  grants: ReadonlyArray<PermissionKey | string> | undefined,
  grantOverride: PermissionKey | undefined,
): boolean {
  if (!grantOverride || !grants || grants.length === 0) return false;
  return grants.includes(grantOverride);
}

/** Evaluates whether an actor with the given role, grants, and flags may perform a workspace action. */
export function canRolePerformWorkspaceAction(
  input: CanPerformWorkspaceActionInput,
): boolean {
  const rule: WorkspaceActionRule | undefined = WORKSPACE_ACTION_POLICY[input.action];
  if (!rule) return false;

  if (input.isAgent) {
    if (rule.agentAllowed === false) return false;
    if (rule.agentAllowed === true) return true;
    return hasGrant(input.grants, rule.grantOverride);
  }

  if (input.isLocalImplicit || input.isInstanceAdmin) {
    return true;
  }

  if (
    isWorkspaceTeamRole(input.role) &&
    WORKSPACE_ROLE_RANK[input.role] <= WORKSPACE_ROLE_RANK[rule.minRole]
  ) {
    return true;
  }

  return hasGrant(input.grants, rule.grantOverride);
}

/** Returns the ordered list of workspace action keys allowed for the actor input. */
export function resolveAllowedWorkspaceActions(
  input: WorkspaceCapabilityEvalInput,
): WorkspaceActionKey[] {
  return WORKSPACE_ACTION_KEYS.filter((action) =>
    canRolePerformWorkspaceAction({ ...input, action }),
  );
}

/** Returns a complete boolean map of every workspace action key for the actor input. */
export function resolveWorkspaceActionMap(
  input: WorkspaceCapabilityEvalInput,
): Record<WorkspaceActionKey, boolean> {
  const map = {} as Record<WorkspaceActionKey, boolean>;
  for (const action of WORKSPACE_ACTION_KEYS) {
    map[action] = canRolePerformWorkspaceAction({ ...input, action });
  }
  return map;
}

/** Looks up the declarative turn-kind execution policy for an agent turn kind. */
export function resolveAgentTurnKindPolicy(kind: AgentTurnKind): AgentTurnKindRule {
  return AGENT_TURN_KIND_POLICY[kind];
}
