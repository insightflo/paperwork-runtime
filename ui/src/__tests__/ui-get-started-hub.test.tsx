// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authApi } from "@/api/auth";
import { SetupQuickResources } from "@/components/onboarding/SetupQuickResources";
import { SetupReadinessStrip } from "@/components/onboarding/SetupReadinessStrip";
import { DASHBOARD_BANNER_DISMISSED_KEY } from "@/components/onboarding/SidebarSetupProgress";
import { queryKeys } from "@/lib/queryKeys";
import { computeWorkspaceSetupSteps, type WorkspaceSetupProgress } from "@/lib/workspace-setup-steps";
import { GetStarted } from "@/pages/GetStarted";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type MockProgress = WorkspaceSetupProgress & {
  isLoading: boolean;
  canManageInstanceSettings: boolean;
  canManageMembers: boolean;
  socialProviders: Array<{ id: "google" | "github" | "microsoft" | "oidc"; label: string }>;
  checklistFlags: { skipSocialAuth?: boolean; skipTeamInvite?: boolean; dismissedAt?: string | null };
  selectedCompanyId: string | null;
  selectedCompany: { id: string; name: string; issuePrefix: string } | null;
};

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  setBreadcrumbs: vi.fn(),
  saveSetupChecklistFlag: vi.fn(),
  progress: null as MockProgress | null,
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useNavigate: () => mocks.navigate };
});
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: mocks.setBreadcrumbs }) }));
vi.mock("@/context/DialogContext", () => ({ useOptionalDialog: () => null }));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: mocks.progress?.selectedCompany ? [mocks.progress.selectedCompany] : [],
    selectedCompanyId: mocks.progress?.selectedCompanyId ?? null,
    selectedCompany: mocks.progress?.selectedCompany ?? null,
  }),
}));
vi.mock("@/lib/workspace-setup-steps", async () => {
  const actual = await vi.importActual<typeof import("@/lib/workspace-setup-steps")>("@/lib/workspace-setup-steps");
  return {
    ...actual,
    useWorkspaceSetupProgress: () => mocks.progress!,
    saveSetupChecklistFlag: (...args: unknown[]) => mocks.saveSetupChecklistFlag(...args),
  };
});

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW_HEX_RE = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_RE = /\bslate-[a-z0-9-/[\].]*/g;

function makeProgress(opts: { allDone?: boolean; skipSocialAuth?: boolean; skipTeamInvite?: boolean; prefix?: string | null } = {}): MockProgress {
  const socialProviders = opts.allDone && !opts.skipSocialAuth ? [{ id: "google" as const, label: "Google" }] : [];
  const computed = computeWorkspaceSetupSteps({
    hasCompany: true,
    companyName: "Research Co",
    socialProviders,
    skipSocialAuth: opts.skipSocialAuth ?? false,
    agentCount: opts.allDone ? 1 : 0,
    firstAgentName: opts.allDone ? "CEO" : null,
    workItemCount: opts.allDone ? 2 : 0,
    memberCount: opts.allDone && !opts.skipTeamInvite ? 2 : 1,
    skipTeamInvite: opts.skipTeamInvite ?? false,
  });
  return {
    ...computed,
    isLoading: false,
    canManageInstanceSettings: true,
    canManageMembers: true,
    socialProviders,
    checklistFlags: { skipSocialAuth: opts.skipSocialAuth ?? false, skipTeamInvite: opts.skipTeamInvite ?? false, dismissedAt: null },
    selectedCompanyId: opts.prefix === null ? null : "c-res",
    selectedCompany: opts.prefix === null ? null : { id: "c-res", name: "Research Co", issuePrefix: opts.prefix ?? "RES" },
  };
}

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  mocks.progress = makeProgress({ allDone: true });
  mocks.saveSetupChecklistFlag.mockResolvedValue({});
  vi.spyOn(authApi, "getSession").mockResolvedValue({ user: { id: "u1", name: "Kwak", email: "k@example.com" }, session: { id: "s1", userId: "u1" } } as never);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 403 }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function renderNode(node: ReactNode, initialEntry = "/RES/get-started") {
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[initialEntry]}>{node}</MemoryRouter></QueryClientProvider>);
  });
  await settle();
  await settle();
}

