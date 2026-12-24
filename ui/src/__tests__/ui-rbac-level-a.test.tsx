/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company, WorkspaceCapabilitiesSnapshot } from "@paperwork/shared";
import { CompanyContext, CompanyProvider, resolveCompanyRole, useCompany, type CompanyRole } from "../context/CompanyContext";
import { ToastProvider } from "../context/ToastContext";
import { AccessSettingsSection } from "../components/access-settings/AccessSettingsSection";
import { AccountPendingPage, InstanceAdminGuard } from "../components/access-settings/AccessRouteGuards";
import { OrgHumanMembersPanel } from "../components/org/OrgHumanMembersPanel";
import { MobileBottomNav } from "../components/MobileBottomNav";
import { SidebarAgents } from "../components/SidebarAgents";
import { SidebarFooterBar } from "../components/LayoutChrome";
import { InstanceUsers } from "../pages/InstanceUsers";
import { OrgChart } from "../pages/OrgChart";
import { accessApi } from "../api/access";
import { authApi } from "../api/auth";
import { companiesApi } from "../api/companies";
import { api } from "../api/client";
import { healthApi } from "../api/health";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../api/access", () => ({
  accessApi: {
    getMe: vi.fn(), listMembers: vi.fn(async () => []), listPermissionGroups: vi.fn(async () => []),
    getPermissionGroup: vi.fn(), listAdminUsers: vi.fn(), approveAdminUser: vi.fn(),
    promoteInstanceAdmin: vi.fn(), demoteInstanceAdmin: vi.fn(),
  },
}));
vi.mock("../api/auth", () => ({
  authApi: { getSession: vi.fn(async () => null), listSessions: vi.fn(async () => []), signOut: vi.fn(async () => undefined) },
  authErrorMessage: (_e: unknown, fallback: string) => fallback,
}));
vi.mock("../api/companies", () => ({ companiesApi: { list: vi.fn(async () => []), capabilities: vi.fn() } }));
vi.mock("../api/client", () => ({ api: { get: vi.fn(async () => []) }, ApiError: class ApiError extends Error { status = 500; } }));
vi.mock("../api/health", () => ({ healthApi: { get: vi.fn(async () => ({ deploymentMode: "authenticated" })) } }));
vi.mock("../api/agents", () => ({
  agentsApi: { list: vi.fn(async () => []), org: vi.fn(async () => [{ id: "ag-1", name: "CEO Bot", role: "ceo", status: "running", reports: [] }]) },
}));
vi.mock("../api/heartbeats", () => ({ heartbeatsApi: { liveRunsForCompany: vi.fn(async () => []) } }));
vi.mock("../api/operator-decisions", () => ({ operatorDecisionsApi: { list: vi.fn(async () => ({ data: [] })) } }));
vi.mock("../hooks/useInboxBadge", () => ({ useInboxBadge: () => ({ inbox: 0 }) }));
vi.mock("../context/DialogContext", () => ({ useDialog: () => ({ openNewIssue: vi.fn(), openNewAgent: vi.fn() }) }));
vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));

const COMPANY = {
  id: "co-1", name: "Acme Corp", description: null, status: "active", pauseReason: null, pausedAt: null,
  issuePrefix: "ACME", issueCounter: 1, budgetMonthlyCents: 0, spentMonthlyCents: 0,
  requireBoardApprovalForNewAgents: false, brandColor: null, logoAssetId: null, logoUrl: null,
  timezone: null, workProductRoot: null, defaultLanguage: "ko", createdAt: new Date(), updatedAt: new Date(),
} as unknown as Company;

function makeCaps(role: CompanyRole, overrides: Partial<WorkspaceCapabilitiesSnapshot["actions"]> = {}): WorkspaceCapabilitiesSnapshot {
  const isAdmin = role === "owner" || role === "admin";
  const isWriter = isAdmin || role === "member";
  return {
    companyId: "co-1", role, isInstanceAdmin: false, isLocalImplicit: false, grants: [], allowedActions: [],
    agentTurnPolicy: { maxTurnsPerRun: 20, maxWallClockSec: 600 },
    actions: {
      "workspace:read": true, "mission:write": isWriter, "approval:decide": isAdmin,
      "org:settings": isAdmin, "members:manage": isAdmin, "agent:create": isAdmin, ...overrides,
    },
  } as unknown as WorkspaceCapabilitiesSnapshot;
}

