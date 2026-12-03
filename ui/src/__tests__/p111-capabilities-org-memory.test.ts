// @vitest-environment node
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_TURN_KIND_POLICY,
  resolveAllowedWorkspaceActions,
  resolveWorkspaceActionMap,
  type WorkspaceCapabilitiesSnapshot,
  type WorkspaceTeamRole,
} from "@paperclipai/shared";
import { ApiError } from "../api/client";
import { companiesApi } from "../api/companies";
import { orgMemoryProposalsApi, type OrgMemoryProposal } from "../api/orgMemoryProposals";
import {
  parseWorkspaceCapabilitiesSnapshot,
  useWorkspaceCapabilities,
  workspaceCapabilitiesQueryOptions,
} from "../hooks/useWorkspaceCapabilities";
import { queryKeys } from "../lib/queryKeys";

function makeSnapshot(companyId: string, role: WorkspaceTeamRole, isLocalImplicit = false): WorkspaceCapabilitiesSnapshot {
  const input = { role, isLocalImplicit, isInstanceAdmin: isLocalImplicit };
  return {
    companyId,
    role,
    isInstanceAdmin: isLocalImplicit,
    isLocalImplicit,
    grants: [],
    allowedActions: resolveAllowedWorkspaceActions(input),
    actions: resolveWorkspaceActionMap(input),
    agentTurnPolicy: AGENT_TURN_KIND_POLICY,
  };
}

function makeProposal(overrides: Partial<OrgMemoryProposal> = {}): OrgMemoryProposal {
  return {
    id: "prop-1",
    companyId: "company-1",
    type: "org_memory_proposal",
    requestedByAgentId: null,
    requestedByUserId: "user-1",
    requestedByPluginId: null,
    status: "pending",
    payload: {
      schemaVersion: 1,
      targetPath: "ORG_MEMORY.md",
      baseSha256: "a".repeat(64),
      beforeContent: "old",
      proposedContent: "new",
      rationale: "Keep org memory current",
      diffLines: ["- old", "+ new"],
    },
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

function mockJson(status: number, payload: unknown) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } }),
  );
}

function prefixMatches(root: readonly unknown[], scoped: readonly unknown[]): boolean {
  if (root.length > scoped.length) return false;
  return root.every((part, idx) => part === scoped[idx]);
}

afterEach(() => vi.restoreAllMocks());

