import { useCallback } from "react";
import { useQuery, type QueryObserverOptions } from "@tanstack/react-query";
import {
  isWorkspaceTeamRole,
  type WorkspaceActionKey,
  type WorkspaceCapabilitiesSnapshot,
} from "@paperclipai/shared";
import { companiesApi } from "../api/companies";
import { queryKeys } from "../lib/queryKeys";

export const WORKSPACE_CAPABILITIES_STALE_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a workspace capabilities response and fails closed (`null`) on drift or company mismatch. */
export function parseWorkspaceCapabilitiesSnapshot(
  payload: unknown,
  expectedCompanyId: string,
): WorkspaceCapabilitiesSnapshot | null {
  if (!isRecord(payload)) return null;
  if (payload.companyId !== expectedCompanyId) return null;
  if (!isWorkspaceTeamRole(payload.role)) return null;
  if (typeof payload.isInstanceAdmin !== "boolean" || typeof payload.isLocalImplicit !== "boolean") {
    return null;
  }
  if (!Array.isArray(payload.grants) || !Array.isArray(payload.allowedActions)) {
    return null;
  }
  if (!isRecord(payload.actions) || !isRecord(payload.agentTurnPolicy)) {
    return null;
  }
  return payload as unknown as WorkspaceCapabilitiesSnapshot;
}

export function workspaceCapabilitiesQueryOptions(
  companyId: string | null | undefined,
): QueryObserverOptions<WorkspaceCapabilitiesSnapshot | null> {
  const trimmed = companyId?.trim() ?? "";
  const enabled = trimmed.length > 0;
  return {
    queryKey: queryKeys.companies.capabilities(trimmed || "__none__"),
    queryFn: async () => {
      const raw: unknown = await companiesApi.capabilities(trimmed);
      return parseWorkspaceCapabilitiesSnapshot(raw, trimmed);
    },
    enabled,
    staleTime: WORKSPACE_CAPABILITIES_STALE_MS,
    retry: false,
  };
}

/** Reads workspace capability flags for the active company; fails closed (`can(...) === false`) while loading or on error. */
export function useWorkspaceCapabilities(companyId: string | null | undefined) {
  const { data, isLoading, isError, error } = useQuery(workspaceCapabilitiesQueryOptions(companyId));
  const capabilities = data ?? null;
  const can = useCallback(
    (action: WorkspaceActionKey): boolean => capabilities?.actions?.[action] === true,
    [capabilities],
  );

  return {
    data,
    capabilities,
    role: capabilities?.role ?? null,
    isLocalImplicit: capabilities?.isLocalImplicit ?? false,
    isInstanceAdmin: capabilities?.isInstanceAdmin ?? false,
    isLoading,
    isError,
    error,
    can,
  };
}
