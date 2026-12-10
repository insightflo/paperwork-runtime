/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company, PermissionScope, WorkspaceCapabilitiesSnapshot } from "@paperwork/shared";
import { CompanyContext, type CompanyRole } from "../context/CompanyContext";
import { ToastProvider } from "../context/ToastContext";
import { AccessSettingsSection } from "../components/access-settings/AccessSettingsSection";
import { AccessUsersView } from "../components/access-settings/AccessUsersView";
import { AccessGroupDetail, AccessGroupScopeContext } from "../components/access-settings/AccessGroupDetail";
import { AccessGroupsView } from "../components/access-settings/AccessGroupsView";
import { OrgHumanMembersPanel } from "../components/org/OrgHumanMembersPanel";
import { accessApi, type CompanyAccessMember, type PermissionGroup, type PermissionGroupDetail } from "../api/access";
import { agentsApi } from "../api/agents";
import { projectsApi } from "../api/projects";
import { companiesApi } from "../api/companies";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../api/access", () => ({
  accessApi: {
    listMembers: vi.fn(async () => []), listPermissionGroups: vi.fn(async () => []),
    getPermissionGroup: vi.fn(async () => null), searchUsers: vi.fn(async () => []),
    updateMemberPermissions: vi.fn(async () => ({})), updatePermissionGroupPermissions: vi.fn(async () => []),
  },
}));
vi.mock("../api/auth", () => ({
  authApi: { getSession: vi.fn(async () => null), listSessions: vi.fn(async () => []) },
  authErrorMessage: (_e: unknown, fallback: string) => fallback,
}));
vi.mock("../api/companies", () => ({ companiesApi: { capabilities: vi.fn() } }));
vi.mock("../api/client", () => ({ api: { get: vi.fn(async () => []) } }));
vi.mock("../api/projects", () => ({ projectsApi: { list: vi.fn(async () => []) } }));
vi.mock("../api/agents", () => ({ agentsApi: { list: vi.fn(async () => []) } }));

const P1 = "11111111-1111-4111-8111-111111111111";
const A1 = "22222222-2222-4222-8222-222222222222";
const PROJECTS = [{ id: P1, name: "Alpha" }];
const AGENTS = [{ id: A1, name: "Eng Lead" }];
const COMPANY = { id: "co-1", name: "Acme", issuePrefix: "ACME", status: "active" } as unknown as Company;

const makeCaps = (role: CompanyRole): WorkspaceCapabilitiesSnapshot => ({
  companyId: "co-1", role, isInstanceAdmin: false, isLocalImplicit: false, grants: [], allowedActions: [],
  agentTurnPolicy: { maxTurnsPerRun: 20, maxWallClockSec: 600 },
  actions: { "workspace:read": true, "mission:write": true, "approval:decide": true, "org:settings": true, "members:manage": true, "agent:create": true },
} as unknown as WorkspaceCapabilitiesSnapshot);

const makeMember = (id: string, name: string, grants: Array<{ permissionKey: string; scope: PermissionScope | null; scopeKey?: string }>): CompanyAccessMember => ({
  id, companyId: "co-1", principalType: "user", principalId: `u-${id}`, status: "active", membershipRole: "member",
  createdAt: new Date(), updatedAt: new Date(), groupMemberships: [], user: { id: `u-${id}`, name, email: `${id}@example.com` },
  grants: grants.map((g, idx) => ({ id: `g-${id}-${idx}`, companyId: "co-1", principalType: "user", principalId: `u-${id}`, permissionKey: g.permissionKey, scope: g.scope, scopeKey: g.scopeKey, grantedByUserId: null, createdAt: new Date(), updatedAt: new Date() })),
}) as unknown as CompanyAccessMember;

const GROUP: PermissionGroup = {
  id: "grp-1", companyId: "co-1", name: "Ops", description: "Scoped ops", status: "active",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 15)); });
const setSelect = (el: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("change", { bubbles: true }));
};

async function mount(node: ReactNode) {
  await act(async () => {
    root.render(
      <MemoryRouter><QueryClientProvider client={qc}>
        <CompanyContext.Provider value={{ companies: [COMPANY], selectedCompanyId: "co-1", selectedCompany: COMPANY, currentRole: "admin", canWrite: true, canAdmin: true, isViewer: false, selectionSource: "manual", loading: false, error: null, setSelectedCompanyId: vi.fn(), reloadCompanies: vi.fn(async () => {}), createCompany: vi.fn(async () => COMPANY) }}>
          <ToastProvider>{node}</ToastProvider>
        </CompanyContext.Provider>
      </QueryClientProvider></MemoryRouter>,
    );
  });
  await flush();
  await flush();
}

