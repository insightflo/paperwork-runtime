// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InspectorSidePanel } from "../components/InspectorSidePanel";
import { LiveRunWidget } from "../components/LiveRunWidget";
import { clearPendingInspectRun } from "../components/inspector/LiveRunLogToolbar";
import { ToastProvider } from "../context/ToastContext";
import { ToastViewport } from "../components/ToastViewport";
import type { LiveRunForIssue } from "../api/heartbeats";

const mocks = vi.hoisted(() => ({
  liveRunsForCompany: vi.fn(),
  log: vi.fn(),
  workspaceOperations: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("@/lib/router", async () => await vi.importActual<typeof import("react-router-dom")>("react-router-dom"));
vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    liveRunsForCompany: (...args: unknown[]) => mocks.liveRunsForCompany(...args),
    log: (...args: unknown[]) => mocks.log(...args),
    workspaceOperations: (...args: unknown[]) => mocks.workspaceOperations(...args),
    cancel: (...args: unknown[]) => mocks.cancel(...args),
  },
}));
vi.mock("../components/transcript/useLiveRunTranscripts", () => ({
  useLiveRunTranscripts: () => ({ transcriptByRun: new Map(), hasOutputForRun: () => false }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
}

const makeRun = (id: string, agentName: string, adapterType = "codex"): LiveRunForIssue => ({
  id, status: "running", invocationSource: "assignment", triggerDetail: null,
  startedAt: "2026-12-09T00:00:00.000Z", finishedAt: null, createdAt: "2026-12-09T00:00:00.000Z",
  agentId: `agent-${id}`, agentName, adapterType, issueId: "iss-1",
});

function setNativeInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const flush = async () => {
  await act(async () => { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });
};

describe("UI/UX Round 5 Track 1: Inspector Multi-Run Switcher, Log Toolbar & LiveRun Inspect", () => {
  let host: HTMLDivElement;
  let root: Root;
  let qc: QueryClient;

  const renderNode = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <QueryClientProvider client={qc}>
            <ToastProvider>{node}<ToastViewport /></ToastProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await flush();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearPendingInspectRun();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mocks.workspaceOperations.mockResolvedValue([]);
    document.body.innerHTML = "";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    clearPendingInspectRun();
    qc.clear();
    host.remove();
  });

  it("switches across multiple live runs, preserves user selection across prepends, and falls back when run exits", async () => {
    const runA = makeRun("run-aaaa1111", "Alpha Worker");
    const runB = makeRun("run-bbbb2222", "Beta Worker", "claude");
    const runC = makeRun("run-cccc3333", "Gamma Worker", "gemini");
    let activeRuns: LiveRunForIssue[] = [runA, runB];

    mocks.liveRunsForCompany.mockImplementation(() => Promise.resolve(activeRuns));
    mocks.log.mockImplementation((runId: string) => Promise.resolve({ runId, store: "mem", logRef: runId, content: `stdout for ${runId}` }));

    await renderNode(<InspectorSidePanel companyId="co-1" />);
    expect(host.textContent).toContain("현재 실행: Alpha Worker");
    expect(host.querySelector("pre")?.textContent).toContain("stdout for run-aaaa1111");

    const betaBtn = host.querySelector<HTMLButtonElement>('button[data-run-id="run-bbbb2222"]')!;
    expect(betaBtn.type).toBe("button");
    expect(betaBtn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => betaBtn.click());
    await flush();

    expect(betaBtn.getAttribute("aria-pressed")).toBe("true");
    expect(host.textContent).toContain("현재 실행: Beta Worker");
    expect(host.querySelector("pre")?.textContent).toContain("stdout for run-bbbb2222");

    // Prepend a new run: user-selected runB must remain active
    activeRuns = [runC, runA, runB];
    await act(async () => { await qc.invalidateQueries({ queryKey: ["live-runs", "co-1"] }); });
    await flush();
    expect(host.textContent).toContain("현재 실행: Beta Worker");

    // Selected runB exits: must auto-fall back to first active run (runC)
    activeRuns = [runC, runA];
    await act(async () => { await qc.invalidateQueries({ queryKey: ["live-runs", "co-1"] }); });
    await flush();
    expect(host.textContent).toContain("현재 실행: Gamma Worker");
    expect(host.querySelector("pre")?.textContent).toContain("stdout for run-cccc3333");
  });

  it("filters logs by search and level pills, toggles auto-follow, jumps to bottom, and copies with aria-live + toast", async () => {
    const runA = makeRun("run-aaaa1111", "Alpha Worker");
    const sampleLog = [
      "INFO boot sequence ok",
      "WARN cache miss on key alpha",
      "ERROR database timeout on alpha",
      "ERROR secondary socket fail",
    ].join("\n");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    mocks.liveRunsForCompany.mockResolvedValue([runA]);
    mocks.log.mockResolvedValue({ runId: runA.id, store: "mem", logRef: "r1", content: sampleLog });

    await renderNode(<InspectorSidePanel companyId="co-1" />);
    const countEl = host.querySelector('[data-testid="live-log-match-count"]')!;
    expect(countEl.className).toContain("tabular-nums");
    expect(countEl.textContent).toBe("4줄");

    // Filter to Error pill
    const errorPill = host.querySelector<HTMLButtonElement>('button[data-level-filter="error"]')!;
    await act(async () => errorPill.click());
    expect(errorPill.getAttribute("aria-pressed")).toBe("true");
    expect(countEl.textContent).toBe("2/4");
    expect(host.querySelector("pre")?.textContent).not.toContain("WARN");

    // Combine with search input
    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="실시간 로그 검색"]')!;
    await act(async () => setNativeInputValue(searchInput, "alpha"));
    expect(countEl.textContent).toBe("1/4");
    expect(host.querySelector("pre")?.textContent).toBe("ERROR database timeout on alpha");

    // Copy filtered log -> clipboard + aria-live + toast
    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="로그 복사"]')!;
    await act(async () => copyBtn.click());
    await flush();
    expect(writeText).toHaveBeenCalledWith("ERROR database timeout on alpha");
    expect(host.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain("복사했습니다");
    expect(host.querySelector('aside[aria-live="polite"]')?.textContent).toContain("로그를 복사했습니다");

    // Auto-follow toggle + Jump-to-bottom
    const pre = host.querySelector("pre")!;
    Object.defineProperty(pre, "scrollHeight", { value: 600, configurable: true });
    Object.defineProperty(pre, "clientHeight", { value: 200, configurable: true });
    const followBtn = host.querySelector<HTMLButtonElement>('button[aria-label="자동 스크롤 추적"]')!;
    expect(followBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => followBtn.click());
    expect(followBtn.getAttribute("aria-pressed")).toBe("false");

    pre.scrollTop = 40;
    const jumpBtn = host.querySelector<HTMLButtonElement>('button[aria-label="로그 맨 아래로 이동"]')!;
    await act(async () => jumpBtn.click());
    expect(pre.scrollTop).toBe(600);
  });

  it("LiveRunWidget Inspect quick action switches mounted Inspector to live run and dispatches toggle when unmounted", async () => {
    const runA = makeRun("run-aaaa1111", "Alpha Worker");
    const runB = makeRun("run-bbbb2222", "Beta Worker", "claude");
    const onInspectRun = vi.fn();
    mocks.liveRunsForCompany.mockResolvedValue([runA, runB]);
    mocks.log.mockImplementation((runId: string) => Promise.resolve({ runId, store: "mem", logRef: runId, content: `log:${runId}` }));

    await renderNode(
      <div>
        <LiveRunWidget issueId="iss-1" companyId="co-1" liveRuns={[runA, runB]} activeRun={null} onInspectRun={onInspectRun} />
        <InspectorSidePanel companyId="co-1" panelContent={<div>속성 본문</div>} />
      </div>,
    );
    expect(host.textContent).toContain("속성 본문");

    const inspectBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Inspect Beta Worker run run-bbbb"]')!;
    expect(inspectBtn).not.toBeNull();
    expect(inspectBtn.type).toBe("button");
    await act(async () => inspectBtn.click());
    await flush();

    expect(onInspectRun).toHaveBeenCalledWith(expect.objectContaining({ id: "run-bbbb2222" }));
    expect(host.textContent).toContain("현재 실행: Beta Worker");
    expect(host.querySelector("pre")?.textContent).toContain("log:run-bbbb2222");

    // When InspectorSidePanel is unmounted, Inspect dispatches paperwork:toggle-inspector and queues pending run
    const onToggle = vi.fn();
    window.addEventListener("paperwork:toggle-inspector", onToggle);
    await renderNode(<LiveRunWidget issueId="iss-1" companyId="co-1" liveRuns={[runB]} activeRun={null} />);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Inspect Beta Worker run run-bbbb"]')!.click());
    expect(onToggle).toHaveBeenCalledTimes(1);
    window.removeEventListener("paperwork:toggle-inspector", onToggle);

    await renderNode(<InspectorSidePanel companyId="co-1" panelContent={<div>속성 본문</div>} />);
    expect(host.textContent).toContain("현재 실행: Beta Worker");
  });
});
