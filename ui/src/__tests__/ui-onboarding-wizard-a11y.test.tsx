/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingWizard } from "../components/OnboardingWizard";
import {
  ONBOARDING_READINESS_QUERY_KEY,
  fetchOnboardingReadiness,
  type OnboardingReadinessSnapshot,
} from "../components/onboarding/useOnboardingReadiness";

const mocks = vi.hoisted(() => ({
  createCompany: vi.fn(),
  adapterModels: vi.fn(),
  createAgent: vi.fn(),
  testEnvironment: vi.fn(),
  updateAgent: vi.fn(),
  createIssue: vi.fn(),
  invalidateQueries: vi.fn(),
  setSelectedCompanyId: vi.fn(),
  closeOnboarding: vi.fn(),
  navigate: vi.fn(),
  readiness: null as OnboardingReadinessSnapshot | null,
  dialogOptions: {} as { initialStep?: 1 | 2 | 3 | 4; companyId?: string },
}));

vi.mock("../api/companies", () => ({ companiesApi: { create: mocks.createCompany } }));
vi.mock("../api/agents", () => ({
  agentsApi: {
    adapterModels: mocks.adapterModels,
    create: mocks.createAgent,
    testEnvironment: mocks.testEnvironment,
    update: mocks.updateAgent,
  },
}));
vi.mock("../api/issues", () => ({ issuesApi: { create: mocks.createIssue } }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey?: readonly unknown[] }) => {
    if (opts?.queryKey?.[0] === "onboarding" && opts?.queryKey?.[1] === "readiness") {
      return { data: mocks.readiness, isLoading: false, refetch: vi.fn() };
    }
    return { data: undefined, isLoading: false };
  },
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/onboarding" }),
  useNavigate: () => mocks.navigate,
  useParams: () => ({}),
}));
vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({
    onboardingOpen: true,
    onboardingOptions: mocks.dialogOptions,
    closeOnboarding: mocks.closeOnboarding,
  }),
}));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ companies: [], setSelectedCompanyId: mocks.setSelectedCompanyId, loading: false }),
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DialogPortal: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../adapters", () => ({
  getUIAdapter: (type: string) => ({ label: `Adapter(${type})`, buildAdapterConfig: (v: unknown) => ({ ...(v as object) }) }),
}));
vi.mock("../components/AsciiArtAnimation", () => ({ AsciiArtAnimation: () => null }));

function setInputValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(host: HTMLElement, text: string) {
  return Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(text)) ?? null;
}

