// ui/src/pages/workflows/workflow-page-refresh.test.tsx
//
// [S7-1 U2] 갱신 조정·갱신 실패 계약.
//   (1) createSharedRefreshCoordinator(Workflows.tsx) — 갱신이 이미 실행 중이면 곧바로 돌아가지
//       않고 실행 중인 것을 기다린 뒤 정확히 한 번 더 로드한다(여러 대기 호출자가 같은 후속
//       로드를 공유). await refreshOverview() 후에는 그 호출 이후에 시작된 로드가 완료돼 있다.
//   (2) usePluginData.refresh(workflow-page-api.ts) — 실패하면 오류 상태를 기록하고 거절한다.
//       이미 불러온 데이터는 유지한다(전체 오류 화면은 데이터가 없을 때뿐 — Workflows.tsx 판단).
// [S7-1 R1 커밋 A] 요청 신원 소유권과 페이지 데이터 계약.
//   (3) usePluginData 는 데이터를 로드한 key+params 를 기억한다 — 회사/런이 바뀌면 옛 데이터를
//       한 렌더도 돌려주지 않고, 옛 요청의 늦은 답은 아무 것도 바꾸지 않는다(실패한 회사 전환은
//       오류 화면을 다시 보여준다). 같은 회사의 실패한 갱신은 데이터를 유지한다.
//   (4) WorkflowPage — 기존 호출자에 건네는 갱신은 거절하지 않는다(동작 성공 + 갱신 실패를
//       거짓 실패로 바꾸지 않는다), 데이터가 있는 상태의 갱신 실패는 한 줄 안내로 드러나고 다음
//       성공 갱신에서 사라진다.
//   (5) WorkflowRunDetailPanel — 재실행 성공 후 갱신 실패는 "Step rerun 실패"가 아니다.

// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, type Context as ReactContext, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { CompanyContext } from "../../context/CompanyContext.js";
import { createSharedRefreshCoordinator, WorkflowPage } from "../Workflows.js";
import { usePluginData } from "./workflow-page-api.js";
import { WorkflowRunDetailPanel } from "./workflow-run-detail-panel.js";

// 페이지 전체 마운트 범위 밖 자식: 마운트 시 fetch 하는 웹훅 패널, 무거운 스텝 워크스페이스,
// react-query 가 필요한 하네스 배너들, 캔버스 그래프 미리보기는 고정한다(workflow-history-panel
// 테스트와 같은 고정 방식).
vi.mock("./workflow-webhook-panel.js", () => ({ WorkflowWebhookPanel: () => null }));
vi.mock("./step-workspace-editor.js", () => ({ GraphModeTabs: () => null, StepWorkspaceEditor: () => null }));
vi.mock("../../components/workflows/WorkflowsHarnessHeaderStrip.js", () => ({ WorkflowsHarnessHeaderStrip: () => null }));
vi.mock("./graph-editor/GraphRunPreview.js", () => ({ WorkflowRunGraphPreview: () => null }));
vi.mock("../../components/workflows/LiveWorkflowHarnessBar.js", () => ({ LiveWorkflowHarnessBar: () => null }));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const unhandled: unknown[] = [];
const rejectionListener = (reason: unknown) => { unhandled.push(reason); };
beforeAll(() => { process.on("unhandledRejection", rejectionListener); });
afterAll(() => { process.off("unhandledRejection", rejectionListener); });

function deferredLoad() {
  const starts: number[] = [];
  let pending: ((error?: Error) => void) | null = null;
  const startLoad = () => new Promise<void>((resolve, reject) => {
    starts.push(starts.length + 1);
    pending = (error?: Error) => (error ? reject(error) : resolve());
  });
  return {
    starts,
    startLoad,
    settle: async (error?: Error) => {
      const settle = pending;
      pending = null;
      await act(async () => { settle?.(error); });
    },
  };
}

function deferredDataLoad<T>() {
  const starts: number[] = [];
  const pending: Array<{ resolve: (value: T) => void; reject: (error: Error) => void }> = [];
  const startLoad = () => new Promise<T>((resolve, reject) => {
    starts.push(starts.length + 1);
    pending.push({ resolve, reject });
  });
  return {
    starts,
    startLoad,
    settle: async (value: T) => {
      const entry = pending.shift();
      await act(async () => { entry?.resolve(value); });
    },
    fail: async (error: Error) => {
      const entry = pending.shift();
      await act(async () => { entry?.reject(error); });
    },
  };
}

