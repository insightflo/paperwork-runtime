// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { patchInstanceGeneralSettingsSchema } from "@paperwork/shared";
import { accessApi } from "../api/access";
import { agentsApi } from "../api/agents";
import { authApi } from "../api/auth";
import { api } from "../api/client";
import { instanceSettingsApi, type UsageLimitGateGeneralSettings } from "../api/instanceSettings";
import { issuesApi } from "../api/issues";
import { missionsApi } from "../api/missions";
import { DashboardSetupBanner, SidebarSetupProgress } from "../components/onboarding/SidebarSetupProgress";
import { SetupStepGuidePanel } from "../components/onboarding/SetupStepGuidePanel";
import { WorkspaceSetupCard } from "../components/onboarding/WorkspaceSetupCard";
import { SocialAuthSettingsPanel } from "../components/settings/SocialAuthSettingsPanel";
import { computeWorkspaceSetupSteps } from "../lib/workspace-setup-steps";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mockCompany = {
  companies: [] as Array<{ id: string; name: string; issuePrefix: string }>,
  selectedCompanyId: null as string | null,
  selectedCompany: null as { id: string; name: string; issuePrefix: string } | null,
};
const mockCaps = { isLocalImplicit: false, isInstanceAdmin: true, can: () => true };

vi.mock("@/context/CompanyContext", () => ({ useCompany: () => mockCompany }));
vi.mock("@/hooks/useWorkspaceCapabilities", () => ({ useWorkspaceCapabilities: () => mockCaps }));
vi.mock("@/context/DialogContext", () => ({ useOptionalDialog: () => null }));

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW_HEX_RE = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_RE = /\bslate-[a-z0-9-/[\].]*/g;

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  mockCompany.companies = [{ id: "c1", name: "Acme", issuePrefix: "ACM" }];
  mockCompany.selectedCompanyId = "c1";
  mockCompany.selectedCompany = { id: "c1", name: "Acme", issuePrefix: "ACM" };
  mockCaps.isLocalImplicit = false;
  mockCaps.isInstanceAdmin = true;
  mockCaps.can = () => true;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function renderNode(node: ReactNode, initialEntry = "/ACM/dashboard") {
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[initialEntry]}>{node}</MemoryRouter></QueryClientProvider>);
  });
  await settle();
  await settle();
}

async function setInputValue(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("computeWorkspaceSetupSteps", () => {
  it("transitions 0/5 -> 3/5 -> 5/5 with nextActiveStepId and progressPercent", () => {
    const zero = computeWorkspaceSetupSteps({
      hasCompany: false, socialProviders: [], agentCount: 0, workItemCount: 0, memberCount: 0,
    });
    expect(zero.completedCount).toBe(0);
    expect(zero.progressPercent).toBe(0);
    expect(zero.isComplete).toBe(false);
    expect(zero.nextActiveStepId).toBe("workspace");
    expect(zero.steps[0]?.status).toBe("active");

    const three = computeWorkspaceSetupSteps({
      hasCompany: true, companyName: "Acme",
      socialProviders: [{ id: "google", label: "Google" }],
      agentCount: 1, firstAgentName: "CEO", workItemCount: 0, memberCount: 1,
    });
    expect(three.completedCount).toBe(3);
    expect(three.progressPercent).toBe(60);
    expect(three.isComplete).toBe(false);
    expect(three.nextActiveStepId).toBe("mission");
    expect(three.steps.find((s) => s.id === "mission")?.status).toBe("active");

    const five = computeWorkspaceSetupSteps({
      hasCompany: true, companyName: "Acme",
      socialProviders: [{ id: "google", label: "Google" }],
      agentCount: 2, firstAgentName: "CEO", workItemCount: 3, memberCount: 2,
    });
    expect(five.completedCount).toBe(5);
    expect(five.progressPercent).toBe(100);
    expect(five.isComplete).toBe(true);
    expect(five.nextActiveStepId).toBeNull();
  });

  it("treats skipSocialAuth and skipTeamInvite flags as completed", () => {
    const skipped = computeWorkspaceSetupSteps({
      hasCompany: true, companyName: "Solo", socialProviders: [],
      skipSocialAuth: true, agentCount: 1, workItemCount: 1, memberCount: 1, skipTeamInvite: true,
    });
    expect(skipped.completedCount).toBe(5);
    expect(skipped.isComplete).toBe(true);
    expect(skipped.nextActiveStepId).toBeNull();
    expect(skipped.steps.find((s) => s.id === "auth")?.completed).toBe(true);
    expect(skipped.steps.find((s) => s.id === "team")?.completed).toBe(true);
  });
});

describe("WorkspaceSetupCard", () => {
  it("renders X / 5 tabular counter, progressbar, completed checks, active CTA, and row selection", async () => {
    const progress = computeWorkspaceSetupSteps({
      hasCompany: true, companyName: "Acme", socialProviders: [], agentCount: 1, workItemCount: 0, memberCount: 1,
    });
    const onSelectStep = vi.fn();
    const onPrimaryAction = vi.fn();

    await renderNode(
      <WorkspaceSetupCard
        steps={progress.steps} completedCount={progress.completedCount} totalCount={progress.totalCount}
        progressPercent={progress.progressPercent} selectedStepId="auth"
        onSelectStep={onSelectStep} onPrimaryAction={onPrimaryAction}
      />,
    );

    const counter = Array.from(host.querySelectorAll("span")).find((el) => el.textContent?.trim() === "2 / 5");
    expect(counter?.className).toContain("tabular-nums");

    const bar = host.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("2");
    expect(bar?.getAttribute("aria-valuemax")).toBe("5");
    expect(host.querySelectorAll('[class*="--pw-token-success"]').length).toBeGreaterThanOrEqual(2);

    const cta = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Google 로그인 설정"))!;
    await act(async () => { cta.click(); });
    expect(onPrimaryAction).toHaveBeenCalledWith(expect.objectContaining({ id: "auth" }));

    const missionRow = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("첫 작업 실행"))!;
    await act(async () => { missionRow.click(); });
    expect(onSelectStep).toHaveBeenCalledWith("mission");
  });
});

