// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Rocket } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessApi } from "@/api/access";
import { authApi } from "@/api/auth";
import { EmptyState } from "@/components/EmptyState";
import { OnboardingWizard } from "@/components/OnboardingWizard";
import { CliQuickstartSnippet } from "@/components/onboarding/CliQuickstartSnippet";
import { OnboardingDiagnosticsPanel } from "@/components/onboarding/OnboardingDiagnosticsPanel";
import { OnboardingTermHint } from "@/components/onboarding/OnboardingTermHint";
import { EMPTY_STATE_PRESETS } from "@/components/onboarding/empty-state-presets";
import { computeWorkspaceSetupSteps } from "@/lib/workspace-setup-steps";
import { BoardClaimPage } from "@/pages/BoardClaim";
import { GetStarted } from "@/pages/GetStarted";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  closeOnboarding: vi.fn(),
  openOnboarding: vi.fn(),
  setSelectedCompanyId: vi.fn(),
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
    useParams: () => ({ token: "claim-smoke-tok" }),
    useSearchParams: () => [new URLSearchParams("code=SMOKE99"), vi.fn()],
  };
});
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/DialogContext", () => ({
  useDialog: () => ({ onboardingOpen: true, onboardingOptions: {}, closeOnboarding: mocks.closeOnboarding, openOnboarding: mocks.openOnboarding }),
  useOptionalDialog: () => ({ openOnboarding: mocks.openOnboarding }),
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: "c-1", name: "Smoke Co", issuePrefix: "SMK" }],
    selectedCompanyId: "c-1",
    selectedCompany: { id: "c-1", name: "Smoke Co", issuePrefix: "SMK" },
    setSelectedCompanyId: mocks.setSelectedCompanyId,
    loading: false,
  }),
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DialogPortal: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("@/adapters", () => ({
  getUIAdapter: (type: string) => ({ label: `Adapter(${type})`, buildAdapterConfig: (v: unknown) => ({ ...(v as object) }) }),
}));
vi.mock("@/components/AsciiArtAnimation", () => ({ AsciiArtAnimation: () => null }));
vi.mock("@/lib/workspace-setup-steps", async () => {
  const actual = await vi.importActual<typeof import("@/lib/workspace-setup-steps")>("@/lib/workspace-setup-steps");
  const computed = actual.computeWorkspaceSetupSteps({
    hasCompany: true, companyName: "Smoke Co", socialProviders: [{ id: "google", label: "Google" }],
    skipSocialAuth: false, agentCount: 1, firstAgentName: "CEO", workItemCount: 1, memberCount: 2, skipTeamInvite: false,
  });
  return {
    ...actual,
    saveSetupChecklistFlag: vi.fn().mockResolvedValue({}),
    useWorkspaceSetupProgress: () => ({
      ...computed, isLoading: false, canManageInstanceSettings: true, canManageMembers: true,
      socialProviders: [{ id: "google" as const, label: "Google" }],
      checklistFlags: { skipSocialAuth: false, skipTeamInvite: false, dismissedAt: null },
      selectedCompanyId: "c-1", selectedCompany: { id: "c-1", name: "Smoke Co", issuePrefix: "SMK" },
    }),
  };
});

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW_HEX_RE = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_RE = /\bslate-[a-z0-9-/[\].]*/g;

