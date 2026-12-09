// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperwork/shared";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "@/lib/router";
import { CompanyContext } from "../context/CompanyContext";
import { LiveConnectionContext, type LiveConnectionState } from "../context/LiveConnectionContext";
import { LiveUpdatesProvider } from "../context/LiveUpdatesProvider";
import { ToastProvider } from "../context/ToastContext";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { IssueRow } from "../components/IssueRow";
import { IssueAssigneePicker } from "../components/IssuesBulkActionBar";
import { LIVE_RECONNECT_EVENT, OfflineReconnectBanner } from "../components/OfflineReconnectBanner";
import { koCompanyContext } from "../test-utils/koCompanyContext";

vi.mock("../api/auth", () => ({ authApi: { getSession: vi.fn().mockResolvedValue(null) } }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) { MockWebSocket.instances.push(this); }
  open() { this.readyState = MockWebSocket.OPEN; this.onopen?.(); }
  close() { this.readyState = MockWebSocket.CLOSED; this.onclose?.(); }
}

function BrokenRoute(): never { throw new Error("secret-internal-stack-token"); }

function RouteIsolationShell() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <nav aria-label="Sidebar"><button type="button" onClick={() => navigate("/healthy")}>Go Healthy</button></nav>
      <main>
        <ErrorBoundary resetKey={location.pathname} variant="route">
          <Routes>
            <Route path="/broken" element={<BrokenRoute />} />
            <Route path="/healthy" element={<p>Healthy workspace route</p>} />
          </Routes>
        </ErrorBoundary>
      </main>
    </div>
  );
}