describe("createSharedRefreshCoordinator", () => {
  it("a call while a refresh runs waits for it and then loads exactly once more", async () => {
    const io = deferredLoad();
    const refresh = createSharedRefreshCoordinator(io.startLoad);

    const first = refresh();
    expect(io.starts).toHaveLength(1);
    const second = refresh();
    // 대기 중에는 새 로드가 시작되지 않는다 — 곧바로 돌아가지 않는다.
    expect(io.starts).toHaveLength(1);

    await io.settle();
    // 실행 중이던 로드가 끝난 뒤 정확히 한 번 더 로드한다(공유).
    await io.settle();
    expect(io.starts).toHaveLength(2);
    await first;
    await second;
  });

  it("several waiting callers share the one further load", async () => {
    const io = deferredLoad();
    const refresh = createSharedRefreshCoordinator(io.startLoad);

    const first = refresh();
    const second = refresh();
    const third = refresh();
    await io.settle();
    await io.settle();
    expect(io.starts).toHaveLength(2);
    await Promise.all([first, second, third]);
  });

  it("the first caller gets the first load's rejection; waiting callers still get their further load", async () => {
    const io = deferredLoad();
    const refresh = createSharedRefreshCoordinator(io.startLoad);

    const first = refresh();
    // 거절이 미처리로 남지 않도록 결과 관찰자를 즉시 붙인다.
    const firstOutcome = first.then(
      () => "resolved",
      (error: Error) => `rejected:${error.message}`,
    );
    const second = refresh();
    await io.settle(new Error("first load failed"));
    expect(await firstOutcome).toBe("rejected:first load failed");
    // 후속 로드는 선행 실패와 무관하게 계속된다.
    await io.settle();
    await second;
    expect(io.starts).toHaveLength(2);
  });

  it("a new call after the follow-up load starts waits for that one and loads once more", async () => {
    const io = deferredLoad();
    const refresh = createSharedRefreshCoordinator(io.startLoad);

    const first = refresh();
    await io.settle();
    const second = refresh(); // 이 호출은 후속 로드를 시작한다.
    const third = refresh(); // 후속 로드가 실행 중 — 기다렸다 한 번 더.
    expect(io.starts).toHaveLength(2);
    await io.settle();
    await io.settle();
    expect(io.starts).toHaveLength(3);
    await first;
    await second;
    await third;
  });
});

function jsonResponse(body: unknown, status = 200) {
  return ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
}

type FetchCall = { url: string; init?: RequestInit; resolve: (r: Response) => void; reject: (e: unknown) => void; settled: boolean };

/** URL 로 보류 중인 호출을 찾아 응답한다 — FIFO 대신 순서와 무관하게 제어할 수 있다. */
function routedFetch() {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn((url: string | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => { calls.push({ url: String(url), init, resolve, reject, settled: false }); }));
  vi.stubGlobal("fetch", fetchMock);
  const pendingFor = (needle: string) => calls.filter((call) => !call.settled && call.url.includes(needle));
  const settleFor = async (needle: string, which: number, body: unknown, status = 200) => {
    const call = pendingFor(needle)[which];
    if (!call) throw new Error(`no pending fetch call for ${needle}`);
    call.settled = true;
    await act(async () => {
      call.resolve(jsonResponse(body, status));
      // fetch → json → 상태 갱신으로 이어지는 마이크로태스크 사슬이 모두 흐르게 한 틱을 둔다.
      await new Promise((resolve) => { setTimeout(resolve, 0); });
    });
  };
  return {
    calls,
    pendingFor,
    respondFor: (needle: string, body: unknown, status = 200) => settleFor(needle, 0, body, status),
    // [S7-1b D] 같은 URL 의 대기 중인 호출 여러 개 중 지정한 순서(응답이 끝난 호출은 목록에서 빠진다)의
    //   것에 응답한다 — 늦은 옛 답과 새 답의 도착 순서를 테스트가 직접 정할 수 있게 한다.
    respondForAt: (needle: string, which: number, body: unknown, status = 200) => settleFor(needle, which, body, status),
  };
}

function deferredFetch() {
  const calls: Array<{ resolve: (r: Response) => void; reject: (e: unknown) => void }> = [];
  const fetchMock = vi.fn(() =>
    new Promise<Response>((resolve, reject) => { calls.push({ resolve, reject }); }));
  vi.stubGlobal("fetch", fetchMock);
  return {
    calls,
    respond: async (body: unknown, status = 200) => {
      const call = calls.shift();
      await act(async () => { call?.resolve(jsonResponse(body, status)); });
    },
    fail: async (status = 500) => {
      const call = calls.shift();
      await act(async () => { call?.resolve(jsonResponse({ error: `boom-${status}` }, status)); });
    },
  };
}

type OverviewPayload = { workflows: Array<{ id: string }> };

