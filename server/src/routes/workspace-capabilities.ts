import { Router } from "express";
import { and, eq, sql } from "drizzle-orm";
import {
  permissionGroupMembers,
  permissionGroups,
  principalPermissionGrants,
  type Db,
} from "@paperclipai/db";
import {
  AGENT_TURN_KIND_POLICY,
  PERMISSION_KEYS,
  WORKSPACE_ACTION_KEYS,
  isWorkspaceTeamRole,
  resolveAllowedWorkspaceActions,
  resolveWorkspaceActionMap,
  type PermissionKey,
  type WorkspaceCapabilitiesSnapshot,
  type WorkspaceTeamRole,
} from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { accessService } from "../services/index.js";
import { assertCompanyAccess } from "./authz.js";

function normalizePermissionKeys(rawKeys: Iterable<string>): PermissionKey[] {
  const present = new Set(rawKeys);
  return PERMISSION_KEYS.filter((key) => present.has(key));
}

function buildSnapshot(input: {
  companyId: string;
  role: WorkspaceTeamRole;
  isInstanceAdmin: boolean;
  isLocalImplicit: boolean;
  grants: PermissionKey[];
  isAgent?: boolean;
}): WorkspaceCapabilitiesSnapshot {
  if (input.isLocalImplicit || input.isInstanceAdmin) {
    const evalInput = {
      role: "owner" as const,
      isLocalImplicit: input.isLocalImplicit,
      isInstanceAdmin: input.isInstanceAdmin,
    };
    return {
      companyId: input.companyId,
      role: "owner",
      isInstanceAdmin: true,
      isLocalImplicit: input.isLocalImplicit,
      grants: [],
      allowedActions: [...WORKSPACE_ACTION_KEYS],
      actions: resolveWorkspaceActionMap(evalInput),
      agentTurnPolicy: AGENT_TURN_KIND_POLICY,
    };
  }
  const evalInput = { role: input.role, grants: input.grants, isAgent: input.isAgent };
  return {
    companyId: input.companyId,
    role: input.role,
    isInstanceAdmin: false,
    isLocalImplicit: false,
    grants: input.grants,
    allowedActions: resolveAllowedWorkspaceActions(evalInput),
    actions: resolveWorkspaceActionMap(evalInput),
    agentTurnPolicy: AGENT_TURN_KIND_POLICY,
  };
}

async function listInheritedGroupGrantKeys(db: Db, companyId: string, userId: string): Promise<string[]> {
  const rows = await db
    .select({ permissionKey: principalPermissionGrants.permissionKey })
    .from(principalPermissionGrants)
    .innerJoin(
      permissionGroupMembers,
      and(
        eq(permissionGroupMembers.companyId, principalPermissionGrants.companyId),
        sql`${permissionGroupMembers.groupId}::text = ${principalPermissionGrants.principalId}`,
        eq(permissionGroupMembers.userId, userId),
        eq(permissionGroupMembers.status, "active"),
      ),
    )
    .innerJoin(
      permissionGroups,
      and(
        sql`${permissionGroups.id}::text = ${principalPermissionGrants.principalId}`,
        eq(permissionGroups.companyId, principalPermissionGrants.companyId),
        eq(permissionGroups.status, "active"),
      ),
    )
    .where(and(eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalType, "group")));
  return rows.map((row) => row.permissionKey);
}

/** Exposes read-only workspace capability and agent turn-kind snapshots scoped to a company. */
export function workspaceCapabilitiesRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);

  router.get("/:companyId/capabilities", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    if (req.actor.type === "board" && req.actor.source === "local_implicit") {
      res.json(buildSnapshot({ companyId, role: "owner", isInstanceAdmin: true, isLocalImplicit: true, grants: [] }));
      return;
    }

    if (req.actor.type === "board" && req.actor.isInstanceAdmin) {
      res.json(buildSnapshot({ companyId, role: "owner", isInstanceAdmin: true, isLocalImplicit: false, grants: [] }));
      return;
    }

    if (req.actor.type === "agent") {
      const directRows = req.actor.agentId ? await access.listPrincipalGrants(companyId, "agent", req.actor.agentId) : [];
      const grants = normalizePermissionKeys(directRows.map((row) => row.permissionKey));
      res.json(buildSnapshot({ companyId, role: "member", isInstanceAdmin: false, isLocalImplicit: false, grants, isAgent: true }));
      return;
    }

    const userId = req.actor.type === "board" ? req.actor.userId : null;
    if (!userId) throw forbidden("Active company membership required");

    const membership = await access.getMembership(companyId, "user", userId);
    if (!membership || membership.status !== "active") {
      throw forbidden("Active company membership required");
    }

    const role = isWorkspaceTeamRole(membership.membershipRole) ? membership.membershipRole : "viewer";
    const [directRows, inheritedKeys] = await Promise.all([
      access.listPrincipalGrants(companyId, "user", userId),
      listInheritedGroupGrantKeys(db, companyId, userId),
    ]);
    const grants = normalizePermissionKeys([...directRows.map((row) => row.permissionKey), ...inheritedKeys]);
    res.json(buildSnapshot({ companyId, role, isInstanceAdmin: false, isLocalImplicit: false, grants }));
  });

  return router;
}