describe("UI Round 10 Track 1: ErrorBoundary, OfflineReconnectBanner & LiveUpdatesProvider", () => {
  let host: HTMLDivElement;
  let root: Root;
  let originalWebSocket: typeof WebSocket | undefined;

  const render = async (node: ReactNode) => { await act(async () => { root.render(node); }); };
  const findButton = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(label))!;
  const banner = () => host.querySelector('[data-testid="offline-reconnect-banner"]')!;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    MockWebSocket.instances = [];
    originalWebSocket = globalThis.WebSocket;
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host, { onRecoverableError: () => {} });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    if (originalWebSocket) globalThis.WebSocket = originalWebSocket;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("isolates route crashes, copies opaque error ref politely, and auto-recovers on resetKey change", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await render(
      <CompanyContext.Provider value={koCompanyContext}>
        <MemoryRouter initialEntries={["/broken"]}><RouteIsolationShell /></MemoryRouter>
      </CompanyContext.Provider>,
    );

    expect(host.querySelector('[role="alert"]')?.getAttribute("data-error-boundary-variant")).toBe("route");
    expect(host.querySelector('nav[aria-label="Sidebar"]')).not.toBeNull();
    expect(host.textContent).not.toContain("secret-internal-stack-token");
    const refCode = host.querySelector('[data-testid="error-boundary-ref"]')?.textContent ?? "";
    expect(refCode).toMatch(/^PW-UI-[A-Z0-9]+-[A-F0-9]{8}$/);

    const copyBtn = findButton("Copy error ref");
    expect(copyBtn.getAttribute("type")).toBe("button");
    await act(async () => { copyBtn.click(); });
    expect(writeText).toHaveBeenCalledWith(refCode);
    expect(host.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain(refCode);
    expect(findButton("Reload page").getAttribute("type")).toBe("button");

    await act(async () => { findButton("Go Healthy").click(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("Healthy workspace route");
  });

  it("announces offline, reconnecting, and brief reconnected banner states and dispatches reconnect event", async () => {
    vi.useFakeTimers();
    const renderBanner = (state: LiveConnectionState) =>
      render(<LiveConnectionContext.Provider value={state}><OfflineReconnectBanner reconnectedDurationMs={1200} /></LiveConnectionContext.Provider>);

    await renderBanner("connected");
    expect(banner().getAttribute("role")).toBe("status");
    expect(banner().getAttribute("aria-live")).toBe("polite");
    expect(banner().getAttribute("data-state")).toBe("hidden");

    const onReconnect = vi.fn();
    window.addEventListener(LIVE_RECONNECT_EVENT, onReconnect);
    await act(async () => { window.dispatchEvent(new Event("offline")); });
    expect(banner().getAttribute("data-state")).toBe("offline");

    const retryBtn = findButton("Retry now");
    expect(retryBtn.getAttribute("type")).toBe("button");
    await act(async () => { retryBtn.click(); });
    expect(onReconnect).toHaveBeenCalledTimes(1);
    window.removeEventListener(LIVE_RECONNECT_EVENT, onReconnect);

    await act(async () => { window.dispatchEvent(new Event("online")); });
    await renderBanner("reconnecting");
    expect(banner().getAttribute("data-state")).toBe("reconnecting");
    await renderBanner("connected");
    expect(banner().getAttribute("data-state")).toBe("reconnected");
    expect(banner().textContent).toContain("Live updates restored.");
    await act(async () => { vi.advanceTimersByTime(1250); });
    expect(banner().getAttribute("data-state")).toBe("hidden");
  });

  it("reconnects LiveUpdatesProvider immediately and resets backoff on paperwork:live-reconnect", async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await render(
      <QueryClientProvider client={qc}>
        <CompanyContext.Provider value={koCompanyContext}>
          <ToastProvider><LiveUpdatesProvider><OfflineReconnectBanner reconnectedDurationMs={800} /></LiveUpdatesProvider></ToastProvider>
        </CompanyContext.Provider>
      </QueryClientProvider>,
    );

    for (let i = 0; i < 4; i += 1) {
      await act(async () => { MockWebSocket.instances.at(-1)!.close(); });
      if (i < 3) await act(async () => { vi.advanceTimersByTime(16_000); });
    }
    expect(banner().getAttribute("data-state")).toBe("offline");
    const countBeforeRetry = MockWebSocket.instances.length;

    await act(async () => { findButton("Retry now").click(); });
    expect(MockWebSocket.instances.length).toBe(countBeforeRetry + 1);
    expect(banner().getAttribute("data-state")).toBe("reconnecting");
    await act(async () => { MockWebSocket.instances.at(-1)!.open(); });
    expect(banner().getAttribute("data-state")).toBe("reconnected");
    await act(async () => { MockWebSocket.instances.at(-1)!.close(); });
    expect(banner().getAttribute("data-state")).toBe("reconnecting");
  });

  it("mounts OfflineReconnectBanner and route-scoped ErrorBoundary in Layout", () => {
    const layoutSrc = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "components/Layout.tsx"), "utf8");
    expect(layoutSrc).toContain("<OfflineReconnectBanner />");
    expect(layoutSrc).toContain('<ErrorBoundary resetKey={location.pathname} variant="route"');
  });

  it("keeps banner hidden during initial cold reconnecting bootstrap and first connected transition", async () => {
    vi.useFakeTimers();
    const renderBanner = (state: LiveConnectionState) =>
      render(<LiveConnectionContext.Provider value={state}><OfflineReconnectBanner reconnectedDurationMs={1200} /></LiveConnectionContext.Provider>);

    await renderBanner("reconnecting");
    expect(banner().getAttribute("data-state")).toBe("hidden");
    expect(banner().textContent).not.toContain("Live updates restored.");

    await renderBanner("connected");
    expect(banner().getAttribute("data-state")).toBe("hidden");
    expect(banner().textContent).not.toContain("Live updates restored.");
  });

  it("flashes reconnected after post-connect offline or reconnecting drops", async () => {
    vi.useFakeTimers();
    const renderBanner = (state: LiveConnectionState) =>
      render(<LiveConnectionContext.Provider value={state}><OfflineReconnectBanner reconnectedDurationMs={1200} /></LiveConnectionContext.Provider>);

    await renderBanner("connected");
    expect(banner().getAttribute("data-state")).toBe("hidden");

    await renderBanner("offline");
    expect(banner().getAttribute("data-state")).toBe("offline");
    await renderBanner("connected");
    expect(banner().getAttribute("data-state")).toBe("reconnected");
    expect(banner().textContent).toContain("Live updates restored.");
    await act(async () => { vi.advanceTimersByTime(1250); });
    expect(banner().getAttribute("data-state")).toBe("hidden");

    await renderBanner("reconnecting");
    expect(banner().getAttribute("data-state")).toBe("reconnecting");
    await renderBanner("connected");
    expect(banner().getAttribute("data-state")).toBe("reconnected");
    expect(banner().textContent).toContain("Live updates restored.");
    await act(async () => { vi.advanceTimersByTime(1250); });
    expect(banner().getAttribute("data-state")).toBe("hidden");
  });

  it("truncates long IssueAssigneePicker names without overflowing onto IssueRow trailingMeta", async () => {
    const longAgentName = "TECHNOLOGY RESEARCH AGENT";
    const sampleIssue: Issue = {
      id: "issue-res-1", companyId: "company-1", identifier: "RES-1", issueNumber: 1,
      title: "Evaluate long assignee truncation", status: "todo", priority: "medium", description: null,
      projectId: null, projectWorkspaceId: null, goalId: null, parentId: null,
      assigneeAgentId: "agent-long", assigneeUserId: null, checkoutRunId: null, executionRunId: null,
      executionAgentNameKey: null, executionLockedAt: null, createdByAgentId: null, createdByUserId: null,
      requestDepth: 0, billingCode: null, assigneeAdapterOverrides: null, executionWorkspaceId: null,
      executionWorkspacePreference: null, executionWorkspaceSettings: null,
      startedAt: null, completedAt: null, cancelledAt: null, hiddenAt: null,
      createdAt: new Date("2026-12-09"), updatedAt: new Date("2026-12-09"),
    };

    await render(
      <CompanyContext.Provider value={koCompanyContext}>
        <MemoryRouter>
          <IssueRow
            issue={sampleIssue}
            desktopTrailing={(
              <IssueAssigneePicker
                assigneeAgentId="agent-long"
                agents={[{ id: "agent-long", name: longAgentName }]}
                onSelect={vi.fn()}
              />
            )}
            trailingMeta="Dec 9, 2026"
          />
        </MemoryRouter>
      </CompanyContext.Provider>,
    );

    const trigger = host.querySelector<HTMLButtonElement>('button[data-pw-assignee-trigger="true"]')!;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute("title")).toBe(longAgentName);
    expect(trigger.className).toContain("min-w-0");
    expect(trigger.className).toContain("overflow-hidden");
    expect(trigger.className).toContain("max-w-[160px]");
    expect(trigger.className).toContain("sm:max-w-[180px]");

    const identityRoot = trigger.firstElementChild as HTMLElement;
    expect(identityRoot.className).toContain("min-w-0");
    expect(identityRoot.className).toContain("overflow-hidden");
    expect(identityRoot.className).toContain("flex-1");
    const nameEl = Array.from(trigger.querySelectorAll("span")).find((el) => el.textContent === longAgentName)!;
    expect(nameEl).toBeDefined();
    expect(nameEl.className).toContain("truncate");

    const trailingDate = Array.from(host.querySelectorAll("span")).find((el) => el.textContent === "Dec 9, 2026")!;
    expect(trailingDate).toBeDefined();
    expect(trailingDate.className).toContain("shrink-0");
    expect(trailingDate.className).toContain("whitespace-nowrap");
    expect(trigger.parentElement?.className).toContain("overflow-hidden");
  });
});