function usePluginDataHarness() {
  const api: { latest: ReturnType<typeof usePluginData<OverviewPayload>> | null } = { latest: null };
  function Harness({ companyId = "company-1" }: { companyId?: string }): ReactElement {
    const overview = usePluginData<OverviewPayload>("workflow-overview", { companyId });
    api.latest = overview;
    return (
      <div>
        <span data-testid="phase">
          {overview.loading ? "loading" : overview.error ? `error:${overview.error.message}` : "ready"}
        </span>
        <span data-testid="data">{JSON.stringify(overview.data)}</span>
      </div>
    );
  }
  return { api, Harness };
}

function useRunDetailDataHarness() {
  const api: { latest: ReturnType<typeof usePluginData<{ id: string }>> | null } = { latest: null };
  function Harness({ runId }: { runId: string }): ReactElement {
    const detail = usePluginData<{ id: string }>("workflow-run-detail", { runId });
    api.latest = detail;
    return (
      <div>
        <span data-testid="phase">
          {detail.loading ? "loading" : detail.error ? `error:${detail.error.message}` : "ready"}
        </span>
        <span data-testid="data">{JSON.stringify(detail.data)}</span>
      </div>
    );
  }
  return { api, Harness };
}

async function mountHarness(node: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    async rerender(next: ReactElement) { await act(async () => { root.render(next); }); },
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
    text: () => container.textContent ?? "",
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  try {
    expect(unhandled, "rejections must be handled").toEqual([]);
  } finally {
    unhandled.length = 0;
  }
});

describe("usePluginData — failed refresh keeps data and rejects", () => {
  it("the initial load failure rejects, records the error and leaves data null", async () => {
    const io = deferredFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness />);
    await io.fail(500);
    expect(mounted.text()).toContain("error:boom-500");
    expect(mounted.text()).toContain("null");
    await mounted.unmount();
  });

  it("a failed refresh after a successful load keeps the data, records the error and rejects", async () => {
    const io = deferredFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness />);
    await io.respond({ workflows: [{ id: "wf-1" }] });
    expect(mounted.text()).toContain("ready");
    expect(mounted.text()).toContain("wf-1");

    let caught: unknown = null;
    await act(async () => {
      // fetch 응답을 같은 act 안에서 완료한다 — refresh 를 기다리는 것과 응답을 주는 것이
      // 서로를 기다리는 교착을 만들지 않게 한다.
      const outcome = harness.api.latest!.refresh().then(
        () => "resolved",
        (error: Error) => { caught = error; return `rejected:${error.message}`; },
      );
      expect(io.calls.length).toBeGreaterThan(0);
      await io.fail(500);
      expect(await outcome).toBe("rejected:boom-500");
    });
    expect(caught, "refresh must reject on failure").toBeInstanceOf(Error);
    // 이미 불러온 데이터는 유지된다 — 전체 오류 화면은 데이터가 없을 때뿐이다.
    expect(mounted.text()).toContain("error:boom-500");
    expect(mounted.text()).toContain("wf-1");
    await mounted.unmount();
  });

  it("a successful refresh clears the error state", async () => {
    const io = deferredFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness />);
    await io.respond({ workflows: [{ id: "wf-1" }] });
    await act(async () => {
      const outcome = harness.api.latest!.refresh().then(
        () => "resolved",
        (error: Error) => `rejected:${error.message}`,
      );
      expect(io.calls.length).toBeGreaterThan(0);
      await io.fail(500);
      expect(await outcome).toBe("rejected:boom-500");
    });
    expect(mounted.text()).toContain("error:boom-500");

    await act(async () => {
      const outcome = harness.api.latest!.refresh().then(
        () => "resolved",
        (error: Error) => `rejected:${error.message}`,
      );
      expect(io.calls.length).toBeGreaterThan(0);
      await io.respond({ workflows: [{ id: "wf-2" }] });
      expect(await outcome).toBe("resolved");
    });
    expect(mounted.text()).toContain("ready");
    expect(mounted.text()).not.toContain("error:");
    expect(mounted.text()).toContain("wf-2");
    await mounted.unmount();
  });
});

