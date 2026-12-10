import type { Request } from "express";
import { COMPANY_PERMISSION_SCOPE_KEY, type PermissionKey, type PrincipalType } from "@paperwork/shared";
import { forbidden, unauthorized } from "../errors.js";
import type { PermissionScopeTarget } from "../services/access-scope-resolver.js";
import { assertCompanyAccess, hasMinimumTeamRole } from "./authz.js";

export type TaskAssignScopeTarget = PermissionScopeTarget;

export interface ScopedAccessChecker {
  canUser: (companyId: string, userId: string | null | undefined, permissionKey: PermissionKey) => Promise<boolean>;
  canUserInScope?: (companyId: string, userId: string | null | undefined, permissionKey: PermissionKey, target?: TaskAssignScopeTarget | null) => Promise<boolean>;
  hasPermission: (companyId: string, principalType: PrincipalType, principalId: string, permissionKey: PermissionKey) => Promise<boolean>;
  hasPermissionInScope?: (companyId: string, principalType: PrincipalType, principalId: string, permissionKey: PermissionKey, target?: TaskAssignScopeTarget | null) => Promise<boolean>;
  getMembership?: (companyId: string, principalType: PrincipalType, principalId: string) => Promise<{ status: string; membershipRole: string | null } | null>;
}

export interface AgentScopeLookupRecord {
  id: string;
  companyId: string;
  role: string;
  permissions: Record<string, unknown> | null | undefined;
}

export interface AgentScopeLookupService {
  getById: (id: string) => Promise<AgentScopeLookupRecord | null>;
}

function defaultCanCreateAgents(agent: Pick<AgentScopeLookupRecord, "permissions">): boolean {
  return Boolean(agent.permissions && typeof agent.permissions === "object" && (agent.permissions as Record<string, unknown>).canCreateAgents);
}

function checkUserInScope(
  access: ScopedAccessChecker,
  companyId: string,
  userId: string | null | undefined,
  permissionKey: PermissionKey,
  target?: TaskAssignScopeTarget | null,
): Promise<boolean> {
  return typeof access.canUserInScope === "function"
    ? access.canUserInScope(companyId, userId, permissionKey, target)
    : access.canUser(companyId, userId, permissionKey);
}

function checkPrincipalInScope(
  access: ScopedAccessChecker,
  companyId: string,
  principalType: PrincipalType,
  principalId: string,
  permissionKey: PermissionKey,
  target?: TaskAssignScopeTarget | null,
): Promise<boolean> {
  return typeof access.hasPermissionInScope === "function"
    ? access.hasPermissionInScope(companyId, principalType, principalId, permissionKey, target)
    : access.hasPermission(companyId, principalType, principalId, permissionKey);
}

export async function assertCanAssignTaskInScope(
  req: Request,
  companyId: string,
  deps: {
    access: ScopedAccessChecker;
    agentsSvc: AgentScopeLookupService;
    canCreateAgentsLegacy: (agent: Pick<AgentScopeLookupRecord, "permissions" | "role">) => boolean;
  },
  target?: TaskAssignScopeTarget | null,
): Promise<void> {
  assertCompanyAccess(req, companyId);
  if (req.actor.type === "board") {
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    const allowed =
      (await checkUserInScope(deps.access, companyId, req.actor.userId, "tasks:assign", target)) ||
      (await checkUserInScope(deps.access, companyId, req.actor.userId, "tasks:assign_scope", target));
    if (!allowed) throw forbidden("Missing permission: tasks:assign");
    return;
  }
  if (req.actor.type === "agent") {
    if (!req.actor.agentId) throw forbidden("Agent authentication required");
    const allowedByGrant =
      (await checkPrincipalInScope(deps.access, companyId, "agent", req.actor.agentId, "tasks:assign", target)) ||
      (await checkPrincipalInScope(deps.access, companyId, "agent", req.actor.agentId, "tasks:assign_scope", target));
    if (allowedByGrant) return;
    const actorAgent = await deps.agentsSvc.getById(req.actor.agentId);
    if (actorAgent && actorAgent.companyId === companyId && deps.canCreateAgentsLegacy(actorAgent)) return;
    throw forbidden("Missing permission: tasks:assign");
  }
  throw unauthorized();
}

export async function assertCanManageAgentInScope(
  req: Request,
  companyId: string,
  deps: {
    access: ScopedAccessChecker;
    agentsSvc: AgentScopeLookupService;
    canCreateAgents?: (agent: Pick<AgentScopeLookupRecord, "permissions" | "role">) => boolean;
  },
  targetAgentId?: string | null,
): Promise<void> {
  assertCompanyAccess(req, companyId);
  const scopeTarget: TaskAssignScopeTarget = { agentId: targetAgentId ?? null };
  if (req.actor.type === "board") {
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
    if (typeof deps.access.canUserInScope === "function") {
      if (!(await deps.access.canUserInScope(companyId, req.actor.userId, "agents:create", scopeTarget))) {
        throw forbidden("Missing permission: agents:create");
      }
      return;
    }
    if (req.actor.userId && typeof deps.access.getMembership === "function") {
      const membership = await deps.access.getMembership(companyId, "user", req.actor.userId);
      if (membership && membership.status === "active" && hasMinimumTeamRole(membership.membershipRole, "admin")) return;
    }
    if (!(await deps.access.canUser(companyId, req.actor.userId, "agents:create"))) {
      throw forbidden("Missing permission: agents:create");
    }
    return;
  }
  if (req.actor.type === "agent") {
    if (!req.actor.agentId) throw forbidden("Agent authentication required");
    const actorAgent = await deps.agentsSvc.getById(req.actor.agentId);
    if (!actorAgent || actorAgent.companyId !== companyId) throw forbidden("Agent key cannot access another company");
    const allowedByGrant = await checkPrincipalInScope(deps.access, companyId, "agent", actorAgent.id, "agents:create", scopeTarget);
    if (!allowedByGrant && !(deps.canCreateAgents ?? defaultCanCreateAgents)(actorAgent)) {
      throw forbidden("Missing permission: can create agents");
    }
    return;
  }
  throw unauthorized();
}

export function hasCompanyWideTaskAssignGrant(
  grants: readonly { permissionKey: string; scope?: unknown; scopeKey?: string | null }[],
): boolean {
  return grants.some(
    (grant) =>
      grant.permissionKey === "tasks:assign" &&
      (grant.scopeKey === COMPANY_PERMISSION_SCOPE_KEY || (!grant.scopeKey && grant.scope == null)),
  );
}
