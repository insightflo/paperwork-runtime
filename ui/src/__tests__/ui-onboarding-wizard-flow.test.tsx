/** @vitest-environment jsdom */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingWizard } from "../components/OnboardingWizard";
import {
  DEFAULT_DEVIN_LOCAL_MODEL,
  getAdapterPreset,
  getDefaultModelForAdapter,
  resolveEffectiveAdapterCommand,
} from "../components/onboarding/wizard/adapterPresets";
import {
  DEFAULT_TASK_DESCRIPTION,
  DEFAULT_TASK_TITLE,
  STARTER_TASK_TEMPLATES,
} from "../components/onboarding/wizard/starterTemplates";
import {
  WIZARD_DRAFT_STORAGE_KEY,
  WIZARD_DRAFT_TTL_MS,
  clearWizardDraft,
  loadWizardDraft,
  saveWizardDraft,
} from "../components/onboarding/wizard/useWizardDraft";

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
  dialogState: { onboardingOpen: true, onboardingOptions: {} as { initialStep?: 1 | 2 | 3 | 4; companyId?: string } },
  routeState: { pathname: "/onboarding", companyPrefix: undefined as string | undefined },
  companies: [] as Array<{ id: string; name: string; issuePrefix: string }>,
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
  useQuery: () => ({ data: undefined }),
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: mocks.routeState.pathname }),
  useNavigate: () => mocks.navigate,
  useParams: () => (mocks.routeState.companyPrefix ? { companyPrefix: mocks.routeState.companyPrefix } : {}),
}));
vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({
    onboardingOpen: mocks.dialogState.onboardingOpen,
    onboardingOptions: mocks.dialogState.onboardingOptions,
    closeOnboarding: mocks.closeOnboarding,
  }),
}));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: mocks.companies,
    setSelectedCompanyId: mocks.setSelectedCompanyId,
    loading: false,
  }),
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DialogPortal: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../adapters", () => ({
  getUIAdapter: (type: string) => ({ label: `Adapter(${type})`, buildAdapterConfig: (v: unknown) => ({ ...(v as object) }) }),
}));
vi.mock("./AsciiArtAnimation", () => ({ AsciiArtAnimation: () => null }));
vi.mock("../components/AsciiArtAnimation", () => ({ AsciiArtAnimation: () => null }));

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(host: HTMLElement, text: string) {
  return Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(text)) ?? null;
}

