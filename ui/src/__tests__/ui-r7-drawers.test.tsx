/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FleetConcurrencyDrawer } from "../components/FleetConcurrencyDrawer";
import { MissionExceptionHuddleDrawer } from "../components/MissionExceptionHuddleDrawer";
import { ApprovalQueueDrawer, type ApprovalQueueItem } from "../components/enterprise-bots/ApprovalQueueDrawer";
import { WorkflowRunDrawer } from "../pages/workflows/workflow-run-drawer";
import type { WorkflowRunSummary } from "../pages/workflows/workflow-page-types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const UI_SRC = resolve(process.cwd(), process.cwd().endsWith("/ui") ? "src" : "ui/src");
const RAW_HEX_PATTERN = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_PATTERN = /\bslate-[a-z0-9-/[\].]*/g;

const SAMPLE_APPROVAL: ApprovalQueueItem = {
  id: "pa-1",
  channelId: "ch-1",
  botId: "bot-1",
  botName: "Triage Bot",
  fromUserName: "Alice",
  toTerminalId: "term-1",
  toTerminalName: "workstation-1",
  toOwnerName: "Bob",
  toOwnerUserId: "u-bob",
  capabilityKey: "mail.triage",
  action: "triage",
  requestedAt: "2026-12-09T00:59:00.000Z",
};

const SAMPLE_RUN: WorkflowRunSummary = {
  id: "run-00112233",
  workflowId: "wf-1",
  workflowName: "Nightly Pipeline",
  runLabel: "Nightly #42",
  status: "running",
  triggerSource: "manual",
  startedAt: "2026-12-09T00:45:00.000Z",
  parentIssueId: "iss-1",
  parentIssueIdentifier: "PAP-42",
};

let host: HTMLDivElement;
let root: Root;

async function mount(node: ReactNode) {
  await act(async () => { root.render(node); });
}

function expectMobileSheet(backdrop: HTMLElement | null, dialog: HTMLElement | null) {
  expect(backdrop).toBeTruthy();
  expect(backdrop!.className).toContain("items-end");
  expect(backdrop!.className).toContain("md:justify-end");
  expect(dialog).toBeTruthy();
  expect(dialog!.getAttribute("aria-modal")).toBe("true");
  for (const token of ["max-h-[85dvh]", "rounded-t-2xl", "pb-[env(safe-area-inset-bottom)]", "md:h-dvh", "md:rounded-none"]) {
    expect(dialog!.className).toContain(token);
  }
}

function expectTouchClose(button: HTMLButtonElement | null, onClose: ReturnType<typeof vi.fn>) {
  expect(button).toBeTruthy();
  expect(button!.getAttribute("type")).toBe("button");
  expect(button!.className).toContain("size-11");
  expect(button!.className).toContain("focus-visible:ring-2");
  act(() => { button!.click(); });
  expect(onClose).toHaveBeenCalledTimes(1);
}

