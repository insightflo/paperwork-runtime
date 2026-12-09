// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperwork/shared";
import { Agents } from "../pages/Agents";
import { AgentRowQuickActions } from "../components/AgentActionButtons";
import { LiveSessionsTable, type LiveSessionRow } from "../components/dashboard/LiveSessionsTable";
import { agentsApi } from "../api/agents";
import { heartbeatsApi } from "../api/heartbeats";

const mocks = vi.hoisted(() => ({
  canWrite: true,
  navigate: vi.fn(),
  pushToast: vi.fn(),
  invoke: vi.fn(async () => ({ id: "run-new", status: "queued" })),
  pause: vi.fn(async () => ({ id: "ag-1", status: "paused" })),
  resume: vi.fn(async () => ({ id: "ag-2", status: "idle" })),
  cancel: vi.fn(async () => undefined),
}));

const AGENTS = [
  { id: "ag-1", companyId: "co-1", name: "Alpha Builder", urlKey: "alpha-builder", role: "engineer", title: "Core", status: "running", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, budgetMonthlyCents: 0, spentMonthlyCents: 0, createdAt: new Date(), updatedAt: new Date() },
  { id: "ag-2", companyId: "co-1", name: "Beta Reviewer", urlKey: "beta-reviewer", role: "qa", title: "QA", status: "paused", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, budgetMonthlyCents: 0, spentMonthlyCents: 0, createdAt: new Date(), updatedAt: new Date() },
] as unknown as Agent[];

const LIVE_RUNS = [
  { id: "run-live-1", agentId: "ag-1", agentName: "Alpha Builder", adapterType: "claude_local", status: "running", invocationSource: "on_demand", triggerDetail: "manual", startedAt: "2026-12-09T09:00:00Z", finishedAt: null, createdAt: "2026-12-09T09:00:00Z" },
];