describe("usePluginData — request ownership (company and run identity, R1 commit A)", () => {
  it("after a change of company the old data is never returned, not even for one render, and a failed switch records the error with no data", async () => {
    const io = routedFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness companyId="company-1" />);
    await io.respondFor("companies/company-1/workflows/overview", { workflows: [{ id: "wf-1" }] });
    expect(mounted.text()).toContain("ready");
    expect(mounted.text()).toContain("wf-1");

    // 회사 전환 — 이 한 렌더만으로 옛 데이터는 돌아오지 않는다(파생된 null).
    await mounted.rerender(<harness.Harness companyId="company-2" />);
    expect(mounted.text()).toContain("loading");
    expect(mounted.text()).toContain("null");
    expect(mounted.text()).not.toContain("wf-1");
    expect(harness.api.latest!.data).toBeNull();

    // 실패한 회사 전환 — 오류가 기록되고 데이터는 여전히 null(전체 오류 화면의 조건).
    await io.respondFor("companies/company-2/workflows/overview", { error: "company-2-down" }, 500);
    expect(mounted.text()).toContain("error:company-2-down");
    expect(mounted.text()).toContain("null");
    await mounted.unmount();
  });

  it("the late answer of an older company request changes nothing", async () => {
    const io = routedFetch();
    const harness = usePluginDataHarness();
    // company-1 의 요청은 아직 대기 중이다.
    const mounted = await mountHarness(<harness.Harness companyId="company-1" />);
    expect(io.pendingFor("companies/company-1/workflows/overview")).toHaveLength(1);

    await mounted.rerender(<harness.Harness companyId="company-2" />);
    expect(mounted.text()).toContain("null");
    await io.respondFor("companies/company-2/workflows/overview", { workflows: [{ id: "wf-2" }] });
    expect(mounted.text()).toContain("wf-2");

    // 이제야 도착한 옛 요청의 답 — 아무 것도 바꾸지 않는다.
    await io.respondFor("companies/company-1/workflows/overview", { workflows: [{ id: "wf-1-late" }] });
    await act(async () => {});
    expect(mounted.text()).toContain("wf-2");
    expect(mounted.text()).not.toContain("wf-1-late");
    await mounted.unmount();
  });

  it("the same ownership holds for a change of run", async () => {
    const io = routedFetch();
    const harness = useRunDetailDataHarness();
    // run-1 의 요청은 아직 대기 중이다.
    const mounted = await mountHarness(<harness.Harness runId="run-1" />);
    expect(io.pendingFor("workflow-runs/run-1/detail")).toHaveLength(1);

    // 런 전환 — 이 한 렌더만으로 옛 데이터는 돌아오지 않는다(파생된 null).
    await mounted.rerender(<harness.Harness runId="run-2" />);
    expect(mounted.text()).toContain("loading");
    expect(mounted.text()).toContain("null");
    expect(harness.api.latest!.data).toBeNull();

    await io.respondFor("workflow-runs/run-2/detail", { id: "run-2" });
    expect(mounted.text()).toContain("run-2");
    // 이제야 도착한 옛 요청의 답 — 아무 것도 바꾸지 않는다.
    await io.respondFor("workflow-runs/run-1/detail", { id: "run-1-late" });
    await act(async () => {});
    expect(mounted.text()).not.toContain("run-1-late");
    expect(mounted.text()).toContain("run-2");
    await mounted.unmount();
  });
});

type PageCompanyContextValue = NonNullable<typeof CompanyContext extends React.Context<infer T> ? T : never>;

function pageCompanyValue(companyId: string): PageCompanyContextValue {
  return {
    canWrite: true,
    canAdmin: true,
    currentRole: "owner",
    selectedCompanyId: companyId,
  } as unknown as PageCompanyContextValue;
}

