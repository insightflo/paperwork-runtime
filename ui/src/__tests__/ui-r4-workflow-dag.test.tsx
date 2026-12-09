// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { WorkflowDagPanel } from "../components/WorkflowDagPanel";
import {
  DAG_ZOOM_MAX,
  DAG_ZOOM_MIN,
  buildDagUrlSearch,
  clampDagZoom,
  findNextAttentionStepIndex,
  panDagBy,
  parseDagUrlParams,
} from "../components/workflows/dag-navigation";
import { missionsApi, type MissionWorkflowRun, type MissionWorkflowStep } from "../api/missions";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...rest }: { to: string; children?: ReactNode; [k: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/missions/m-1", search: window.location.search, hash: "" }),
}));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("../api/agents", () => ({
  agentsApi: { list: vi.fn(async () => [{ id: "agent-1", name: "Planner" }, { id: "agent-2", name: "QA Bot" }]) },
}));
vi.mock("../api/missions", () => ({
  missionsApi: {
    listWorkflowRuns: vi.fn(),
    listAgents: vi.fn(async () => []),
    grantQaReworkCapBoost: vi.fn(async () => undefined),
    workflowRunFlowmapDownloadPath: vi.fn((m: string, r: string) => `/api/missions/${m}/workflow-runs/${r}/flowmap`),
  },
}));

function makeStep(overrides: Partial<MissionWorkflowStep> & { stepId: string; name: string }): MissionWorkflowStep {
  return {
    type: "agent",
    agentId: "agent-1",
    dependencies: [],
    description: null,
    toolNames: [],
    knowledgeBaseIds: [],
    status: "pending",
    issueId: null,
    issue: null,
    workProducts: [],
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

function makeRun(id: string, name: string, steps: MissionWorkflowStep[], status: MissionWorkflowRun["status"] = "running"): MissionWorkflowRun {
  return {
    id,
    workflowId: "wf-1",
    companyId: "company-1",
    missionId: "m-1",
    status,
    triggeredBy: "operator",
    startedAt: "2026-04-15T09:00:00Z",
    completedAt: null,
    createdAt: "2026-04-15T09:00:00Z",
    workflowName: name,
    stepRuns: [],
    steps,
    progress: {
      totalSteps: steps.length,
      pendingSteps: steps.filter((s) => s.status === "pending").length,
      runningSteps: steps.filter((s) => s.status === "running").length,
      completedSteps: steps.filter((s) => s.status === "completed").length,
      failedSteps: steps.filter((s) => s.status === "failed").length,
      skippedSteps: steps.filter((s) => s.status === "skipped").length,
    },
  };
}

const RUN_1 = makeRun("run-1", "Alpha Flow", [
  makeStep({ stepId: "s-run", name: "Run Step", status: "running", agentId: "agent-1" }),
  makeStep({
    stepId: "s-fail-1",
    name: "Fail One",
    status: "failed",
    dependencies: ["s-run"],
    agentId: "agent-2",
    issueId: "issue-202",
    issue: { id: "issue-202", identifier: "CMP-202", title: "Fix build", status: "in_progress", assigneeAgentId: "agent-2" },
  }),
  makeStep({ stepId: "s-fail-2", name: "Fail Two", status: "failed", dependencies: ["s-fail-1"], type: "tool", agentId: "" }),
]);

const RUN_2 = makeRun("run-2", "Clean Flow", [
  makeStep({ stepId: "s-done-1", name: "Done One", status: "completed", agentId: "agent-1" }),
  makeStep({ stepId: "s-done-2", name: "Done Two", status: "pending", dependencies: ["s-done-1"], agentId: "agent-2", issueId: "issue-303" }),
], "completed");

let host: HTMLDivElement;
let root: Root | null = null;

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function mountPanel(runs: MissionWorkflowRun[] = [RUN_1, RUN_2]) {
  (missionsApi.listWorkflowRuns as Mock).mockResolvedValue(runs);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={queryClient}><WorkflowDagPanel missionId="m-1" /></QueryClientProvider>);
  });
  await flush();
  await flush();
}
async function clickEl(el: Element) {
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/missions/m-1?tab=workflow");
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  host?.remove();
});

describe("dag-navigation helpers", () => {
  it("clamps zoom bounds, updates pan, preserves query params, and prioritizes failed before running", () => {
    expect(clampDagZoom(0.1)).toBe(DAG_ZOOM_MIN);
    expect(clampDagZoom(3.5)).toBe(DAG_ZOOM_MAX);
    expect(panDagBy({ x: 10, y: -5 }, 25, 15)).toEqual({ x: 35, y: 10 });

    const next = buildDagUrlSearch("?tab=workflow&foo=bar", { runId: "run-2", stepId: "s-done-2" });
    expect(next).toBe("?tab=workflow&foo=bar&run=run-2&step=s-done-2");
    expect(parseDagUrlParams(next)).toEqual({ runId: "run-2", stepId: "s-done-2" });

    expect(findNextAttentionStepIndex(RUN_1.steps, null)).toBe(1);
    expect(findNextAttentionStepIndex(RUN_1.steps, "s-fail-1")).toBe(2);
    expect(findNextAttentionStepIndex(RUN_1.steps, "s-fail-2")).toBe(0);
    expect(findNextAttentionStepIndex(RUN_1.steps, "s-run")).toBe(1);
    expect(findNextAttentionStepIndex(RUN_2.steps, null)).toBe(-1);
  });
});

