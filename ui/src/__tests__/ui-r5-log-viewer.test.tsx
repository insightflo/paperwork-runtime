// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeartbeatRun, HeartbeatRunEvent, HeartbeatRunSummary } from "@paperwork/shared";
import { ToastProvider, useToast } from "../context/ToastContext";
import { LogViewer } from "../components/agent-detail/LogViewer";
import { RunsTab } from "../components/agent-detail/RunViews";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SAMPLE_LINES = [
  JSON.stringify({ ts: "2026-12-09T01:00:00Z", stream: "stdout", chunk: "Boot completed cleanly" }),
  JSON.stringify({ ts: "2026-12-09T01:00:01Z", stream: "stderr", chunk: "ERROR: socket refused" }),
  JSON.stringify({ ts: "2026-12-09T01:00:02Z", stream: "system", chunk: "WARN: slow response" }),
].join("\n");

const SAMPLE_EVENTS: HeartbeatRunEvent[] = [
  { id: 1, companyId: "co-1", runId: "run-alpha-1234", agentId: "ag-1", seq: 1, eventType: "log", stream: "stdout", level: "info", color: null, message: "Worker started", payload: null, createdAt: new Date("2026-12-09T01:00:00Z") },
  { id: 2, companyId: "co-1", runId: "run-alpha-1234", agentId: "ag-1", seq: 2, eventType: "log", stream: "stderr", level: "error", color: null, message: "Fatal crash detected", payload: null, createdAt: new Date("2026-12-09T01:00:03Z") },
];

vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    get: vi.fn(async (id: string) => makeRun(id, "succeeded")),
    events: vi.fn(async () => SAMPLE_EVENTS),
    workspaceOperations: vi.fn(async () => []),
    log: vi.fn(async () => ({ content: SAMPLE_LINES, nextOffset: undefined })),
    liveRunsForCompany: vi.fn(async () => []),
    cancel: vi.fn(async () => ({})),
  },
}));
vi.mock("../api/instanceSettings", () => ({ instanceSettingsApi: { getGeneral: vi.fn(async () => ({ censorUsernameInLogs: false })) } }));
vi.mock("../api/agents", () => ({ agentsApi: { wakeup: vi.fn(async () => ({})) } }));
vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "co-1", selectedCompany: { id: "co-1", issuePrefix: "PW" } }) }));
vi.mock("../components/TraceWaterfall", () => ({ TraceWaterfall: () => null }));
vi.mock("../components/agent-detail/RunSessionAndIssues", () => ({ RunSessionAndIssues: () => null }));
vi.mock("../components/ScrollToBottom", () => ({ ScrollToBottom: () => null }));
vi.mock("../pages/agent-detail-workspace-operations", () => ({ WorkspaceOperationsSection: () => null }));
vi.mock("../adapters", () => ({
  getUIAdapter: () => ({ parseStdoutLine: (line: string, ts: string) => [{ kind: "stdout", ts, text: line }] }),
  buildTranscript: (lines: Array<{ ts: string; stream: string; chunk: string }>) =>
    lines.map((l) => ({ kind: l.stream === "stderr" ? "stderr" : "stdout", ts: l.ts, text: l.chunk })),
}));
vi.mock("../components/transcript/RunTranscriptView", () => ({
  RunTranscriptView: ({ entries, emptyMessage }: { entries: Array<{ text: string }>; emptyMessage?: string }) => (
    <div data-testid="transcript-view">
      {entries.length === 0 ? emptyMessage : entries.map((e, i) => <div key={i} data-testid="transcript-entry">{e.text}</div>)}
    </div>
  ),
}));

function makeRun(id: string, status: HeartbeatRun["status"] = "succeeded"): HeartbeatRun {
  const t0 = new Date("2026-12-09T01:00:00Z");
  const t1 = new Date("2026-12-09T01:00:05Z");
  return {
    id, companyId: "co-1", agentId: "ag-1", invocationSource: "on_demand", triggerDetail: "manual",
    status, startedAt: t0, finishedAt: status === "running" ? null : t1, error: null, wakeupRequestId: null,
    exitCode: 0, signal: null, usageJson: null, resultJson: null, sessionIdBefore: null, sessionIdAfter: null,
    logStore: "local_file", logRef: `logs/${id}`, logBytes: 512, logSha256: null, logCompressed: false,
    stdoutExcerpt: null, stderrExcerpt: null, errorCode: null, externalRunId: null, contextSnapshot: null,
    processPid: null, processStartedAt: null, retryOfRunId: null, processLossRetryCount: 0,
    createdAt: t0, updatedAt: t1,
  };
}