describe("SetupStepGuidePanel", () => {
  const authStep = computeWorkspaceSetupSteps({
    hasCompany: true, socialProviders: [], agentCount: 0, workItemCount: 0, memberCount: 1,
  }).steps.find((s) => s.id === "auth")!;

  it("shows copyable Google callback URL, patches settings, and confirms instant hot-swap for admins", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const patchSpy = vi.spyOn(api, "patch").mockResolvedValueOnce({ ok: true });

    await renderNode(<SetupStepGuidePanel step={authStep} canManageInstanceSettings socialProviders={[]} selectedCompanyId="c1" />);

    const expectedCallback = `${window.location.origin}/api/auth/callback/google`;
    expect(host.textContent).toContain(expectedCallback);
    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Callback URI 복사"]')!;
    await act(async () => { copyBtn.click(); });
    expect(writeText).toHaveBeenCalledWith(expectedCallback);

    await setInputValue(host.querySelector<HTMLInputElement>("#setup-google-client-id")!, "goog-id-123");
    await setInputValue(host.querySelector<HTMLInputElement>("#setup-google-client-secret")!, "goog-sec-456");
    const submitBtn = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => { submitBtn.click(); });
    await settle();

    const expectedPayload = {
      socialAuth: { google: { enabled: true, clientId: "goog-id-123", clientSecret: "goog-sec-456" } },
    };
    expect(patchSpy).toHaveBeenCalledWith("/instance/settings/general", expectedPayload);
    const sentPayload = patchSpy.mock.calls[0]?.[1];
    expect(patchInstanceGeneralSettingsSchema.safeParse(sentPayload).success).toBe(true);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("재시작 없이 로그인 화면에 즉시 반영됐습니다.");
  });

  it("hides secret form cleanly for non-admins without triggering 403", async () => {
    const patchSpy = vi.spyOn(api, "patch");
    await renderNode(<SetupStepGuidePanel step={authStep} canManageInstanceSettings={false} socialProviders={[]} selectedCompanyId="c1" />);

    expect(host.querySelector("#setup-google-client-id")).toBeNull();
    expect(host.querySelector("#setup-google-client-secret")).toBeNull();
    expect(host.textContent).toContain("인스턴스 관리자가 설정 화면에서 Google OAuth를 켤 수 있습니다.");
    expect(patchSpy).not.toHaveBeenCalled();
  });
});