describe("WorkflowDagPanel Round 4 Track B", () => {
  it("enforces zoom bounds (50%..175%) and resets zoom and pan to 100%", async () => {
    await mountPanel([RUN_1]);
    const zoomOut = host.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]')!;
    const zoomIn = host.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    const reset = host.querySelector<HTMLButtonElement>('button[aria-label="Reset zoom and pan to 100%"]')!;
    const readout = host.querySelector('[data-testid="dag-zoom-readout"]')!;

    expect(readout.textContent).toBe("100%");
    expect(readout.className).toContain("tabular-nums");
    for (const btn of [zoomOut, zoomIn, reset]) expect(btn.type).toBe("button");

    for (let i = 0; i < 8; i += 1) await clickEl(zoomIn);
    expect(readout.textContent).toBe("175%");
    expect(zoomIn.disabled).toBe(true);
    expect(host.querySelector('[data-testid="dag-canvas"]')?.getAttribute("data-zoom")).toBe("1.75");

    await clickEl(reset);
    expect(readout.textContent).toBe("100%");
    expect(zoomIn.disabled).toBe(false);

    for (let i = 0; i < 6; i += 1) await clickEl(zoomOut);
    expect(readout.textContent).toBe("50%");
    expect(zoomOut.disabled).toBe(true);
  });

  it("cycles failed steps first then running steps and disables jump when count is 0", async () => {
    await mountPanel([RUN_1, RUN_2]);
    const jump = host.querySelector<HTMLButtonElement>('[data-testid="dag-jump-attention"]')!;
    expect(jump.disabled).toBe(false);
    expect(jump.textContent).toContain("3");

    await clickEl(jump);
    expect(host.querySelector('button[data-step-id="s-fail-1"]')?.getAttribute("aria-pressed")).toBe("true");
    await clickEl(jump);
    expect(host.querySelector('button[data-step-id="s-fail-2"]')?.getAttribute("aria-pressed")).toBe("true");
    await clickEl(jump);
    expect(host.querySelector('button[data-step-id="s-run"]')?.getAttribute("aria-pressed")).toBe("true");
    await clickEl(jump);
    expect(host.querySelector('button[data-step-id="s-fail-1"]')?.getAttribute("aria-pressed")).toBe("true");

    const run2Btn = [...host.querySelectorAll<HTMLButtonElement>('div[aria-label="Workflow runs"] button')]
      .find((btn) => btn.textContent?.includes("Clean Flow"))!;
    await clickEl(run2Btn);
    expect(host.querySelector<HTMLButtonElement>('[data-testid="dag-jump-attention"]')?.disabled).toBe(true);
  });

  it("hydrates and syncs ?run=&step= URL params while preserving ?tab= and renders step links", async () => {
    window.history.replaceState(null, "", "/missions/m-1?tab=workflow&run=run-1&step=s-fail-1");
    await mountPanel([RUN_1, RUN_2]);

    expect(host.querySelector('button[data-step-id="s-fail-1"]')?.getAttribute("aria-pressed")).toBe("true");
    const linksGroup = host.querySelector('[aria-label="Selected step links"]')!;
    const links = [...linksGroup.querySelectorAll<HTMLAnchorElement>("a")];
    expect(links.find((a) => a.textContent?.includes("View Agent"))?.getAttribute("href")).toBe("/agents/agent-2");
    expect(links.find((a) => a.textContent?.includes("View Work Item"))?.getAttribute("href")).toBe("/issues/CMP-202");

    await clickEl(host.querySelector('button[data-step-id="s-fail-2"]')!);
    const afterStep = new URLSearchParams(window.location.search);
    expect(afterStep.get("tab")).toBe("workflow");
    expect(afterStep.get("run")).toBe("run-1");
    expect(afterStep.get("step")).toBe("s-fail-2");
    expect(host.querySelector('[aria-label="Selected step links"]')).toBeNull();

    const run2Btn = [...host.querySelectorAll<HTMLButtonElement>('div[aria-label="Workflow runs"] button')]
      .find((btn) => btn.textContent?.includes("Clean Flow"))!;
    await clickEl(run2Btn);
    const afterRun = new URLSearchParams(window.location.search);
    expect(afterRun.get("tab")).toBe("workflow");
    expect(afterRun.get("run")).toBe("run-2");
    expect(afterRun.get("step")).toBeNull();
  });
});