const ORG_TREE = [{ id: "ag-1", name: "Alpha Builder", role: "engineer", status: "running", reports: [{ id: "ag-2", name: "Beta Reviewer", role: "qa", status: "paused", reports: [] }] }];

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, onClick, ...rest }: { to: string; children?: ReactNode; onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void; [k: string]: unknown }) => (
    <a href={to} onClick={(e) => { onClick?.(e); if (!e.defaultPrevented) mocks.navigate(to); }} {...rest}>{children}</a>
  ),
  useNavigate: () => mocks.navigate,
  useLocation: () => ({ pathname: "/agents/all", search: "", hash: "" }),
}));
vi.mock("../context/CompanyContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context/CompanyContext")>()),
  useCompany: () => ({ selectedCompanyId: "co-1", canWrite: mocks.canWrite, canAdmin: mocks.canWrite }),
}));
vi.mock("../context/DialogContext", () => ({ useDialog: () => ({ openNewAgent: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("../context/ToastContext", () => ({ useOptionalToast: () => ({ pushToast: mocks.pushToast }) }));
vi.mock("../api/agents", () => ({
  agentsApi: {
    list: vi.fn(async () => AGENTS),
    org: vi.fn(async () => ORG_TREE),
    invoke: mocks.invoke,
    pause: mocks.pause,
    resume: mocks.resume,
  },
}));
vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: vi.fn(async () => LIVE_RUNS),
    list: vi.fn(async () => []),
    cancel: mocks.cancel,
  },
}));
vi.mock("../api/dashboard", () => ({ dashboardApi: { telemetry: vi.fn(async () => null) } }));

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function mount(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>));
  await flush();
  await flush();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.canWrite = true;
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe("UI R5 Track 3: Agents row quick-actions", () => {
  it("runs, pauses, resumes, and opens live run in list & org views without triggering row Link navigation", async () => {
    await mount(<Agents />);
    const listBtn = host.querySelector<HTMLButtonElement>('button[aria-label="목록 보기"]')!;
    await act(async () => listBtn.click());
    await flush();

    const runAlpha = host.querySelector<HTMLButtonElement>('button[aria-label="Run Alpha Builder"]')!;
    const pauseAlpha = host.querySelector<HTMLButtonElement>('button[aria-label="Pause Alpha Builder"]')!;
    const resumeBeta = host.querySelector<HTMLButtonElement>('button[aria-label="Resume Beta Reviewer"]')!;
    const openLiveAlpha = host.querySelector<HTMLButtonElement>('button[aria-label="Open live run for Alpha Builder"]')!;
    expect([runAlpha, pauseAlpha, resumeBeta, openLiveAlpha].every((b) => b && b.type === "button")).toBe(true);

    await act(async () => runAlpha.click());
    await flush();
    expect(agentsApi.invoke).toHaveBeenCalledWith("ag-1", "co-1");
    expect(mocks.navigate).not.toHaveBeenCalled();

    await act(async () => pauseAlpha.click());
    await flush();
    expect(agentsApi.pause).toHaveBeenCalledWith("ag-1", "co-1");
    expect(mocks.navigate).not.toHaveBeenCalled();

    await act(async () => resumeBeta.click());
    await flush();
    expect(agentsApi.resume).toHaveBeenCalledWith("ag-2", "co-1");
    expect(mocks.navigate).not.toHaveBeenCalled();

    await act(async () => openLiveAlpha.click());
    expect(mocks.navigate).toHaveBeenCalledWith("/agents/alpha-builder/runs/run-live-1");

    mocks.navigate.mockClear();
    const orgBtn = host.querySelector<HTMLButtonElement>('button[aria-label="조직도 보기"]')!;
    await act(async () => orgBtn.click());
    await flush();
    const orgPause = host.querySelector<HTMLButtonElement>('button[aria-label="Pause Alpha Builder"]')!;
    await act(async () => orgPause.click());
    await flush();
    expect(agentsApi.pause).toHaveBeenCalledTimes(2);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("hides write quick-actions when canWrite is false and prevents parent Link navigation", async () => {
    mocks.canWrite = false;
    await mount(<Agents />);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="목록 보기"]')!.click());
    await flush();
    expect(host.querySelector('button[aria-label="Run Alpha Builder"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Pause Alpha Builder"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Open live run for Alpha Builder"]')).not.toBeNull();

    const parentClick = vi.fn();
    const onRun = vi.fn();
    await act(async () => {
      root.render(
        <a href="/agents/alpha" onClick={parentClick}>
          <AgentRowQuickActions agentName="Alpha" status="idle" canWrite={true} onRun={onRun} onPause={vi.fn()} onResume={vi.fn()} />
        </a>,
      );
    });
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Run Alpha"]')!.dispatchEvent(ev); });
    expect(onRun).toHaveBeenCalledOnce();
    expect(ev.defaultPrevented).toBe(true);
    expect(parentClick).not.toHaveBeenCalled();
  });
});

describe("UI R5 Track 3: LiveSessionsTable inline row quick-actions", () => {
  const sessions: LiveSessionRow[] = [
    { runId: "run-active-1", agentId: "ag-1", agentName: "Alpha Builder", adapterType: "claude_local", model: "anthropic/claude-sonnet-4-6", projectId: "p1", projectName: "Core", issueId: "iss-1", issueIdentifier: "PW-11", issueTitle: "Fix queue", status: "running", startedAt: "2026-12-09T09:00:00Z", elapsedSec: 120, tokens: 12_000, costCents: 20 },
    { runId: "run-done-2", agentId: "ag-2", agentName: "Beta Reviewer", adapterType: "codex_local", model: "openai/gpt-5.4", projectId: "p1", projectName: "Core", issueId: null, issueIdentifier: null, issueTitle: null, status: "succeeded", startedAt: "2026-12-09T08:00:00Z", elapsedSec: 90, tokens: 8_000, costCents: 10 },
  ];

  it("opens run detail and requires inline confirmation before cancelling live runs", async () => {
    const parentClick = vi.fn();
    await mount(<div onClick={parentClick}><LiveSessionsTable sessions={sessions} canWrite={true} /></div>);

    const openLink = host.querySelector<HTMLAnchorElement>('a[aria-label="실행 상세 열기: Alpha Builder (run-acti)"]');
    expect(openLink?.getAttribute("href")).toBe("/agents/ag-1/runs/run-active-1");
    expect(host.querySelector('button[aria-label="실행 취소: Beta Reviewer"]')).toBeNull();

    const cancelTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="실행 취소: Alpha Builder"]')!;
    expect(cancelTrigger.type).toBe("button");
    await act(async () => cancelTrigger.click());
    expect(heartbeatsApi.cancel).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();

    const dismissBtn = host.querySelector<HTMLButtonElement>('button[aria-label="실행 취소 닫기: Alpha Builder"]')!;
    await act(async () => dismissBtn.click());
    expect(host.querySelector('button[aria-label="실행 취소 확정: Alpha Builder"]')).toBeNull();

    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="실행 취소: Alpha Builder"]')!.click());
    const confirmBtn = host.querySelector<HTMLButtonElement>('button[aria-label="실행 취소 확정: Alpha Builder"]')!;
    expect(confirmBtn.type).toBe("button");
    await act(async () => confirmBtn.click());
    await flush();
    expect(heartbeatsApi.cancel).toHaveBeenCalledWith("run-active-1");
    expect(parentClick).not.toHaveBeenCalled();
  });

  it("hides cancel action when canWrite is false and announces cancel errors", async () => {
    await mount(<LiveSessionsTable sessions={sessions} canWrite={false} />);
    expect(host.querySelector('button[aria-label="실행 취소: Alpha Builder"]')).toBeNull();
    expect(host.querySelector('a[aria-label="실행 상세 열기: Alpha Builder (run-acti)"]')).not.toBeNull();

    mocks.cancel.mockRejectedValueOnce(new Error("Cancel rejected"));
    await mount(<LiveSessionsTable sessions={sessions} canWrite={true} />);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="실행 취소: Alpha Builder"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="실행 취소 확정: Alpha Builder"]')!.click());
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Cancel rejected");
  });
});