describe("UI Round 7 Track 3: mobile/tablet drawer ergonomics", () => {
  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    document.body.innerHTML = "";
  });

  it("renders FleetConcurrencyDrawer as a mobile bottom-sheet with 44px close button and accessible title", async () => {
    const onClose = vi.fn();
    await mount(
      <FleetConcurrencyDrawer open onClose={onClose} title="Fleet Concurrency" headline="2 active">
        <div>Queue rows</div>
      </FleetConcurrencyDrawer>,
    );

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
    expectMobileSheet(host.querySelector<HTMLElement>("[data-fleet-concurrency-drawer-backdrop]"), dialog);
    expect(dialog!.getAttribute("aria-label")).toBe("Fleet Concurrency");
    expect(dialog!.querySelector("h2")?.textContent).toBe("Fleet Concurrency");
    expectTouchClose(host.querySelector<HTMLButtonElement>('button[aria-label="닫기"]'), onClose);
  });

  it("renders MissionExceptionHuddleDrawer as a mobile bottom-sheet with 44px close button and aria-labelledby title", async () => {
    const onClose = vi.fn();
    await mount(
      <MissionExceptionHuddleDrawer open onClose={onClose} missionTitle="Mission Phoenix" historySlot={<div>History</div>} />,
    );

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
    expectMobileSheet(host.querySelector<HTMLElement>("[data-mission-exception-huddle-drawer-backdrop]"), dialog);
    const titleId = dialog!.getAttribute("aria-labelledby");
    expect(titleId).toBeTruthy();
    expect(document.getElementById(titleId!)?.textContent).toBe("Mission Phoenix");
    expectTouchClose(host.querySelector<HTMLButtonElement>('button[aria-label="닫기"]'), onClose);
  });

  it("renders ApprovalQueueDrawer as a mobile bottom-sheet with 44px close button and accessible title", async () => {
    const onClose = vi.fn();
    await mount(
      <ApprovalQueueDrawer open approvals={[SAMPLE_APPROVAL]} canAdmin now={Date.parse("2026-12-09T01:00:00.000Z")} onClose={onClose} />,
    );

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
    expectMobileSheet(host.querySelector<HTMLElement>("[data-approval-drawer-backdrop]"), dialog);
    expect(dialog!.getAttribute("aria-label")).toBe("Pending Owner Approvals");
    expect(dialog!.querySelector("h2")?.textContent).toBe("Pending Owner Approvals");
    expectTouchClose(host.querySelector<HTMLButtonElement>('button[aria-label="Close approvals drawer"]'), onClose);
  });

  it("stacks WorkflowRunDrawer rows on <md with max-h-[75dvh], safe-area padding, and typed Collapse button", async () => {
    const onModeChange = vi.fn();
    await mount(
      <WorkflowRunDrawer
        mode="active"
        onModeChange={onModeChange}
        workflowName="Nightly Pipeline"
        activeRuns={[SAMPLE_RUN]}
        recentRuns={[]}
        companyId="co-1"
        highlightedRunId={null}
        inspectedRunId={null}
        onRefreshOverview={async () => {}}
        onAbortRun={vi.fn()}
        onInspectRun={vi.fn()}
      />,
    );

    const drawer = host.querySelector<HTMLElement>('[data-testid="workflow-run-drawer"]');
    expect(drawer).toBeTruthy();
    expect(drawer!.getAttribute("aria-label")).toBe("Active Runs for Nightly Pipeline");
    expect(drawer!.className).toContain("max-h-[75dvh]");
    expect(drawer!.className).toContain("pb-[env(safe-area-inset-bottom)]");

    const row = host.querySelector<HTMLElement>('[data-workflow-run-row="run-00112233"]');
    expect(row).toBeTruthy();
    expect(row!.className).toContain("grid-cols-1");
    expect(row!.className).toContain("md:grid-cols-[");

    const collapseBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Collapse");
    expect(collapseBtn).toBeTruthy();
    expect(collapseBtn!.getAttribute("type")).toBe("button");
    expect(collapseBtn!.className).toContain("min-h-11");
    act(() => { collapseBtn!.click(); });
    expect(onModeChange).toHaveBeenCalledWith("closed");
  });

  it("keeps all 4 drawers free of raw hex literals and slate-* utilities within line caps", () => {
    const targets = [
      { relPath: "components/FleetConcurrencyDrawer.tsx", maxLines: 139 },
      { relPath: "components/MissionExceptionHuddleDrawer.tsx", maxLines: 199 },
      { relPath: "components/enterprise-bots/ApprovalQueueDrawer.tsx", maxLines: 297 },
      { relPath: "pages/workflows/workflow-run-drawer.tsx", maxLines: 341 },
    ];
    for (const { relPath, maxLines } of targets) {
      const source = readFileSync(resolve(UI_SRC, relPath), "utf8");
      const lines = source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
      expect(source.match(RAW_HEX_PATTERN) ?? [], `${relPath} raw hex`).toEqual([]);
      expect(source.match(SLATE_CLASS_PATTERN) ?? [], `${relPath} slate-*`).toEqual([]);
      expect(lines, `${relPath} line cap`).toBeLessThanOrEqual(maxLines);
    }
  });
});