function makeSummary(id: string): HeartbeatRunSummary {
  const { resultJson: _r, stdoutExcerpt: _o, stderrExcerpt: _e, contextSnapshot: _c, logSha256: _s, logCompressed: _z, externalRunId: _x, ...rest } = makeRun(id);
  return { ...rest, issueId: null, resultSummary: null };
}

function Probes() {
  const { toasts } = useToast();
  const { pathname } = useLocation();
  return (<><div data-testid="path-probe">{pathname}</div><div data-testid="toast-probe">{toasts.map((t) => t.title).join("|")}</div></>);
}

const writeText = vi.fn<(v: string) => Promise<void>>();
const createObjectURL = vi.fn(() => "blob:mock-log");
const revokeObjectURL = vi.fn();
let host: HTMLDivElement;
let root: Root;

async function flush() { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); }

async function renderApp(ui: ReactNode, initialEntry = "/PW/agents/ag-1/runs/run-2222-bbbb") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={[initialEntry]}>{ui}<Probes /></MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
  });
  await flush();
  await flush();
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
  window.scrollTo = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => root.unmount());
  host.remove();
});

describe("UI R5-04..R5-06 LogViewer toolbar and RunViews navigation", () => {
  it("guards / shortcut for inputs and open modals, filters by stream/severity/search, and exports filtered excerpt", async () => {
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await renderApp(
      <div>
        <input aria-label="External field" />
        <LogViewer run={makeRun("run-alpha-1234", "succeeded")} adapterType="pi_local" />
      </div>,
    );

    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search logs"]')!;
    const external = host.querySelector<HTMLInputElement>('input[aria-label="External field"]')!;
    expect(host.querySelector('[data-testid="log-match-count"]')?.textContent).toContain("5 / 5");

    external.focus();
    await act(async () => { external.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(external);

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("data-state", "open");
    document.body.append(modal);
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true })); });
    expect(document.activeElement).not.toBe(search);
    modal.remove();

    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(search);

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Stream stderr"]')!.click(); });
    expect(host.querySelector('[data-testid="log-match-count"]')?.textContent).toContain("2 / 5");

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Stream all"]')!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Severity warn"]')!.click(); });
    expect(host.querySelector('[data-testid="log-match-count"]')?.textContent).toContain("1 / 5");

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Severity all"]')!.click(); });
    await act(async () => { setInputValue(search, "socket"); });
    expect(host.querySelector('[data-testid="log-match-count"]')?.textContent).toContain("1 / 5");

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Copy filtered log excerpt"]')!.click(); });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]?.[0]).toContain("ERROR: socket refused");
    expect(writeText.mock.calls[0]?.[0]).not.toContain("Boot completed");
    expect(host.querySelector('[data-testid="toast-probe"]')?.textContent).toContain("Copied filtered log excerpt");

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Download filtered log excerpt"]')!.click(); });
    expect(anchorClick).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-log");
  });

  it("toggles explicit auto-follow pause/resume and supports RunViews copy ID + prev/next navigation", async () => {
    const runs = [makeSummary("run-1111-aaaa"), makeSummary("run-2222-bbbb"), makeSummary("run-3333-cccc")];
    await renderApp(
      <RunsTab
        initialRuns={runs} nextCursor={null} companyId="co-1" agentId="ag-1"
        agentRouteId="ag-1" selectedRunId="run-2222-bbbb" adapterType="pi_local"
      />,
    );

    const copyIdBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy run ID run-2222-bbbb"]')!;
    expect(copyIdBtn.type).toBe("button");
    await act(async () => { copyIdBtn.click(); });
    expect(writeText).toHaveBeenCalledWith("run-2222-bbbb");
    expect(host.querySelector('[data-testid="toast-probe"]')?.textContent).toContain("Copied run ID");

    const prevBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Previous run"]')!;
    const nextBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Next run"]')!;
    expect(prevBtn.type).toBe("button");
    expect(nextBtn.type).toBe("button");
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(false);

    await act(async () => { prevBtn.click(); });
    expect(host.querySelector('[data-testid="path-probe"]')?.textContent).toBe("/PW/agents/ag-1/runs/run-1111-aaaa");

    await act(async () => { nextBtn.click(); });
    expect(host.querySelector('[data-testid="path-probe"]')?.textContent).toBe("/PW/agents/ag-1/runs/run-3333-cccc");

    const followBtn = host.querySelector<HTMLButtonElement>('button[aria-label$="auto-follow"]')!;
    const initialPressed = followBtn.getAttribute("aria-pressed");
    await act(async () => { followBtn.click(); });
    expect(followBtn.getAttribute("aria-pressed")).not.toBe(initialPressed);
    await act(async () => { followBtn.click(); });
    expect(followBtn.getAttribute("aria-pressed")).toBe(initialPressed);
  });
});
