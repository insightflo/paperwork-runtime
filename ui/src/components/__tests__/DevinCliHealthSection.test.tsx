/** @vitest-environment jsdom */
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentsApi, type DevinCliHealthResponse } from "../../api/agents";
import { DevinCliHealthSection } from "../agent-detail/DevinCliHealthSection";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../../api/agents", () => ({
  agentsApi: {
    devinCliHealth: vi.fn(),
  },
}));

const readyHealth: DevinCliHealthResponse = {
  installed: true,
  version: "3000.16.0",
  supportsHeadlessPrompt: true,
  supportsWorkspaceTrustFlag: true,
  supportsInProcessModel: true,
  supportsSessionResume: true,
  readyForPaperwork: true,
  missingFlags: [],
  command: "devin",
  checkedAt: "2026-12-21T00:00:00.000Z",
};

const container = document.createElement("div");
let root: Root | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(ui: ReactNode) {
  document.body.appendChild(container);
  if (!root) root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
  });
  await flush();
  await flush();
}

beforeEach(() => {
  vi.mocked(agentsApi.devinCliHealth).mockReset();
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  container.remove();
  document.body.innerHTML = "";
});

describe("DevinCliHealthSection", () => {
  it("renders nothing and does not query for non-devin_local adapters", async () => {
    await mount(<DevinCliHealthSection companyId="company-1" adapterType="claude_local" command="devin" />);

    expect(container.innerHTML).toBe("");
    expect(agentsApi.devinCliHealth).not.toHaveBeenCalled();
  });

  it("renders a ready health card and refreshes it for devin_local", async () => {
    vi.mocked(agentsApi.devinCliHealth).mockResolvedValue(readyHealth);
    await mount(<DevinCliHealthSection companyId="company-1" adapterType="devin_local" command="devin-custom" />);

    expect(agentsApi.devinCliHealth).toHaveBeenCalledWith("company-1", "devin-custom");
    expect(container.querySelector('[data-testid="devin-cli-health-card"]')).toBeTruthy();
    expect(container.textContent).toContain("3000.16.0");
    expect(container.textContent).toContain("실행 준비 완료");

    const refresh = [...container.querySelectorAll("button")].find((button) => button.textContent === "Refresh");
    expect(refresh).toBeTruthy();
    act(() => {
      refresh!.click();
    });
    await flush();
    expect(agentsApi.devinCliHealth).toHaveBeenCalledTimes(2);
  });

  it("renders missing flags when the CLI is not ready", async () => {
    vi.mocked(agentsApi.devinCliHealth).mockResolvedValue({
      ...readyHealth,
      supportsWorkspaceTrustFlag: false,
      supportsSessionResume: false,
      readyForPaperwork: false,
      missingFlags: ["--respect-workspace-trust", "-r"],
    });
    await mount(<DevinCliHealthSection companyId="company-1" adapterType="devin_local" />);

    expect(container.textContent).toContain("플래그 부족 (2)");
    expect(container.textContent).toContain("--respect-workspace-trust");
    expect(container.textContent).toContain("-r");
  });

  it("renders an accessible error state without crashing", async () => {
    vi.mocked(agentsApi.devinCliHealth).mockRejectedValue(new Error("probe failed"));
    await mount(<DevinCliHealthSection companyId="company-1" adapterType="devin_local" />);

    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    expect(container.textContent).toContain("Unable to check Devin CLI health.");
    expect(container.textContent).toContain("probe failed");
  });
});