describe("OnboardingWizard Round 6 flows", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mocks.dialogState = { onboardingOpen: true, onboardingOptions: {} };
    mocks.routeState = { pathname: "/onboarding", companyPrefix: undefined };
    mocks.companies = [];
    mocks.createCompany.mockResolvedValue({ id: "comp-1", issuePrefix: "ACM" });
    mocks.createAgent.mockResolvedValue({ id: "agent-1" });
    mocks.createIssue.mockResolvedValue({ id: "issue-1", identifier: "ACM-1" });
    mocks.testEnvironment.mockResolvedValue({ adapterType: "claude_local", status: "pass", checks: [], testedAt: new Date().toISOString() });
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

  it("disables unreachable step tabs and blocks Step 4 launch with an explicit reason", async () => {
    await act(async () => root.render(<OnboardingWizard />));
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="1단계: 회사"]')?.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="2단계: 에이전트"]')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="3단계: 작업"]')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="4단계: 실행"]')?.disabled).toBe(true);

    mocks.dialogState = { onboardingOpen: true, onboardingOptions: { initialStep: 4, companyId: "comp-1" } };
    await act(async () => root.render(<OnboardingWizard />));
    const launchBtn = findButton(host, "작업 생성 및 시작");
    expect(launchBtn?.disabled).toBe(true);
    expect(host.textContent).toContain("실행하기 전에 2단계에서 에이전트를 생성하세요.");
  });

  it("locks Back at effectiveInitialStep on route-opened existing company and renders non-blank Step 4 summary", async () => {
    mocks.dialogState = { onboardingOpen: false, onboardingOptions: {} };
    mocks.routeState = { pathname: "/ACM/onboarding", companyPrefix: "ACM" };
    mocks.companies = [{ id: "comp-1", name: "Acme Robotics", issuePrefix: "ACM" }];
    await act(async () => root.render(<OnboardingWizard />));

    expect(host.textContent).toContain("첫 에이전트 만들기");
    expect(Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "이전")).toBeUndefined();
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="1단계: 회사"]')?.disabled).toBe(true);

    await act(async () => {
      findButton(host, "다음")?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.textContent).toContain("첫 작업 지정");
    expect(Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "이전")).toBeDefined();

    // Select a starter template on Step 3 and verify editable prefill
    await act(async () => {
      findButton(host, "코드베이스 첫 점검")?.click();
    });
    const titleInput = host.querySelector<HTMLInputElement>("#onboarding-task-title")!;
    expect(titleInput.value).toBe(STARTER_TASK_TEMPLATES[0]!.title);

    await act(async () => {
      findButton(host, "다음")?.click();
    });
    expect(host.textContent).toContain("실행 준비 완료");
    expect(host.textContent).toContain("Acme Robotics");
    expect(mocks.createCompany).not.toHaveBeenCalled();
  });

  it("blocks silent agent creation on probe fail until Proceed anyway is clicked, and clears stale error on edit", async () => {
    mocks.dialogState = { onboardingOpen: true, onboardingOptions: { initialStep: 2, companyId: "comp-1" } };
    let resolveProbe!: (v: unknown) => void;
    mocks.testEnvironment.mockImplementationOnce(
      () => new Promise((resolve) => { resolveProbe = resolve; }),
    );
    await act(async () => root.render(<OnboardingWizard />));

    act(() => { findButton(host, "다음")?.click(); });
    expect(host.textContent).toContain("환경 점검 중...");

    await act(async () => {
      resolveProbe({
        adapterType: "claude_local",
        status: "fail",
        checks: [{ code: "cli_missing", level: "error", message: "CLI missing" }],
        testedAt: new Date().toISOString(),
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mocks.createAgent).not.toHaveBeenCalled();
    expect(findButton(host, "다시 테스트")).not.toBeNull();
    expect(findButton(host, "무시하고 계속")).not.toBeNull();

    mocks.createAgent.mockRejectedValueOnce(new Error("Agent failed"));
    await act(async () => {
      findButton(host, "무시하고 계속")?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.textContent).toContain("Agent failed");

    const nameInput = host.querySelector<HTMLInputElement>("#onboarding-agent-name")!;
    await act(async () => setFieldValue(nameInput, "Lead CEO"));
    expect(host.textContent).not.toContain("Agent failed");

    await act(async () => {
      findButton(host, "무시하고 계속")?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mocks.createAgent).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("첫 작업 지정");
  });

  it("persists and expires wizard draft with 24h TTL and supports resume banner", async () => {
    const baseNow = 1_700_000_000_000;
    const sample = {
      companyId: "comp-9",
      companyPrefix: "NOV",
      companyName: "Nova Labs",
      agentName: "Chief",
      adapterType: "devin_local" as const,
      model: DEFAULT_DEVIN_LOCAL_MODEL,
      taskTitle: DEFAULT_TASK_TITLE,
      taskDescription: DEFAULT_TASK_DESCRIPTION,
      step: 2 as const,
    };
    saveWizardDraft(sample, baseNow);
    expect(loadWizardDraft(baseNow + 1000)?.companyName).toBe("Nova Labs");
    expect(loadWizardDraft(baseNow + WIZARD_DRAFT_TTL_MS + 1)).toBeNull();
    expect(window.localStorage.getItem(WIZARD_DRAFT_STORAGE_KEY)).toBeNull();

    saveWizardDraft(sample, Date.now());
    await act(async () => root.render(<OnboardingWizard />));
    expect(host.textContent).toContain("이전 설정 이어서 하기");
    await act(async () => { findButton(host, "이전 설정 이어서 하기")?.click(); });
    expect(host.textContent).toContain("첫 에이전트 만들기");
    expect(host.querySelector<HTMLInputElement>("#onboarding-agent-name")?.value).toBe("Chief");
    clearWizardDraft();
    expect(loadWizardDraft()).toBeNull();
  });

  it("keeps Step 1 Back -> Next idempotent without creating duplicate companies", async () => {
    await act(async () => root.render(<OnboardingWizard />));
    const nameInput = host.querySelector<HTMLInputElement>("#onboarding-company-name")!;
    await act(async () => setFieldValue(nameInput, "Acme Labs"));

    await act(async () => {
      findButton(host, "다음")?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mocks.createCompany).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("첫 에이전트 만들기");

    await act(async () => {
      Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "이전")?.click();
    });
    expect(host.textContent).toContain("회사 이름 설정");
    expect(host.querySelector<HTMLInputElement>("#onboarding-company-name")?.readOnly).toBe(true);
    expect(host.textContent).toContain("이미 생성된 회사(Acme Labs)");

    await act(async () => {
      findButton(host, "다음")?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mocks.createCompany).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("첫 에이전트 만들기");
  });

  it("resolves unified adapter presets, commandcode CLI debug hint, and starter templates", () => {
    expect(STARTER_TASK_TEMPLATES).toHaveLength(3);
    expect(getDefaultModelForAdapter("devin_local")).toBe(DEFAULT_DEVIN_LOCAL_MODEL);
    expect(getDefaultModelForAdapter("codex_local").length).toBeGreaterThan(0);
    expect(resolveEffectiveAdapterCommand("commandcode_local", "")).toBe("cmd");
    const codexPreset = getAdapterPreset("codex_local");
    expect(codexPreset.authHint.primaryCmd).toBe("codex login");
    expect(codexPreset.authHint.secondaryCmd).toBeUndefined();
    const cmdPreset = getAdapterPreset("commandcode_local");
    expect(cmdPreset.buildDebugCommand("cmd")).toBe('cmd -p "Respond with hello." --output-format json');
    expect(cmdPreset.authHint.primaryCmd).toBe("cmd login");
    expect(cmdPreset.authHint.secondaryCmd).toBe("cmd status");
  });
});
