// ui/src/pages/workflows/workflow-page-refresh.test.tsx
//
// [S7-1 U2] 갱신 조정·갱신 실패 계약.
//   (1) createSharedRefreshCoordinator(Workflows.tsx) — 갱신이 이미 실행 중이면 곧바로 돌아가지
//       않고 실행 중인 것을 기다린 뒤 정확히 한 번 더 로드한다(여러 대기 호출자가 같은 후속
//       로드를 공유). await refreshOverview() 후에는 그 호출 이후에 시작된 로드가 완료돼 있다.
//   (2) usePluginData.refresh(workflow-page-api.ts) — 실패하면 오류 상태를 기록하고 거절한다.
//       이미 불러온 데이터는 유지한다(전체 오류 화면은 데이터가 없을 때뿐 — Workflows.tsx 판단).

// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createSharedRefreshCoordinator } from "../Workflows.js";
import { usePluginData } from "./workflow-page-api.js";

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
  function Harness(): React.ReactElement {
    const overview = usePluginData<OverviewPayload>("workflow-overview", { companyId: "company-1" });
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

async function mountHarness() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const harness = usePluginDataHarness();
  await act(async () => { root.render(<harness.Harness />); });
  return {
    state: harness.api,
    text: () => container.textContent ?? "",
    async unmount() { await act(async () => { root.unmount(); }); container.remove(); },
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
    const mounted = await mountHarness();
    await io.fail(500);
    expect(mounted.text()).toContain("error:boom-500");
    expect(mounted.text()).toContain("null");
    await mounted.unmount();
  });

  it("a failed refresh after a successful load keeps the data, records the error and rejects", async () => {
    const io = deferredFetch();
    const mounted = await mountHarness();
    await io.respond({ workflows: [{ id: "wf-1" }] });
    expect(mounted.text()).toContain("ready");
    expect(mounted.text()).toContain("wf-1");

    let caught: unknown = null;
    await act(async () => {
      // fetch 응답을 같은 act 안에서 완료한다 — refresh 를 기다리는 것과 응답을 주는 것이
      // 서로를 기다리는 교착을 만들지 않게 한다.
      const outcome = mounted.state.latest!.refresh().then(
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
    const mounted = await mountHarness();
    await io.respond({ workflows: [{ id: "wf-1" }] });
    await act(async () => {
      const outcome = mounted.state.latest!.refresh().then(
        () => "resolved",
        (error: Error) => `rejected:${error.message}`,
      );
      expect(io.calls.length).toBeGreaterThan(0);
      await io.fail(500);
      expect(await outcome).toBe("rejected:boom-500");
    });
    expect(mounted.text()).toContain("error:boom-500");

    await act(async () => {
      const outcome = mounted.state.latest!.refresh().then(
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