function makeCtx(role: CompanyRole) {
  const canAdmin = role === "owner" || role === "admin";
  const canWrite = canAdmin || role === "member";
  return {
    companies: [COMPANY], selectedCompanyId: COMPANY.id, selectedCompany: COMPANY, currentRole: role,
    canWrite, canAdmin, isViewer: role === "viewer", selectionSource: "manual" as const, loading: false, error: null,
    setSelectedCompanyId: vi.fn(), reloadCompanies: vi.fn(async () => {}), createCompany: vi.fn(async () => COMPANY),
  };
}

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 15)); });
async function mount(node: ReactNode, role: CompanyRole = "viewer") {
  await act(async () => {
    root.render(
      <MemoryRouter><QueryClientProvider client={qc}><CompanyContext.Provider value={makeCtx(role)}>
        <ToastProvider>{node}</ToastProvider>
      </CompanyContext.Provider></QueryClientProvider></MemoryRouter>,
    );
  });
  await flush();
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.clearAllMocks();
  vi.mocked(healthApi.get).mockResolvedValue({ deploymentMode: "authenticated" } as never);
  vi.mocked(companiesApi.capabilities).mockResolvedValue(makeCaps("viewer"));
});
afterEach(async () => { await act(async () => root.unmount()); qc.clear(); host.remove(); });