beforeEach(() => {
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.clearAllMocks();
  vi.mocked(companiesApi.capabilities).mockResolvedValue(makeCaps("admin"));
  vi.mocked(projectsApi.list).mockResolvedValue(PROJECTS as never);
  vi.mocked(agentsApi.list).mockResolvedValue(AGENTS as never);
});
afterEach(async () => { await act(async () => root.unmount()); qc.clear(); host.remove(); });

describe("RBAC Phase 2 S2.4b UI scoped grants", () => {
  it("1. persists project & agent_subtree scopes via AccessSettingsSection controller without clobbering scope to null", async () => {
    const member = makeMember("m-1", "Operator One", [
      { permissionKey: "tasks:assign_scope", scope: null, scopeKey: "company" },
    ]);
    vi.mocked(accessApi.listMembers).mockResolvedValue([member]);
    await mount(<AccessSettingsSection selectedCompanyId="co-1" />);

    const picker = host.querySelector('[data-testid="scope-grant-picker-tasks:assign_scope"]')!;
    expect(picker).not.toBeNull();
    await act(async () => { setSelect(picker.querySelector('select[aria-label="범위 유형"]')!, "project"); });
    await act(async () => { setSelect(picker.querySelector('select[aria-label="대상 프로젝트"]')!, P1); });
    const addBtn = [...picker.querySelectorAll("button")].find((b) => b.textContent?.includes("범위 추가"))!;
    await act(async () => { addBtn.click(); });
    await flush();

    expect(accessApi.updateMemberPermissions).toHaveBeenCalledWith("co-1", "m-1", [
      { permissionKey: "tasks:assign_scope", scope: null },
      { permissionKey: "tasks:assign_scope", scope: { kind: "project", projectId: P1 } },
    ]);
  });

  it("2. supports multi-scope add, single-scope remove, and uncheck-all-scopes in AccessUsersView", async () => {
    const onUpdateUserGrants = vi.fn();
    const member = makeMember("m-2", "Operator Two", [
      { permissionKey: "tasks:assign_scope", scope: null, scopeKey: "company" },
      { permissionKey: "tasks:assign_scope", scope: { kind: "project", projectId: P1 }, scopeKey: `project:${P1}` },
      { permissionKey: "agents:create", scope: { kind: "agent_subtree", rootAgentId: A1 }, scopeKey: `agent_subtree:${A1}` },
    ]);
    await mount(
      <AccessUsersView
        members={[member]} groupById={new Map()} disabled={false} onToggleGrant={vi.fn()} onUpdateUserGrants={onUpdateUserGrants}
        projects={PROJECTS} agents={AGENTS} memberSearchQuery="" onMemberSearchQueryChange={vi.fn()}
        searchResults={[]} searchLoading={false} searchError={null} selectedUserId={null} onSelectUser={vi.fn()}
        addUserPending={false} onAddSelectedUser={vi.fn()}
      />,
    );

    const picker = host.querySelector('[data-testid="scope-grant-picker-tasks:assign_scope"]')!;
    await act(async () => { setSelect(picker.querySelector('select[aria-label="범위 유형"]')!, "agent_subtree"); });
    await act(async () => { setSelect(picker.querySelector('select[aria-label="대상 에이전트"]')!, A1); });
    const addBtn = [...picker.querySelectorAll("button")].find((b) => b.textContent?.includes("범위 추가"))!;
    await act(async () => { addBtn.click(); });

    expect(onUpdateUserGrants).toHaveBeenLastCalledWith(member, [
      { permissionKey: "tasks:assign_scope", scope: null },
      { permissionKey: "tasks:assign_scope", scope: { kind: "project", projectId: P1 } },
      { permissionKey: "agents:create", scope: { kind: "agent_subtree", rootAgentId: A1 } },
      { permissionKey: "tasks:assign_scope", scope: { kind: "agent_subtree", rootAgentId: A1 } },
    ]);

    const removeBtn = picker.querySelector<HTMLButtonElement>('button[aria-label="프로젝트: Alpha 범위 제거"]')!;
    await act(async () => { removeBtn.click(); });
    expect(onUpdateUserGrants).toHaveBeenLastCalledWith(member, [
      { permissionKey: "tasks:assign_scope", scope: null },
      { permissionKey: "agents:create", scope: { kind: "agent_subtree", rootAgentId: A1 } },
    ]);

    const scopedCheckbox = picker.parentElement!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => { scopedCheckbox.click(); });
    expect(onUpdateUserGrants).toHaveBeenLastCalledWith(member, [
      { permissionKey: "agents:create", scope: { kind: "agent_subtree", rootAgentId: A1 } },
    ]);
  });

  it("3. persists group scoped grants via AccessGroupDetail and AccessGroupScopeContext", async () => {
    const onUpdateGroupGrants = vi.fn();
    const detail: PermissionGroupDetail = {
      ...GROUP, members: [],
      grants: [{ id: "gg-1", companyId: "co-1", principalType: "user", principalId: "grp-1", permissionKey: "agents:create", scope: { kind: "project", projectId: P1 }, scopeKey: `project:${P1}`, grantedByUserId: null, createdAt: new Date(), updatedAt: new Date() }],
    };
    await mount(
      <AccessGroupScopeContext.Provider value={{ onUpdateGroupGrants, projects: PROJECTS, agents: AGENTS }}>
        <AccessGroupsView
          permissionGroups={[GROUP]} userMembers={[]} selectedGroupId={GROUP.id} selectedGroup={GROUP} selectedGroupDetail={detail}
          selectedGroupDetailLoading={false} selectedGroupDetailError={null} newGroupName="" newGroupDescription=""
          editingGroupName={GROUP.name} editingGroupDescription="Scoped ops" creating={false} disabled={false}
          onSelectGroup={vi.fn()} onNewGroupNameChange={vi.fn()} onNewGroupDescriptionChange={vi.fn()}
          onEditingGroupNameChange={vi.fn()} onEditingGroupDescriptionChange={vi.fn()} onCreateGroup={vi.fn()}
          onSaveGroup={vi.fn()} onToggleStatus={vi.fn()} onDeleteGroup={vi.fn()} onToggleMember={vi.fn()} onToggleGrant={vi.fn()}
        />
      </AccessGroupScopeContext.Provider>,
    );

    const picker = host.querySelector('[data-testid="scope-grant-picker-agents:create"]')!;
    await act(async () => { setSelect(picker.querySelector('select[aria-label="범위 유형"]')!, "agent_subtree"); });
    await act(async () => { setSelect(picker.querySelector('select[aria-label="대상 에이전트"]')!, A1); });
    await act(async () => { [...picker.querySelectorAll("button")].find((b) => b.textContent?.includes("범위 추가"))!.click(); });

    expect(onUpdateGroupGrants).toHaveBeenCalledWith(GROUP, [
      { permissionKey: "agents:create", scope: { kind: "project", projectId: P1 } },
      { permissionKey: "agents:create", scope: { kind: "agent_subtree", rootAgentId: A1 } },
    ]);

    const directCb = vi.fn();
    await mount(
      <AccessGroupDetail
        group={GROUP} detail={detail} detailLoading={false} detailError={null} members={[]}
        editingName={GROUP.name} editingDescription="" disabled={false} onEditingNameChange={vi.fn()}
        onEditingDescriptionChange={vi.fn()} onSaveGroup={vi.fn()} onToggleStatus={vi.fn()} onDeleteGroup={vi.fn()}
        onToggleMember={vi.fn()} onToggleGrant={vi.fn()} onUpdateGroupGrants={directCb} projects={PROJECTS} agents={AGENTS}
      />,
    );
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="프로젝트: Alpha 범위 제거"]')!.click();
    });
    expect(directCb).toHaveBeenCalledWith(GROUP, []);
  });

  it("4. renders Warm Paper scope chips in OrgHumanMembersPanel and enforces token hygiene", async () => {
    vi.mocked(accessApi.listMembers).mockResolvedValue([
      makeMember("m-org", "Operator Three", [
        { permissionKey: "tasks:assign", scope: null, scopeKey: "company" },
        { permissionKey: "tasks:assign_scope", scope: { kind: "project", projectId: P1 }, scopeKey: `project:${P1}` },
        { permissionKey: "agents:create", scope: { kind: "agent_subtree", rootAgentId: A1 }, scopeKey: `agent_subtree:${A1}` },
      ]),
    ]);
    await mount(<OrgHumanMembersPanel companyId="co-1" companyPrefix="ACME" />);
    expect(host.querySelector('[data-testid="org-member-scope-m-org-company"]')?.textContent).toBe("회사 전체");
    expect(host.querySelector(`[data-testid="org-member-scope-m-org-project:${P1}"]`)?.textContent).toBe("프로젝트: Alpha");
    expect(host.querySelector(`[data-testid="org-member-scope-m-org-agent_subtree:${A1}"]`)?.textContent).toBe("하위 트리: Eng Lead");

    for (const rel of [
      "../components/access-settings/AccessUsersView.tsx",
      "../components/access-settings/AccessGroupDetail.tsx",
      "../components/org/OrgHumanMembersPanel.tsx",
    ]) {
      const src = readFileSync(resolve(import.meta.dirname, rel), "utf8");
      expect(src, `${rel} 0 raw #hex`).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
      expect(src, `${rel} 0 slate/cyan/zinc`).not.toMatch(/\b(slate|cyan|zinc)-\d+/);
    }
  });
});