describe("companiesApi.capabilities", () => {
  it("URL-encodes companyId and preserves ApiError on 403/404", async () => {
    const snapshot = makeSnapshot("co/1", "owner", true);
    const fetchSpy = mockJson(200, snapshot);
    await expect(companiesApi.capabilities("co/1")).resolves.toEqual(snapshot);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe("/api/companies/co%2F1/capabilities");

    mockJson(403, { error: "Forbidden" });
    await expect(companiesApi.capabilities("co-2")).rejects.toMatchObject({ status: 403, message: "Forbidden" });
    mockJson(404, { error: "Company not found" });
    await expect(companiesApi.capabilities("co-missing")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("workspaceCapabilitiesQueryOptions & useWorkspaceCapabilities", () => {
  it("stays disabled with zero fetches when companyId is empty, blank, null, or undefined", async () => {
    const fetchSpy = mockJson(200, makeSnapshot("co-1", "owner", true));
    for (const id of ["", "   ", null, undefined]) {
      const options = workspaceCapabilitiesQueryOptions(id);
      expect(options.enabled).toBe(false);
      const client = new QueryClient();
      const observer = new QueryObserver(client, options);
      const unsub = observer.subscribe(vi.fn());
      await new Promise((r) => setTimeout(r, 0));
      unsub();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("evaluates local_trusted owner vs restricted viewer snapshots and fails closed when disabled/malformed", async () => {
    const ownerSnapshot = makeSnapshot("co-1", "owner", true);
    const viewerSnapshot = makeSnapshot("co-1", "viewer", false);

    const probe = (client: QueryClient, companyId: string | null | undefined) => {
      let exposed: ReturnType<typeof useWorkspaceCapabilities> | undefined;
      const Probe = () => {
        exposed = useWorkspaceCapabilities(companyId);
        return null;
      };
      renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
      return exposed!;
    };

    const ownerClient = new QueryClient();
    ownerClient.setQueryData(queryKeys.companies.capabilities("co-1"), ownerSnapshot);
    const ownerRes = probe(ownerClient, "co-1");
    expect(ownerRes.role).toBe("owner");
    expect(ownerRes.isLocalImplicit).toBe(true);
    expect(ownerRes.can("memory:approve")).toBe(true);
    expect(ownerRes.can("org:delete")).toBe(true);

    const viewerClient = new QueryClient();
    viewerClient.setQueryData(queryKeys.companies.capabilities("co-1"), viewerSnapshot);
    const viewerRes = probe(viewerClient, "co-1");
    expect(viewerRes.role).toBe("viewer");
    expect(viewerRes.isLocalImplicit).toBe(false);
    expect(viewerRes.can("workspace:read")).toBe(true);
    expect(viewerRes.can("memory:approve")).toBe(false);

    const emptyRes = probe(new QueryClient(), "");
    expect(emptyRes.capabilities).toBeNull();
    expect(emptyRes.can("workspace:read")).toBe(false);

    expect(parseWorkspaceCapabilitiesSnapshot(null, "co-1")).toBeNull();
    expect(parseWorkspaceCapabilitiesSnapshot({ ...ownerSnapshot, companyId: "other" }, "co-1")).toBeNull();
    expect(parseWorkspaceCapabilitiesSnapshot({ ...ownerSnapshot, role: "invalid" }, "co-1")).toBeNull();

    const fetchSpy = mockJson(403, { error: "Membership required" });
    const errClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const observer = new QueryObserver(errClient, workspaceCapabilitiesQueryOptions("co-1"));
    const unsub = observer.subscribe(vi.fn());
    await vi.waitFor(() => expect(observer.getCurrentResult().error).toBeInstanceOf(ApiError));
    expect(observer.getCurrentResult().error).toMatchObject({ status: 403, message: "Membership required" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    unsub();
  });
});

describe("orgMemoryProposalsApi", () => {
  it("lists with optional status, fetches by id, proposes with 409 conflict, approves, and rejects", async () => {
    const proposal = makeProposal();
    const listSpy = mockJson(200, [proposal]);
    await expect(orgMemoryProposalsApi.list("co/1", "   ")).resolves.toHaveLength(1);
    expect(String(listSpy.mock.calls[0]?.[0])).toBe("/api/companies/co%2F1/org-memory/proposals");

    const filteredSpy = mockJson(200, [proposal]);
    await orgMemoryProposalsApi.list("co-1", "pending");
    expect(String(filteredSpy.mock.calls[0]?.[0])).toBe("/api/companies/co-1/org-memory/proposals?status=pending");

    const getSpy = mockJson(200, proposal);
    await expect(orgMemoryProposalsApi.get("co/1", "prop/1")).resolves.toMatchObject({ id: "prop-1" });
    expect(String(getSpy.mock.calls[0]?.[0])).toBe("/api/companies/co%2F1/org-memory/proposals/prop%2F1");

    const proposeSpy = mockJson(201, proposal);
    await orgMemoryProposalsApi.propose("co-1", {
      targetPath: "ORG_MEMORY.md",
      proposedContent: "new",
      rationale: "Update",
      baseSha256: "a".repeat(64),
    });
    expect(proposeSpy.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });

    mockJson(409, { error: "org_memory_base_conflict" });
    await expect(
      orgMemoryProposalsApi.propose("co-1", { targetPath: "ORG_MEMORY.md", proposedContent: "x", rationale: "r" }),
    ).rejects.toMatchObject({ status: 409, message: "org_memory_base_conflict" });

    const approveSpy = mockJson(200, {
      approval: { ...proposal, status: "approved" },
      file: { path: "ORG_MEMORY.md", size: 3, language: "markdown", markdown: true, editable: true, content: "new", sha256: "b".repeat(64) },
    });
    const approved = await orgMemoryProposalsApi.approve("co-1", "prop-1");
    expect(approveSpy.mock.calls[0]?.[1]?.body).toBe("{}");
    expect(approved.file.sha256).toBe("b".repeat(64));

    const approveNoteSpy = mockJson(200, {
      approval: { ...proposal, status: "approved", decisionNote: "Ship it" },
      file: { path: "ORG_MEMORY.md", size: 3, language: "markdown", markdown: true, editable: true, content: "new", sha256: "b".repeat(64) },
    });
    await orgMemoryProposalsApi.approve("co-1", "prop-1", { decisionNote: "Ship it" });
    expect(approveNoteSpy.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ decisionNote: "Ship it" }));

    const rejectSpy = mockJson(200, { ...proposal, status: "rejected" });
    const rejected = await orgMemoryProposalsApi.reject("co-1", "prop-1");
    expect(rejectSpy.mock.calls[0]?.[1]?.body).toBe("{}");
    expect(rejected.status).toBe("rejected");
  });
});

describe("queryKeys prefix-match for capabilities and orgMemoryProposals", () => {
  it("matches company root and proposal root prefixes without cross-company bleed", () => {
    expect(prefixMatches(queryKeys.companies.all, queryKeys.companies.capabilities("co-1"))).toBe(true);
    expect(prefixMatches(queryKeys.companies.detail("co-1"), queryKeys.companies.capabilities("co-1"))).toBe(true);
    expect(prefixMatches(queryKeys.companies.detail("co-2"), queryKeys.companies.capabilities("co-1"))).toBe(false);

    const root = queryKeys.orgMemoryProposals.root("co-1");
    expect(prefixMatches(root, queryKeys.orgMemoryProposals.list("co-1"))).toBe(true);
    expect(prefixMatches(root, queryKeys.orgMemoryProposals.list("co-1", "pending"))).toBe(true);
    expect(prefixMatches(root, queryKeys.orgMemoryProposals.detail("co-1", "prop-1"))).toBe(true);
    expect(prefixMatches(root, queryKeys.orgMemoryProposals.list("co-2"))).toBe(false);
  });
});