describe("Wave 10B Level A UI RBAC", () => {
  it("1. fails closed in CompanyContext when myRole is missing", async () => {
    expect(resolveCompanyRole(null)).toBe("viewer");
    expect(resolveCompanyRole(COMPANY)).toBe("viewer");
    vi.mocked(companiesApi.list).mockResolvedValue([COMPANY]);
    let snapshot: { role: CompanyRole; canWrite: boolean; canAdmin: boolean } | null = null;
    function Probe() {
      const ctx = useCompany();
      snapshot = { role: ctx.currentRole, canWrite: ctx.canWrite, canAdmin: ctx.canAdmin };
      return null;
    }
    await act(async () => {
      root.render(<QueryClientProvider client={qc}><CompanyProvider><Probe /></CompanyProvider></QueryClientProvider>);
    });
    await flush();
    expect(snapshot).toEqual({ role: "viewer", canWrite: false, canAdmin: false });
  });

  it("2. renders AccessSettingsSection Security tab & MyPermissionsCard for viewer with zero admin queries", async () => {
    vi.mocked(companiesApi.capabilities).mockResolvedValue(makeCaps("viewer"));
    await mount(<AccessSettingsSection selectedCompanyId="co-1" />, "viewer");
    expect(host.querySelector('[data-testid="my-permissions-card"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="my-permissions-role"]')?.textContent).toContain("열람 전용");
    expect(host.textContent).toContain("내 계정 보안");
    expect(host.textContent).not.toContain("Active invites");
    expect(accessApi.listMembers).not.toHaveBeenCalled();
    expect(accessApi.listPermissionGroups).not.toHaveBeenCalled();
    expect(api.get).not.toHaveBeenCalled();
  });

  it("3. InstanceUsers lists status tabs and distinguishes pending approval vs suspended reactivation", async () => {
    const pendingUser = { id: "u-pend", name: "New Joiner", email: "new@example.com", signupStatus: "pending" as const, isInstanceAdmin: false, memberships: [] };
    const suspendedUser = {
      id: "u-susp", name: "Paused User", email: "paused@example.com", signupStatus: "suspended" as const, isInstanceAdmin: false,
      memberships: [{ companyId: "co-1", companyName: "Acme Corp", membershipRole: "member", status: "suspended" }],
    };
    vi.mocked(accessApi.listAdminUsers).mockImplementation(async (params) => ({
      counts: { pending: 1, suspended: 1, active: 2, all: 4 },
      users: params?.status === "suspended" ? [suspendedUser] : [pendingUser],
    }) as never);
    vi.mocked(accessApi.approveAdminUser).mockResolvedValue({} as never);

    await mount(<InstanceUsers />, "owner");
    const tabLabels = [...host.querySelectorAll('[role="tab"]')].map((el) => el.textContent);
    for (const label of ["승인 대기", "정지됨", "활성", "전체"]) {
      expect(tabLabels.some((text) => text?.includes(label))).toBe(true);
    }

    const approveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("가입 승인 / 권한 부여"))!;
    await act(async () => approveBtn.click());
    await flush();
    expect(accessApi.approveAdminUser).toHaveBeenCalledWith("u-pend", { companyId: "co-1", role: "viewer", reactivateSuspended: false });

    const suspendedTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent?.includes("정지됨"))!;
    await act(async () => suspendedTab.click());
    await flush();
    const reactivateBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("정지 해제 및 승인"))!;
    expect(reactivateBtn).toBeTruthy();
    await act(async () => reactivateBtn.click());
    await flush();
    expect(accessApi.approveAdminUser).toHaveBeenCalledWith("u-susp", { companyId: "co-1", role: "viewer", reactivateSuspended: true });
  });

  it("4. AccountPendingPage differentiates pending vs suspended and InstanceAdminGuard blocks non-admins with 403", async () => {
    await mount(<AccountPendingPage status="pending" userEmail="wait@example.com" />);
    expect(host.textContent).toContain("관리자 승인 대기 중입니다");
    await mount(<AccountPendingPage status="suspended" userEmail="stop@example.com" />);
    expect(host.textContent).toContain("계정 접근이 정지되었습니다");

    vi.mocked(accessApi.getMe).mockResolvedValue({ signupStatus: "active", isInstanceAdmin: false, companyIds: ["co-1"], rolesByCompany: { "co-1": "viewer" } });
    await mount(<InstanceAdminGuard><div>Secret Admin Panel</div></InstanceAdminGuard>);
    expect(host.querySelector('[data-testid="instance-admin-forbidden"]')).not.toBeNull();
    expect(host.textContent).toContain("403");
    expect(host.textContent).not.toContain("Secret Admin Panel");
  });

  it("5. OrgHumanMembersPanel & OrgChart show role badge and gate listMembers on members:manage", async () => {
    vi.mocked(companiesApi.capabilities).mockResolvedValue(makeCaps("viewer"));
    await mount(<OrgChart />, "viewer");
    expect(host.querySelector('[data-testid="org-human-members-panel"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="org-human-my-role"]')?.textContent).toContain("열람 전용");
    expect(accessApi.listMembers).not.toHaveBeenCalled();

    qc.clear();
    vi.mocked(companiesApi.capabilities).mockResolvedValue(makeCaps("admin"));
    vi.mocked(accessApi.listMembers).mockResolvedValue([
      { id: "m-1", principalType: "user", principalId: "u-1", membershipRole: "owner", status: "active", user: { name: "Alex Admin", email: "alex@example.com" }, grants: [], groupMemberships: [] },
    ] as never);
    await mount(<OrgHumanMembersPanel companyId="co-1" companyPrefix="ACME" />, "admin");
    expect(accessApi.listMembers).toHaveBeenCalledWith("co-1");
    expect(host.textContent).toContain("Alex Admin");
  });

  it("6. gates MobileBottomNav Create, SidebarAgents New agent, and LayoutChrome instance settings gear", async () => {
    const chrome = (
      <>
        <MobileBottomNav visible />
        <SidebarAgents />
        <SidebarFooterBar instanceSettingsTarget="/instance/settings/general" theme="light" nextTheme="dark" onToggleTheme={vi.fn()} />
      </>
    );
    vi.mocked(companiesApi.capabilities).mockResolvedValue(makeCaps("viewer"));
    vi.mocked(accessApi.getMe).mockResolvedValue({ signupStatus: "active", isInstanceAdmin: false, companyIds: ["co-1"], rolesByCompany: { "co-1": "viewer" } });
    await mount(chrome, "viewer");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("Create"))).toBe(false);
    expect(host.querySelector('button[aria-label="New agent"]')).toBeNull();
    expect(host.querySelector('a[aria-label="Instance settings"]')).toBeNull();

    await act(async () => root.unmount());
    root = createRoot(host);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    vi.mocked(companiesApi.capabilities).mockResolvedValue(makeCaps("admin"));
    vi.mocked(accessApi.getMe).mockResolvedValue({ signupStatus: "active", isInstanceAdmin: true, companyIds: ["co-1"], rolesByCompany: { "co-1": "admin" } });
    await mount(chrome, "admin");
    await flush();
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("Create"))).toBe(true);
    expect(host.querySelector('button[aria-label="New agent"]')).not.toBeNull();
    expect(host.querySelector('a[aria-label="Instance settings"]')).not.toBeNull();
  });

  it("7. enforces Warm Paper token hygiene and <1000L cap across new Wave 10B UI files", () => {
    const files = [
      "../components/access-settings/MyPermissionsCard.tsx", "../components/access-settings/AccessRouteGuards.tsx",
      "../pages/InstanceUsers.tsx", "../components/org/OrgHumanMembersPanel.tsx",
      "../components/InstanceSidebar.tsx", "../components/LayoutChrome.tsx",
      "../components/MobileBottomNav.tsx", "../components/SidebarAgents.tsx", "../components/CommandPalette.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(import.meta.dirname, rel), "utf8");
      expect(src.split("\n").length, `${rel} < 1000L`).toBeLessThan(1000);
      expect(src, `${rel} 0 raw #hex`).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
      expect(src, `${rel} 0 slate-*`).not.toMatch(/\bslate-\d+/);
      expect(src, `${rel} 0 h-screen`).not.toMatch(/\bh-screen\b/);
    }
  });
});