const SAMPLE_READINESS = {
  ok: true, httpsOk: true, originMismatch: false, hasEmailDelivery: true, hasSocialAuth: true,
  adapters: { claude_local: { registered: true, envReady: true }, codex_local: { registered: true, envReady: false } },
  inviteSummary: { active: 2, accepted: 5, expired: 1, revoked: 0 },
  checks: [{ code: "smtp", level: "pass" as const, message: "SMTP 설정 완료" }],
  leakedSecretShouldNeverCopy: "SUPER_SECRET_TOKEN_XYZ",
};

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function mount(node: ReactNode, initialEntry = "/SMK/get-started") {
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[initialEntry]}>{node}</MemoryRouter></QueryClientProvider>);
  });
  await flush();
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.spyOn(authApi, "getSession").mockResolvedValue({ user: { id: "u-1", name: "Kwak", email: "k@example.com" } } as never);
  vi.spyOn(accessApi, "getBoardClaimStatus").mockResolvedValue({ status: "pending" } as never);
  vi.spyOn(accessApi, "claimBoard").mockResolvedValue({ ok: true } as never);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => SAMPLE_READINESS }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Install & Onboarding 10-Round Cross-Round Smoke (#98)", () => {
  it("wires GetStarted with TermHint, CliQuickstartSnippet, and expandable OnboardingDiagnosticsPanel mounting live InviteDiagnosticsCard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mount(<GetStarted />);

    expect(host.querySelector("h1#get-started-heading")?.textContent).toContain("Kwak님");
    expect(host.textContent).toContain("핵심 용어:");
    expect(host.textContent).toContain("빠른 실행 명령어");

    const toggleBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("진단 펼치기"))!;
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { toggleBtn.click(); });
    await flush();

    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[data-testid="invite-count-active"]')?.textContent).toBe("2");
    expect(host.querySelector('[data-testid="invite-count-accepted"]')?.textContent).toBe("5");

    const copyJsonBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("진단 JSON 복사"))!;
    await act(async () => { copyJsonBtn.click(); });
    await flush();
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copiedText).toContain('"paperwork.onboarding.diagnostics.v1"');
    expect(copiedText).not.toContain("SUPER_SECRET_TOKEN_XYZ");
    expect(host.textContent).toContain("비밀정보가 제외된 진단 JSON을 복사했습니다.");
  });

  it("handles 404/403/network fallback gracefully in OnboardingDiagnosticsPanel without crashing", async () => {
    for (const stub of [
      vi.fn().mockResolvedValue({ ok: false, status: 404 }),
      vi.fn().mockResolvedValue({ ok: false, status: 403 }),
      vi.fn().mockRejectedValue(new Error("offline")),
    ]) {
      queryClient.clear();
      vi.stubGlobal("fetch", stub);
      await mount(<OnboardingDiagnosticsPanel defaultOpen />);
      expect(host.textContent).toContain("상세 환경 진단은 인스턴스 관리자 권한");
      expect(host.textContent).toContain("초대 및 보안 진단을 표시할 수 없습니다");
      expect(host.querySelector('[role="alert"]')).toBeNull();
    }
  });

  it("switches Docker/npx/pnpm tabs via click & ArrowRight and copies canonical commands in CliQuickstartSnippet", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mount(<CliQuickstartSnippet />);

    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(["Docker", "npx", "pnpm"]);
    expect(host.querySelector("code")?.textContent).toBe("docker compose up -d");

    await act(async () => { tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector("code")?.textContent).toBe("npx @paperwork/cli onboard --yes");

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="npx 명령어 복사"]')!.click(); });
    expect(writeText).toHaveBeenCalledWith("npx @paperwork/cli onboard --yes");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("npx 실행 명령어를 복사했습니다.");

    await act(async () => { tabs[2]!.click(); });
    expect(host.querySelector("code")?.textContent).toBe("pnpm dev");
  });

  it("toggles OnboardingTermHint glossary popovers and dismisses on Escape", async () => {
    await mount(<OnboardingTermHint />);
    const termBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("에이전트 어댑터"))!;
    expect(termBtn.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { termBtn.click(); });
    expect(termBtn.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("로컬·원격 AI 실행기");

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(termBtn.getAttribute("aria-expanded")).toBe("false");
  });

  it("smokes OnboardingWizard dialog, BoardClaim safety gate, and upgraded EmptyState", async () => {
    await mount(<OnboardingWizard />);
    expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-modal")).toBe("true");
    expect(host.querySelector('[role="tablist"]')).not.toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(mocks.closeOnboarding).toHaveBeenCalled();

    await mount(<BoardClaimPage />);
    const checkbox = host.querySelector<HTMLInputElement>("#board-claim-confirm")!;
    const claimBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Claim ownership"))!;
    expect(checkbox.checked).toBe(false);
    expect(claimBtn.disabled).toBe(true);

    const onAction = vi.fn();
    await mount(<EmptyState icon={Rocket} {...EMPTY_STATE_PRESETS.dashboardNoCompany} actionIcon={Rocket} onAction={onAction} />);
    expect(host.querySelector('a[href="/get-started"]')).not.toBeNull();
  });

  it("enforces Warm Paper token hygiene (0 raw hex, 0 slate-*) across all Batch B onboarding components", () => {
    const batchBFiles = [
      "components/OnboardingWizard.tsx", "components/EmptyState.tsx",
      "components/onboarding/OnboardingDiagnosticsPanel.tsx", "components/onboarding/CliQuickstartSnippet.tsx",
      "components/onboarding/OnboardingTermHint.tsx", "components/onboarding/InviteDiagnosticsCard.tsx",
      "components/onboarding/CopyableSecretRow.tsx", "components/onboarding/SetupCompleteCard.tsx",
      "components/onboarding/SetupReadinessStrip.tsx", "components/onboarding/SetupQuickResources.tsx",
      "components/onboarding/SidebarSetupProgress.tsx", "components/onboarding/WorkspaceSetupCard.tsx",
      "components/onboarding/empty-state-presets.ts", "components/onboarding/useOnboardingReadiness.ts",
      "components/onboarding/wizard/WizardAgentStep.tsx", "components/onboarding/wizard/adapterPresets.ts",
      "components/onboarding/wizard/starterTemplates.ts", "components/onboarding/wizard/useWizardDraft.ts",
      "pages/GetStarted.tsx", "pages/BoardClaim.tsx",
    ];
    for (const rel of batchBFiles) {
      const src = readFileSync(resolve(SRC_ROOT, rel), "utf8");
      expect(src.match(RAW_HEX_RE) ?? [], `${rel} raw hex`).toEqual([]);
      expect(src.match(SLATE_CLASS_RE) ?? [], `${rel} slate-*`).toEqual([]);
    }
    expect(computeWorkspaceSetupSteps({ hasCompany: true, socialProviders: [], agentCount: 0, workItemCount: 0, memberCount: 1 }).totalCount).toBe(5);
  });
});