const PAGE_WORKFLOW = {
  id: "wf-1",
  name: "A사 워크플로",
  description: "",
  status: "active",
  triggerLabels: [],
  labelIds: [],
  steps: [],
  legacyMetadata: {},
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const PAGE_OVERVIEW = { workflows: [PAGE_WORKFLOW], activeRuns: [], recentRuns: [], projects: [], labels: [] };

function pageNode(companyId: string): ReactElement {
  return (
    <CompanyContext.Provider value={pageCompanyValue(companyId)}>
      <WorkflowPage context={{}} />
    </CompanyContext.Provider>
  );
}

async function mountPage(companyId = "company-1") {
  const mounted = await mountHarness(pageNode(companyId));
  return {
    container: mounted.container,
    async rerenderCompany(next: string) { await mounted.rerender(pageNode(next)); },
    async unmount() { await mounted.unmount(); },
    text: () => mounted.text(),
  };
}

function editorNameInput(root: HTMLElement): HTMLInputElement | null {
  return root.querySelector('input[aria-label="Workflow name"]') as HTMLInputElement | null;
}

async function clickButton(root: HTMLElement, label: string, exact = false): Promise<void> {
  const found = [...root.querySelectorAll("button")].filter((button) => {
    const text = button.getAttribute("aria-label")?.trim() || button.textContent?.trim() || "";
    return exact ? text === label : text.includes(label);
  });
  expect(found.length, `button "${label}" not found (${found.length})`).toBeGreaterThan(0);
  const button = found[0]!;
  expect(button.disabled, `button "${label}" must be enabled`).toBe(false);
  await act(async () => { button.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

describe("WorkflowPage — failed company switch shows the error page again (R1 commit A)", () => {
  it("a failed company switch replaces the previous company's data with the error screen", async () => {
    const io = routedFetch();
    const mounted = await mountPage("company-1");
    await io.respondFor("companies/company-1/workflows/overview", PAGE_OVERVIEW);
    await io.respondFor("companies/company-1/workflows/tools", { tools: [], grants: [], sources: {} });
    await act(async () => {});
    expect(editorNameInput(mounted.container)?.value).toBe("A사 워크플로");

    // 회사 B 로 전환 — B 의 개요 로드가 실패한다.
    await mounted.rerenderCompany("company-2");
    await act(async () => {});
    await io.respondFor("companies/company-2/workflows/overview", { error: "company-2-down" }, 500);
    await act(async () => {});

    // 오류 화면이 다시 나타나고 이전 회사의 워크플로는 보이지 않는다.
    expect(mounted.text()).toContain("Failed to load workflows");
    expect(editorNameInput(mounted.container)).toBeNull();
    await mounted.unmount();
  });
});

describe("WorkflowPage — refresh failures with data shown (R1 commit A)", () => {
  it("a successful save is reported as a success when only the refresh fails, and the page shows the one-line refresh failure until the next successful refresh", async () => {
    const io = routedFetch();
    const mounted = await mountPage("company-1");
    await io.respondFor("companies/company-1/workflows/overview", PAGE_OVERVIEW);
    await io.respondFor("companies/company-1/workflows/tools", { tools: [], grants: [], sources: {} });
    await act(async () => {});
    expect(editorNameInput(mounted.container)?.value).toBe("A사 워크플로");

    // 저장 — PATCH 는 성공하고 이어지는 갱신만 실패한다.
    await clickButton(mounted.container, "Save", true);
    await io.respondFor("/api/workflows/wf-1", { id: "wf-1", name: "A사 워크플로", status: "active" });
    await io.respondFor("companies/company-1/workflows/overview", { error: "refresh-down" }, 500);
    await act(async () => {});

    // 동작(저장)은 성공으로 보고되고, 갱신 실패는 한 줄 안내로 드러난다.
    expect(mounted.text()).toContain("저장되었습니다.");
    expect(mounted.text()).not.toContain("수정 실패");
    expect(mounted.text()).toContain("워크플로 목록을 갱신하지 못했습니다");
    expect(mounted.text()).toContain("refresh-down");

    // 다음 성공 갱신에서 안내는 사라진다.
    await clickButton(mounted.container, "↻ Refresh", true);
    await io.respondFor("companies/company-1/workflows/overview", PAGE_OVERVIEW);
    await act(async () => {});
    expect(mounted.text()).not.toContain("워크플로 목록을 갱신하지 못했습니다");
    await mounted.unmount();
  });
});

const RUN_DETAIL = {
  run: { id: "run-1", status: "completed", workflowId: "wf-1" },
  workflow: { id: "wf-1", steps: [] },
  stepRuns: [
    {
      id: "step-run-1",
      stepId: "s1",
      stepTitle: "Step 1",
      stepType: "agent",
      status: "completed",
      issueId: "issue-1",
      issueIdentifier: "ISS-1",
    },
  ],
};

describe("createSharedRefreshCoordinator — the refresh returns the loaded data (R2 A2)", () => {
  it("the first caller gets the first load's data and waiting callers share the one further load's data", async () => {
    const io = deferredDataLoad<string>();
    const refresh = createSharedRefreshCoordinator(io.startLoad);

    const first = refresh();
    const second = refresh();
    const third = refresh(); // 대기 호출자 셋은 같은 후속 로드 하나를 공유한다.
    await io.settle("v1");
    await io.settle("v2");
    expect(io.starts).toHaveLength(2);
    expect(await first).toBe("v1");
    expect(await second).toBe("v2");
    expect(await third).toBe("v2");
  });

  it("a failed load still rejects its own caller; the follow-up load returns its data to the waiting callers", async () => {
    const io = deferredDataLoad<string>();
    const refresh = createSharedRefreshCoordinator(io.startLoad);

    const firstOutcome = refresh().then(
      () => "resolved",
      (error: Error) => `rejected:${error.message}`,
    );
    const second = refresh();
    await io.fail(new Error("down"));
    await io.settle("v2");
    expect(await firstOutcome).toBe("rejected:down");
    expect(await second).toBe("v2");
    expect(io.starts).toHaveLength(2);
  });
});

describe("usePluginData — the refresh resolves with the data it loaded (R2 A2)", () => {
  it("a successful refresh resolves with the loaded data", async () => {
    const io = deferredFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness />);
    await io.respond({ workflows: [{ id: "wf-1" }] });
    expect(mounted.text()).toContain("wf-1");

    let resolved: unknown = "unset";
    await act(async () => {
      const outcome = harness.api.latest!.refresh().then(
        (data) => { resolved = data; return "resolved"; },
        (error: Error) => `rejected:${error.message}`,
      );
      expect(io.calls.length).toBeGreaterThan(0);
      await io.respond({ workflows: [{ id: "wf-2" }] });
      expect(await outcome).toBe("resolved");
    });
    // 갱신은 불러온 데이터를 돌려준다 — 호출자(이력 복원 동작)가 그 답의 행으로 초안을 채운다.
    expect(resolved).toEqual({ workflows: [{ id: "wf-2" }] });
    await mounted.unmount();
  });

  it("an answer dropped because the company changed resolves undefined, so the caller does nothing", async () => {
    const io = routedFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness companyId="company-1" />);
    await io.respondFor("companies/company-1/workflows/overview", { workflows: [{ id: "wf-1" }] });

    let resolved: unknown = "unset";
    let outcome: Promise<string> | undefined;
    await act(async () => {
      outcome = harness.api.latest!.refresh().then(
        (data) => { resolved = data; return "resolved"; },
        (error: Error) => `rejected:${error.message}`,
      );
    });
    // 호출이 시작된 뒤에 회사가 바뀐다 — 옛 요청의 답은 폐기되고 갱신은 undefined 로 끝난다.
    await mounted.rerender(<harness.Harness companyId="company-2" />);
    await io.respondFor("companies/company-1/workflows/overview", { workflows: [{ id: "wf-1-late" }] });
    expect(await outcome).toBe("resolved");
    expect(resolved).toBeUndefined();
    // 새 회사의 데이터만 보인다 — 폐기된 옛 답은 아무 것도 바꾸지 않았다.
    await io.respondFor("companies/company-2/workflows/overview", { workflows: [{ id: "wf-2" }] });
    expect(mounted.text()).toContain("wf-2");
    expect(mounted.text()).not.toContain("wf-1-late");
    await mounted.unmount();
  });
});

describe("usePluginData — request numbering (S7-1b stage D, point 12)", () => {
  it("D1 — company A, B, A with a late first answer: the newer one stays", async () => {
    const io = routedFetch();
    const harness = usePluginDataHarness();
    // 첫 A 요청은 대기 중이다.
    const mounted = await mountHarness(<harness.Harness companyId="company-1" />);
    expect(io.pendingFor("companies/company-1/workflows/overview")).toHaveLength(1);

    await mounted.rerender(<harness.Harness companyId="company-2" />);
    expect(io.pendingFor("companies/company-2/workflows/overview")).toHaveLength(1);

    // 다시 A — 같은 신원의 새 요청이 시작된다(신원 가드만으로는 첫 요청과 구분되지 않는다).
    await mounted.rerender(<harness.Harness companyId="company-1" />);
    const pendingA = io.pendingFor("companies/company-1/workflows/overview");
    expect(pendingA).toHaveLength(2);

    // 새 요청이 먼저 답한다 — 이 답이 적용된다.
    await io.respondForAt("companies/company-1/workflows/overview", 1, { workflows: [{ id: "wf-new" }] });
    expect(mounted.text()).toContain("wf-new");

    // 이제야 도착한 첫 요청의 늦은 답 — 아무 것도 바꾸지 않는다. 신원이 같아졌기 때문에 번호가
    //   첫 요청과 새 요청을 구분한다(번호로 폐기된 답은 undefined 로 끝나고 효과는 관찰되지 않는다).
    await io.respondForAt("companies/company-1/workflows/overview", 0, { workflows: [{ id: "wf-old-late" }] });
    await act(async () => {});
    expect(mounted.text()).toContain("wf-new");
    expect(mounted.text()).not.toContain("wf-old-late");
    expect(mounted.text()).toContain("ready");
    expect(harness.api.latest!.data).toEqual({ workflows: [{ id: "wf-new" }] });
    await mounted.unmount();
  });

  it("an answer discarded by its number changes no state and resolves undefined", async () => {
    const io = routedFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness />);
    await io.respondFor("companies/company-1/workflows/overview", { workflows: [{ id: "wf-1" }] });
    expect(mounted.text()).toContain("wf-1");

    // 같은 신원의 갱신 둘을 겹쳐 시작한다 — 번호가 매겨진다.
    let second: unknown = "unset";
    let secondOutcome: Promise<string> | undefined;
    let thirdOutcome: Promise<string> | undefined;
    await act(async () => {
      secondOutcome = harness.api.latest!.refresh().then(
        (data) => { second = data; return "resolved"; },
        (error: Error) => `rejected:${error.message}`,
      );
      thirdOutcome = harness.api.latest!.refresh().then(
        () => "resolved",
        (error: Error) => `rejected:${error.message}`,
      );
    });
    expect(io.pendingFor("companies/company-1/workflows/overview")).toHaveLength(2);

    // 새 요청(셋째)의 답이 먼저 적용된다.
    await io.respondForAt("companies/company-1/workflows/overview", 1, { workflows: [{ id: "wf-3" }] });
    expect(mounted.text()).toContain("wf-3");

    // 이제 도착한 둘째 요청의 늦은 답 — 상태를 바꾸지 않고 undefined 로 끝난다.
    await io.respondForAt("companies/company-1/workflows/overview", 0, { workflows: [{ id: "wf-2-late" }] });
    await act(async () => {});
    expect(await secondOutcome).toBe("resolved");
    expect(second).toBeUndefined();
    expect(await thirdOutcome).toBe("resolved");
    expect(mounted.text()).toContain("wf-3");
    expect(mounted.text()).not.toContain("wf-2-late");
    await mounted.unmount();
  });

  it("loading ends with the newest request — an older overlapping answer does not end it", async () => {
    const io = routedFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness />);
    await io.respondFor("companies/company-1/workflows/overview", { workflows: [{ id: "wf-1" }] });
    expect(mounted.text()).toContain("ready");

    // 같은 신원의 갱신 둘을 겹쳐 시작한다.
    await act(async () => {
      void harness.api.latest!.refresh().catch(() => undefined);
      void harness.api.latest!.refresh().catch(() => undefined);
    });
    expect(io.pendingFor("companies/company-1/workflows/overview")).toHaveLength(2);

    // 오래된 번호의 갱신(대기 목록의 첫 번째)이 먼저 답한다 — loading 은 가장 새 요청과 함께 끝난다.
    await io.respondForAt("companies/company-1/workflows/overview", 0, { workflows: [{ id: "wf-2" }] });
    expect(mounted.text()).toContain("loading");
    // 대기 중인 호출은 이제 가장 새 요청 하나뿐이다.
    await io.respondFor("companies/company-1/workflows/overview", { workflows: [{ id: "wf-3" }] });
    expect(mounted.text()).toContain("ready");
    expect(mounted.text()).toContain("wf-3");
    await mounted.unmount();
  });

  it("a late error of a request older than the last applied one changes no state (its caller still sees the rejection)", async () => {
    const io = routedFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness />);
    await io.respondFor("companies/company-1/workflows/overview", { workflows: [{ id: "wf-1" }] });
    expect(mounted.text()).toContain("wf-1");

    // 같은 신원의 갱신 둘을 겹쳐 시작한다.
    let secondOutcome: Promise<string> | undefined;
    await act(async () => {
      secondOutcome = harness.api.latest!.refresh().then(
        () => "resolved",
        (error: Error) => `rejected:${error.message}`,
      );
      void harness.api.latest!.refresh().catch(() => undefined);
    });
    expect(io.pendingFor("companies/company-1/workflows/overview")).toHaveLength(2);

    // 새 요청(셋째)의 답이 먼저 적용된다.
    await io.respondForAt("companies/company-1/workflows/overview", 1, { workflows: [{ id: "wf-3" }] });
    expect(mounted.text()).toContain("wf-3");

    // 오래된 둘째 요청이 이제 실패해 도착한다 — 오류 상태도 바꾸지 않는다(호출자에는 거절이 전달된다).
    await io.respondForAt("companies/company-1/workflows/overview", 0, { error: "late-old-error" }, 500);
    await act(async () => {});
    expect(await secondOutcome).toBe("rejected:late-old-error");
    expect(mounted.text()).toContain("ready");
    expect(mounted.text()).toContain("wf-3");
    expect(mounted.text()).not.toContain("error:");
    await mounted.unmount();
  });

  it("a refresh of a company that was left does nothing: it neither hides the error of the present company nor keeps its loading on", async () => {
    const io = routedFetch();
    const harness = usePluginDataHarness();
    const mounted = await mountHarness(<harness.Harness companyId="company-1" />);
    await io.respondFor("companies/company-1/workflows/overview", { workflows: [{ id: "wf-1" }] });
    // 회사 A 에서 시작한 저장이 끝나면 언마운트된 표가 이 옛 갱신을 부른다.
    const refreshOfA = harness.api.latest!.refresh;
    await mounted.rerender(<harness.Harness companyId="company-2" />);

    // B 의 첫 요청이 도는 중에 불려도 그 요청의 끝이 loading 을 끝내고 오류를 보인다.
    let outcome: unknown = "unset";
    await act(async () => { void refreshOfA().then((data) => { outcome = data; }); });
    await io.respondFor("companies/company-2/workflows/overview", { error: "b-failed" }, 500);
    expect(mounted.text()).toContain("error:b-failed");
    expect(mounted.text()).not.toContain("loading");

    expect(outcome).toBeUndefined();
    expect(io.pendingFor("companies/company-1/workflows/overview")).toHaveLength(0);

    // 오류가 보인 뒤에 불려도 그대로다.
    await act(async () => { void refreshOfA(); });
    expect(mounted.text()).toContain("error:b-failed");
    expect(mounted.text()).not.toContain("loading");
    await mounted.unmount();
  });
});