describe("OnboardingWizard Round 7 a11y, mobile, readiness & token hygiene", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mocks.readiness = null;
    mocks.dialogOptions = {};
    mocks.createCompany.mockResolvedValue({ id: "comp-1", issuePrefix: "ACM" });
    mocks.createAgent.mockResolvedValue({ id: "agent-1" });
    mocks.createIssue.mockResolvedValue({ id: "issue-1", identifier: "ACM-1" });
    mocks.testEnvironment.mockResolvedValue({
      adapterType: "claude_local",
      status: "pass",
      checks: [],
      testedAt: new Date().toISOString(),
    });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.localStorage.clear();
  });

  it("renders dialog a11y semantics, mobile scroll-safe tablist, shortcut hint, and closes on Escape", async () => {
    await act(async () => root.render(<OnboardingWizard />));

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe("onboarding-wizard-title");
    expect(host.querySelector("#onboarding-wizard-title")?.textContent).toBe("회사 이름 설정");
    expect(host.textContent).toContain("1 / 4 단계 · 약 2분");
    expect(host.textContent).toContain("⌘/Ctrl + Enter로 다음 단계");

    const tablist = host.querySelector<HTMLElement>('[role="tablist"]');
    expect(tablist?.className).toContain("overflow-x-auto");
    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.textContent?.replace(/0\d/, "").trim())).toEqual(["회사", "에이전트", "작업", "실행"]);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(tabs[1]?.getAttribute("aria-disabled")).toBe("true");
    expect(host.innerHTML).not.toContain("my-auto");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(mocks.closeOnboarding).toHaveBeenCalledTimes(1);
  });

  it("supports ArrowLeft/ArrowRight roving focus across reachable tabs and shows Step 4 handoff", async () => {
    await act(async () => root.render(<OnboardingWizard />));
    const input = host.querySelector<HTMLInputElement>("#onboarding-company-name")!;
    await act(async () => setInputValue(input, "Acme Labs"));
    await act(async () => {
      findButton(host, "다음")?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.textContent).toContain("2 / 4 단계 · 약 2분");

    const tab1 = host.querySelector<HTMLButtonElement>("#onboarding-step-tab-1")!;
    const tab2 = host.querySelector<HTMLButtonElement>("#onboarding-step-tab-2")!;
    tab2.focus();
    await act(async () => {
      tab2.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(document.activeElement).toBe(tab1);
    expect(tab1.getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      tab1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(tab2);
    expect(tab2.getAttribute("aria-selected")).toBe("true");

    // Advance to Step 3 -> Step 4 and verify launch focus + celebratory handoff
    await act(async () => {
      findButton(host, "다음")?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => { findButton(host, "다음")?.click(); });
    const launchBtn = findButton(host, "작업 생성 및 시작")!;
    expect(document.activeElement).toBe(launchBtn);

    await act(async () => {
      launchBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.textContent).toContain("첫 작업이 준비되었습니다 (ACM-1)");
    await act(async () => { findButton(host, "작업 화면으로 바로 이동")?.click(); });
    expect(mocks.navigate).toHaveBeenCalledWith("/ACM/issues/ACM-1");
  });

  it("renders readiness pills when available, omits when unavailable, and copies CLI setup snippet on probe fail", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mocks.dialogOptions = { initialStep: 2, companyId: "comp-1" };
    mocks.readiness = {
      ok: true,
      adapters: {
        claude_local: { registered: true, envReady: true },
        codex_local: { registered: true, envReady: false },
      },
    };
    mocks.testEnvironment.mockResolvedValueOnce({
      adapterType: "claude_local",
      status: "fail",
      checks: [{ code: "cli_missing", level: "error", message: "claude not found" }],
      testedAt: new Date().toISOString(),
    });

    await act(async () => root.render(<OnboardingWizard />));
    expect(host.textContent).toContain("준비됨");
    expect(host.textContent).toContain("설정 필요");

    await act(async () => {
      findButton(host, "지금 테스트")?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    const copyBtn = findButton(host, "명령어 복사")!;
    expect(copyBtn).not.toBeNull();
    await act(async () => { copyBtn.click(); });
    expect(writeText).toHaveBeenCalledWith("claude login");
    expect(host.textContent).toContain("복사됨");
  });

  it("falls back safely to null on 404, 403, and network errors in fetchOnboardingReadiness", async () => {
    expect(ONBOARDING_READINESS_QUERY_KEY).toEqual(["onboarding", "readiness"]);
    expect(await fetchOnboardingReadiness(vi.fn().mockResolvedValue({ ok: false, status: 404 }))).toBeNull();
    expect(await fetchOnboardingReadiness(vi.fn().mockResolvedValue({ ok: false, status: 403 }))).toBeNull();
    expect(await fetchOnboardingReadiness(vi.fn().mockRejectedValue(new Error("ECONNREFUSED")))).toBeNull();
    const okPayload = { ok: true, adapters: { claude_local: { registered: true, envReady: true } } };
    expect(
      await fetchOnboardingReadiness(vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => okPayload })),
    ).toEqual(okPayload);
  });

  it("contains zero raw hex literals and zero slate-* classes across all wizard files", () => {
    const wizardFiles = [
      "../components/OnboardingWizard.tsx",
      "../components/onboarding/useOnboardingReadiness.ts",
      "../components/onboarding/wizard/WizardAgentStep.tsx",
      "../components/onboarding/wizard/adapterPresets.ts",
      "../components/onboarding/wizard/starterTemplates.ts",
      "../components/onboarding/wizard/useWizardDraft.ts",
    ];
    for (const rel of wizardFiles) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(src, `${rel} raw hex`).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
      expect(src, `${rel} slate-*`).not.toMatch(/\bslate-\d+/);
    }
  });
});
