// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, HeartbeatRunSummary } from "@paperwork/shared";
import { AgentUnsavedGuard } from "../components/agent-detail/AgentUnsavedGuard";
import { AgentSkillsTab } from "../components/agent-detail/AgentSkillsTab";
import { AgentRunsTab } from "../components/agent-detail/AgentRunsTab";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const skillsMocks = vi.hoisted(() => ({
  skills: vi.fn(),
  syncSkills: vi.fn(),
  companySkillsList: vi.fn(),
  toolsCatalog: vi.fn(),
}));

vi.mock("../api/agents", () => ({ agentsApi: { skills: skillsMocks.skills, syncSkills: skillsMocks.syncSkills } }));
vi.mock("../api/companySkills", () => ({ companySkillsApi: { list: skillsMocks.companySkillsList } }));
vi.mock("../api/tools", () => ({ workflowToolsApi: { catalog: skillsMocks.toolsCatalog, grant: vi.fn(), revoke: vi.fn() } }));
vi.mock("../api/heartbeats", () => ({ heartbeatsApi: { page: vi.fn(async () => ({ items: [], nextCursor: null })) } }));
vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "co-1", selectedCompany: { id: "co-1", issuePrefix: "PW" }, companies: [] }),
}));

let host: HTMLDivElement;
let root: Root;

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const renderTree = async (node: ReactNode) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<MemoryRouter><QueryClientProvider client={qc}>{node}</QueryClientProvider></MemoryRouter>);
  });
};

const makeRun = (id: string, status: HeartbeatRunSummary["status"]): HeartbeatRunSummary => ({
  id, companyId: "co-1", agentId: "agent-1", invocationSource: "on_demand", triggerDetail: null,
  status, startedAt: new Date("2026-12-09T00:00:00Z"), finishedAt: null,
  error: status === "failed" ? "boom" : null, wakeupRequestId: null, exitCode: status === "failed" ? 1 : 0,
  signal: null, usageJson: null, resultSummary: `${status} summary`,
  createdAt: new Date("2026-12-09T00:00:00Z"), updatedAt: new Date("2026-12-09T00:00:00Z"),
} as unknown as HeartbeatRunSummary);

beforeEach(() => {
  vi.clearAllMocks();
  skillsMocks.skills.mockResolvedValue({ mode: "ephemeral", desiredSkills: [], entries: [], warnings: [] });
  skillsMocks.syncSkills.mockResolvedValue({ mode: "ephemeral", desiredSkills: ["skill-a"], entries: [], warnings: [] });
  skillsMocks.companySkillsList.mockResolvedValue([{ id: "sk-1", key: "skill-a", name: "Skill Alpha", description: null }]);
  skillsMocks.toolsCatalog.mockResolvedValue({ tools: [], grants: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("AgentUnsavedGuard", () => {
  it("renders accessible dialog and wires Stay / Discard & Switch / Save & Switch + Save/Cancel bar", async () => {
    const handlers = { onSave: vi.fn(), onCancel: vi.fn(), onStay: vi.fn(), onDiscardAndSwitch: vi.fn(), onSaveAndSwitch: vi.fn() };
    await renderTree(
      <AgentUnsavedGuard isMobile={false} showSaveBar saving={false} pendingTabLabel="Runs" {...handlers} />,
    );

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain("Unsaved changes");
    expect(dialog?.textContent).toContain("Runs");

    const findBtn = (label: string) =>
      [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label);

    for (const [label, fn] of [
      ["Stay", handlers.onStay],
      ["Discard & Switch", handlers.onDiscardAndSwitch],
      ["Save & Switch", handlers.onSaveAndSwitch],
      ["Save", handlers.onSave],
      ["Cancel", handlers.onCancel],
    ] as const) {
      const btn = findBtn(label);
      expect(btn).toBeTruthy();
      expect(btn?.getAttribute("type")).toBe("button");
      await act(async () => { btn!.click(); });
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });
});

describe("AgentSkillsTab dirty guard wiring", () => {
  it("notifies onDirtyChange when a skill checkbox toggles and resets via cancel action", async () => {
    const onDirtyChange = vi.fn();
    let cancelAction: (() => void) | null = null;
    const agent = { id: "agent-1", urlKey: "agent-1", name: "Alpha", adapterType: "pi_local", status: "idle", role: "engineer" } as unknown as Agent;

    await renderTree(
      <AgentSkillsTab
        agent={agent}
        companyId="co-1"
        onDirtyChange={onDirtyChange}
        onCancelActionChange={(fn) => { cancelAction = fn; }}
      />,
    );
    await flush();
    await flush();

    const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).toBeTruthy();
    await act(async () => { checkbox!.click(); });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(cancelAction).toBeTypeOf("function");

    await act(async () => { cancelAction?.(); });
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});

describe("AgentRunsTab status filters", () => {
  it("renders All/Live/Failed/Succeeded pills with tabular-nums counts and filters runs", async () => {
    const runs = [
      makeRun("run-live-1", "running"),
      makeRun("run-live-2", "queued"),
      makeRun("run-fail-1", "failed"),
      makeRun("run-ok-1", "succeeded"),
    ];
    await renderTree(
      <AgentRunsTab
        initialRuns={runs}
        nextCursor={null}
        companyId="co-1"
        agentId="agent-1"
        agentRouteId="agent-1"
        selectedRunId={null}
        adapterType="pi_local"
        renderRunDetail={(run) => <div data-testid="run-detail">{run.id}</div>}
      />,
    );

    const group = host.querySelector('[role="group"][aria-label="Filter runs by status"]');
    expect(group).toBeTruthy();
    const pills = [...group!.querySelectorAll<HTMLButtonElement>("button")];
    expect(pills.map((p) => p.textContent?.replace(/\s+/g, " ").trim())).toEqual(["All4", "Live2", "Failed1", "Succeeded1"]);
    for (const pill of pills) {
      expect(pill.getAttribute("type")).toBe("button");
      expect(pill.className).toContain("tabular-nums");
    }

    await act(async () => { pills[2]!.click(); });
    expect(pills[2]!.getAttribute("aria-pressed")).toBe("true");
    expect([...host.querySelectorAll("a")]).toHaveLength(1);
    expect(host.querySelector("a")!.textContent).toContain("run-fail");

    await act(async () => { pills[1]!.click(); });
    expect(host.querySelectorAll("a")).toHaveLength(2);
  });

  it("shows empty filter state with reset button when no runs match", async () => {
    await renderTree(
      <AgentRunsTab
        initialRuns={[makeRun("run-ok-1", "succeeded")]}
        nextCursor={null}
        companyId="co-1"
        agentId="agent-1"
        agentRouteId="agent-1"
        selectedRunId={null}
        adapterType="pi_local"
        renderRunDetail={() => null}
      />,
    );

    const failedPill = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Failed"))!;
    await act(async () => { failedPill.click(); });
    expect(host.textContent).toContain("No failed runs");

    const resetBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Show all runs")!;
    await act(async () => { resetBtn.click(); });
    expect(host.querySelectorAll("a")).toHaveLength(1);
  });
});