describe("SidebarSetupProgress & DashboardSetupBanner", () => {
  function mockProgressApis(complete: boolean) {
    vi.spyOn(authApi, "getSocialProviders").mockResolvedValue(complete ? [{ id: "google", label: "Google" }] : []);
    vi.spyOn(api, "get").mockResolvedValue({ setupChecklist: null });
    vi.spyOn(agentsApi, "list").mockResolvedValue(complete ? [{ id: "a1", name: "CEO", status: "idle" } as never] : []);
    vi.spyOn(missionsApi, "list").mockResolvedValue(complete ? [{ id: "m1" } as never] : []);
    vi.spyOn(issuesApi, "list").mockResolvedValue([]);
    vi.spyOn(accessApi, "listMembers").mockResolvedValue(complete ? [{ id: "u1" } as never, { id: "u2" } as never] : [{ id: "u1" } as never]);
  }

  it("renders when incomplete (<5/5), dismisses DashboardSetupBanner cleanly, and auto-hides at 5/5", async () => {
    mockProgressApis(false);
    await renderNode(<><SidebarSetupProgress /><DashboardSetupBanner /></>);

    expect(host.querySelector('a[href="/ACM/get-started"]')?.textContent).toContain("1/5");
    const banner = host.querySelector('aside[aria-label="워크스페이스 초기 설정 안내"]');
    expect(banner?.textContent).toContain("1 / 5 완료");

    const dismissBtn = host.querySelector<HTMLButtonElement>('button[aria-label="설정 배너 닫기"]')!;
    await act(async () => { dismissBtn.click(); });
    expect(host.querySelector('aside[aria-label="워크스페이스 초기 설정 안내"]')).toBeNull();

    window.localStorage.clear();
    queryClient.clear();
    mockProgressApis(true);
    await renderNode(<><SidebarSetupProgress /><DashboardSetupBanner /></>);
    expect(host.querySelector('a[href="/ACM/get-started"]')).toBeNull();
    expect(host.querySelector('aside[aria-label="워크스페이스 초기 설정 안내"]')).toBeNull();
  });
});

describe("Track 4a static hygiene", () => {
  const TRACK_4A_FILES = [
    "lib/workspace-setup-steps.ts", "components/onboarding/WorkspaceSetupCard.tsx",
    "components/onboarding/SetupStepGuidePanel.tsx", "pages/GetStarted.tsx",
    "components/onboarding/SidebarSetupProgress.tsx",
  ];

  it("enforces zero raw hex, zero slate-* classes, and read-only SidebarSetupProgress", () => {
    for (const rel of TRACK_4A_FILES) {
      const src = readFileSync(resolve(SRC_ROOT, rel), "utf8");
      expect(src.match(RAW_HEX_RE) ?? [], `${rel} has raw hex`).toEqual([]);
      expect(src.match(SLATE_CLASS_RE) ?? [], `${rel} has slate-*`).toEqual([]);
    }
    const sidebarProgressSrc = readFileSync(resolve(SRC_ROOT, "components/onboarding/SidebarSetupProgress.tsx"), "utf8");
    expect(sidebarProgressSrc).not.toMatch(/\buseMutation\b/);
    expect(sidebarProgressSrc).not.toMatch(/\buseQueryClient\b/);
  });
});

describe("SocialAuthSettingsPanel Gate 3 guards", () => {
  it("blocks env-to-saved save without Client Secret when enabled, allows disabling env, and flags incomplete saved config", async () => {
    const envSettings: UsageLimitGateGeneralSettings = {
      censorUsernameInLogs: false,
      socialAuth: { google: { enabled: true, clientId: "env-goog-id", clientSecretConfigured: true, source: "env" } },
    };
    const updateSpy = vi.spyOn(instanceSettingsApi, "updateGeneral").mockResolvedValueOnce({
      censorUsernameInLogs: false,
      socialAuth: { google: { enabled: false, clientId: "env-goog-id", clientSecretConfigured: false, source: "saved" } },
    });

    await renderNode(<SocialAuthSettingsPanel settings={envSettings} origin="https://paperwork.example.com" />);
    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("저장하고 즉시 반영"))!;
    await act(async () => { saveBtn.click(); });
    await settle();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("환경변수 설정을 웹 저장으로 전환하려면 Client Secret도 함께 입력해야 합니다.");

    const toggle = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Google 소셜 로그인 활성화"]')!;
    await act(async () => { toggle.click(); });
    await act(async () => { saveBtn.click(); });
    await settle();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith({ socialAuth: { google: { enabled: false, clientId: "env-goog-id" } } });
    expect(patchInstanceGeneralSettingsSchema.safeParse(updateSpy.mock.calls[0]?.[0]).success).toBe(true);

    const incompleteSaved: UsageLimitGateGeneralSettings = {
      censorUsernameInLogs: false,
      socialAuth: { google: { enabled: true, clientId: "saved-only-id", clientSecretConfigured: false, source: "saved" } },
    };
    await renderNode(<SocialAuthSettingsPanel key="incomplete" settings={incompleteSaved} origin="https://paperwork.example.com" />);
    expect(host.textContent).toContain("설정 미완료");
    expect(host.textContent).not.toContain("활성 · 저장됨");
  });
});