describe("WorkflowRunDetailPanel — rerun success is not a false failure (R1 commit A)", () => {
  it("a successful step rerun whose overview refresh fails is not reported as a step rerun failure", async () => {
    const io = routedFetch();
    // 페이지가 건네는 갱신은 더 이상 거절하지 않지만, 이 패널의 재실행 흐름은 어떤 갱신이
    // 거절해도 거짓 실패를 만들지 않아야 한다 — 거절하는 갱신으로 증명한다.
    const onRefreshOverview = vi.fn(() => Promise.reject(new Error("overview down")));
    const mounted = await mountHarness(
      <WorkflowRunDetailPanel companyId="company-1" runId="run-1" onRefreshOverview={onRefreshOverview} />,
    );
    await io.respondFor("workflow-runs/run-1/detail", RUN_DETAIL);
    await act(async () => {});
    expect(mounted.text()).toContain("Step 1");

    await clickButton(mounted.container, "Rerun Step");
    await io.respondFor("workflow-step-runs/step-run-1/rerun", { ok: true });
    // 런 상세 갱신은 성공하고 개요 갱신만 실패한다.
    await io.respondFor("workflow-runs/run-1/detail", RUN_DETAIL);
    await act(async () => {});

    // 재실행은 성공했으므로 거짓 실패 문구가 아니다 — 대기 상태도 풀려 있다.
    expect(mounted.text()).not.toContain("Step rerun 실패");
    expect(mounted.text()).not.toContain("Rerunning");
    expect(onRefreshOverview).toHaveBeenCalledTimes(1);
    expect(io.calls.filter((call) => call.url.includes("workflow-runs/run-1/detail"))).toHaveLength(2);
    await mounted.unmount();
  });

  it("a failed run detail refresh after a successful rerun is surfaced, not turned into a rerun failure", async () => {
    const io = routedFetch();
    const onRefreshOverview = vi.fn(async () => {});
    const mounted = await mountHarness(
      <WorkflowRunDetailPanel companyId="company-1" runId="run-1" onRefreshOverview={onRefreshOverview} />,
    );
    await io.respondFor("workflow-runs/run-1/detail", RUN_DETAIL);
    await act(async () => {});

    await clickButton(mounted.container, "Rerun Step");
    await io.respondFor("workflow-step-runs/step-run-1/rerun", { ok: true });
    // 런 상세 갱신이 실패한다 — 실패는 드러나지만 재실행 실패로 둔갑하지 않는다.
    await io.respondFor("workflow-runs/run-1/detail", { error: "detail-down" }, 500);
    await act(async () => {});

    expect(mounted.text()).not.toContain("Step rerun 실패");
    expect(mounted.text()).toContain("Failed to load step details");
    await mounted.unmount();
  });
});

