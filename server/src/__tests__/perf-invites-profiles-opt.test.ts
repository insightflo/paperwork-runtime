import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import { notifyHireApproved } from "../services/hire-hook.js";

vi.mock("../adapters/registry.js", () => ({
  findServerAdapter: vi.fn(),
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn().mockResolvedValue(undefined),
}));

const { findServerAdapter } = await import("../adapters/registry.js");

type AgentHookRow = {
  name: string;
  adapterType: string;
  adapterConfig: Record<string, unknown>;
};

function mockDbWithSelection(row: AgentHookRow) {
  let selection: Record<string, unknown> | undefined;
  const select = vi.fn((projection?: Record<string, unknown>) => {
    selection = projection;
    return {
      from: () => ({
        where: () => Promise.resolve([row]),
      }),
    };
  });

  return {
    db: { select } as unknown as Db,
    getSelection: () => selection,
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("perf invites/profiles optimization", () => {
  it("reads only the agent fields needed by the hire-approved hook", async () => {
    vi.mocked(findServerAdapter).mockReturnValue({ type: "process" } as any);
    const { db, getSelection } = mockDbWithSelection({
      name: "Process Agent",
      adapterType: "process",
      adapterConfig: {},
    });

    await notifyHireApproved(db, {
      companyId: "c1",
      agentId: "a1",
      source: "approval",
      sourceId: "ap1",
    });

    const selection = getSelection();
    if (!selection) throw new Error("expected hire hook to use a narrow select projection");
    expect(Object.keys(selection).sort()).toEqual(["adapterConfig", "adapterType", "name"]);
    expect(selection.name).toBe(agents.name);
    expect(selection.adapterType).toBe(agents.adapterType);
    expect(selection.adapterConfig).toBe(agents.adapterConfig);
  });

  it("preserves the hire-approved payload and adapter config contract", async () => {
    const onHireApproved = vi.fn().mockResolvedValue({ ok: true });
    vi.mocked(findServerAdapter).mockReturnValue({ type: "http", onHireApproved } as any);
    const adapterConfig = { callbackUrl: "https://example.test/hire-hook" };
    const { db } = mockDbWithSelection({
      name: "HTTP Agent",
      adapterType: "http",
      adapterConfig,
    });

    await notifyHireApproved(db, {
      companyId: "c1",
      agentId: "a1",
      source: "join_request",
      sourceId: "jr1",
      approvedAt: new Date("2026-11-30T00:00:00.000Z"),
    });

    expect(onHireApproved).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: "c1",
        agentId: "a1",
        agentName: "HTTP Agent",
        adapterType: "http",
        source: "join_request",
        sourceId: "jr1",
        approvedAt: "2026-11-30T00:00:00.000Z",
      }),
      adapterConfig,
    );
  });
});