describe("GetStarted Round 8 hub", () => {
  it("renders 5/5 SetupCompleteCard with company-prefixed CTAs and reopens step on '다시 설정하기'", async () => {
    await renderNode(<GetStarted />);
    expect(host.textContent).toContain("초기 설정이 모두 완료되었습니다");
    expect(host.textContent).toContain("워크스페이스 · 인증/이메일 · 에이전트 · 첫 작업 · 팀 초대");
    expect(host.querySelector('a[href="/RES/dashboard"]')).not.toBeNull();
    expect(host.querySelector('a[href="/RES/missions"]')).not.toBeNull();
    expect(host.querySelector('a[href="/RES/workflows"]')).not.toBeNull();

    const reopenAuthBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Google 소셜 로그인 설정 다시 설정하기"]')!;
    await act(async () => { reopenAuthBtn.click(); });
    expect(host.textContent).toContain("3단계로 Google OAuth 빠르게 연결하기");
  });

  it("calls saveSetupChecklistFlag(..., false) on '건너뛰기 취소' and invalidates canonical generalSettings key", async () => {
    mocks.progress = makeProgress({ allDone: true, skipSocialAuth: true, skipTeamInvite: true });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    await renderNode(<GetStarted />);

    const undoAuthBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Google 소셜 로그인 설정 건너뛰기 취소"]')!;
    expect(undoAuthBtn.textContent).toContain("건너뛰기 취소");
    await act(async () => { undoAuthBtn.click(); });
    await settle();
    expect(mocks.saveSetupChecklistFlag).toHaveBeenCalledWith({ skipSocialAuth: false }, true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.instance.generalSettings });

    const undoTeamBtn = host.querySelector<HTMLButtonElement>('button[aria-label="팀원 초대 및 권한 확인 건너뛰기 취소"]')!;
    await act(async () => { undoTeamBtn.click(); });
    await settle();
    expect(mocks.saveSetupChecklistFlag).toHaveBeenCalledWith({ skipTeamInvite: false }, true);
  });

  it("navigates '나중에 설정' to company-prefixed /RES/missions and restores dismissed dashboard banner", async () => {
    window.localStorage.setItem(DASHBOARD_BANNER_DISMISSED_KEY, "true");
    await renderNode(<GetStarted />);

    const laterBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "나중에 설정")!;
    await act(async () => { laterBtn.click(); });
    expect(mocks.navigate).toHaveBeenCalledWith("/RES/missions");

    const restoreBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("대시보드 배너 다시 표시"))!;
    expect(restoreBtn).not.toBeNull();
    await act(async () => { restoreBtn.click(); });
    expect(window.localStorage.getItem(DASHBOARD_BANNER_DISMISSED_KEY)).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("대시보드 온보딩 배너를 다시 표시합니다.");
  });

  it("handles 404/403/network errors gracefully in SetupReadinessStrip and renders readiness pills on 200", async () => {
    for (const stub of [
      vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      vi.fn().mockResolvedValue({ ok: false, status: 403 }),
      vi.fn().mockRejectedValue(new Error("network down")),
    ]) {
      queryClient.clear();
      vi.stubGlobal("fetch", stub);
      await renderNode(<SetupReadinessStrip />);
      expect(host.textContent).toContain("환경 진단은 관리자 권한에서 표시됩니다");
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.innerHTML).not.toContain("--pw-token-danger");
    }

    queryClient.clear();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true, httpsOk: true, originMismatch: false, hasEmailDelivery: true, hasSocialAuth: true,
        adapters: { claude_local: { registered: true, envReady: true }, codex_local: { registered: true, envReady: false } },
      }),
    }));
    await renderNode(<SetupReadinessStrip />);
    expect(host.textContent).toContain("HTTPS · Origin 일치");
    expect(host.textContent).toContain("이메일(SMTP) 준비됨");
    expect(host.textContent).toContain("소셜 로그인 활성");
    expect(host.textContent).toContain("로컬 어댑터 1/2 준비됨");
  });

  it("copies CLI doctor and Docker commands in SetupQuickResources with role=status confirmation", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await renderNode(<SetupQuickResources />);

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="CLI 진단 명령어 복사"]')!.click(); });
    expect(writeText).toHaveBeenCalledWith("npx @paperwork/cli doctor --fix");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("명령어를 복사했습니다.");

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Docker 실행 명령어 복사"]')!.click(); });
    expect(writeText).toHaveBeenCalledWith("docker compose up -d");
  });

  it("enforces read-only SidebarSetupProgress, valid spacing, deduplicated keys, and zero raw hex / slate-*", () => {
    const round8Files = [
      "components/onboarding/SetupCompleteCard.tsx",
      "components/onboarding/SetupReadinessStrip.tsx",
      "components/onboarding/SetupQuickResources.tsx",
      "components/onboarding/SidebarSetupProgress.tsx",
      "components/onboarding/WorkspaceSetupCard.tsx",
      "pages/GetStarted.tsx",
    ];
    for (const rel of round8Files) {
      const src = readFileSync(resolve(SRC_ROOT, rel), "utf8");
      expect(src.match(RAW_HEX_RE) ?? [], `${rel} raw hex`).toEqual([]);
      expect(src.match(SLATE_CLASS_RE) ?? [], `${rel} slate-*`).toEqual([]);
    }
    const sidebarSrc = readFileSync(resolve(SRC_ROOT, "components/onboarding/SidebarSetupProgress.tsx"), "utf8");
    expect(sidebarSrc).not.toMatch(/\buseMutation\b/);
    expect(sidebarSrc).not.toMatch(/\buseQueryClient\b/);
    expect(sidebarSrc).toContain("export const DASHBOARD_BANNER_DISMISSED_KEY");

    const cardSrc = readFileSync(resolve(SRC_ROOT, "components/onboarding/WorkspaceSetupCard.tsx"), "utf8");
    expect(cardSrc).not.toContain("pl-13");
    expect(cardSrc).toContain("pl-12");

    const getStartedSrc = readFileSync(resolve(SRC_ROOT, "pages/GetStarted.tsx"), "utf8");
    expect(getStartedSrc).not.toContain('["instance-settings", "general"]');
  });
});