describe("WorkflowPage — the definitions table is remounted per company (R2 A2)", () => {
  it("a company round trip leaves no stale table state: each company opens its own first workflow", async () => {
    const io = routedFetch();
    const mounted = await mountPage("company-1");
    await io.respondFor("companies/company-1/workflows/overview", PAGE_OVERVIEW);
    await io.respondFor("companies/company-1/workflows/tools", { tools: [], grants: [], sources: {} });
    await act(async () => {});
    expect(editorNameInput(mounted.container)?.value).toBe("A사 워크플로");

    // B 사 — 다른 워크플로 세트. 표는 회사별 key 로 새로 마운트된다.
    await mounted.rerenderCompany("company-2");
    await io.respondFor("companies/company-2/workflows/overview", {
      workflows: [{ ...PAGE_WORKFLOW, id: "wf-b", name: "B사 워크플로" }],
      activeRuns: [], recentRuns: [], projects: [], labels: [],
    });
    await io.respondFor("companies/company-2/workflows/tools", { tools: [], grants: [], sources: {} });
    await act(async () => {});
    expect(editorNameInput(mounted.container)?.value).toBe("B사 워크플로");

    // 다시 A 사 — 새 마운트는 A 의 첫 워크플로를 다시 연다.
    await mounted.rerenderCompany("company-1");
    await io.respondFor("companies/company-1/workflows/overview", PAGE_OVERVIEW);
    await io.respondFor("companies/company-1/workflows/tools", { tools: [], grants: [], sources: {} });
    await act(async () => {});
    expect(editorNameInput(mounted.container)?.value).toBe("A사 워크플로");
    await mounted.unmount();
  });
});
