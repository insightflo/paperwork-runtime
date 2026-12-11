/** @vitest-environment jsdom */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalQueueDrawer, classifyApprovalRisk, type ApprovalQueueItem } from "./ApprovalQueueDrawer";
import { CapabilityMatrix, type BotCapabilityRule } from "./CapabilityMatrix";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
const host = document.createElement("div");

async function render(ui: ReactElement) {
  if (!root) { document.body.appendChild(host); root = createRoot(host); }
  await act(async () => { root!.render(ui); });
}
async function click(el: Element | null | undefined) {
  expect(el, "click target exists").toBeTruthy();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}
async function setVal(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host.remove();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const INITIAL_RULES: BotCapabilityRule[] = [
  { capabilityKey: "web.search", callableBy: "company", dataScope: "company", requiresApproval: false },
];

const APPROVALS: ApprovalQueueItem[] = [
  {
    id: "pa-high", channelId: "c1", botId: "b1", botName: "Ops Runner", fromUserName: "Dev",
    toTerminalId: "t1", toTerminalName: "maya-mac", toOwnerName: "Maya", toOwnerUserId: "u-maya",
    capabilityKey: "shell.exec", action: "run shell.exec deploy-check.sh", requestedAt: "2026-12-11T00:58:00.000Z",
  },
  {
    id: "pa-med", channelId: "c1", botId: "b2", botName: "Mail Bot", fromUserName: "Alex",
    toTerminalId: "t2", toTerminalName: "alex-mac", toOwnerName: "Alex", toOwnerUserId: "u-alex",
    capabilityKey: "mail.triage", action: "send daily mail update", requestedAt: "2026-12-11T00:55:00.000Z",
  },
  {
    id: "pa-low", channelId: "c1", botId: "b3", botName: "Docs Bot", fromUserName: "Kim",
    toTerminalId: "t3", toTerminalName: "kim-mac", toOwnerName: "Kim", toOwnerUserId: "u-kim",
    capabilityKey: "files.read", action: "read architecture notes", requestedAt: "2026-12-11T00:50:00.000Z",
  },
];

describe("BOT2 Track 2 Commit 2B UX: CapabilityMatrix & ApprovalQueueDrawer", () => {
  it("applies 3 permission presets, renders sticky unsaved bar, supports catalog + custom add, and saves exact wire payload", async () => {
    const onSave = vi.fn();
    await render(<CapabilityMatrix capabilities={INITIAL_RULES} botCallableBy="team" canAdmin={true} onSave={onSave} />);

    expect(host.querySelector('[data-capability-preset="read_only"]')?.textContent).toContain("읽기 전용");
    expect(host.querySelector('[data-capability-preset="team_collab"]')?.textContent).toContain("팀 협업");
    expect(host.querySelector('[data-capability-preset="approval_exec"]')?.textContent).toContain("승인 기반 실행");
    expect(host.querySelector("[data-unsaved-bar]")).toBeNull();

    await click(host.querySelector('[data-capability-preset="approval_exec"]'));
    expect(host.querySelector('[data-capability-preset="approval_exec"]')?.getAttribute("aria-pressed")).toBe("true");
    const bar = host.querySelector("[data-unsaved-bar]")!;
    expect(bar.className).toContain("sticky");
    expect(bar.textContent).toContain("변경 4건");

    await click(host.querySelector("[data-reset-matrix]"));
    expect(host.querySelector("[data-unsaved-bar]")).toBeNull();

    await click(host.querySelector('[data-capability-preset="read_only"]'));
    await setVal(host.querySelector<HTMLSelectElement>('select[aria-label="표준 기능 선택"]')!, "__custom__");
    await setVal(host.querySelector<HTMLInputElement>('input[aria-label="직접 기능 키 입력"]')!, "reports.export");
    await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

    await click(host.querySelector("[data-save-matrix]"));
    expect(onSave).toHaveBeenCalledWith([
      { capabilityKey: "web.search", callableBy: "self_only", dataScope: "self", requiresApproval: false },
      { capabilityKey: "doc.summarize", callableBy: "self_only", dataScope: "self", requiresApproval: false },
      { capabilityKey: "files.read", callableBy: "self_only", dataScope: "self", requiresApproval: false },
      { capabilityKey: "reports.export", callableBy: "team", dataScope: "team", requiresApproval: false },
    ]);
  });

  it("purges raw self_only/req/auto/bot_channel_owner_approval leaks and renders Korean human labels without duplicate scope badges", async () => {
    await render(
      <CapabilityMatrix
        capabilities={[
          { capabilityKey: "web.search", callableBy: "self_only", dataScope: "self", requiresApproval: false },
          { capabilityKey: "shell.exec", callableBy: "team", dataScope: "team", requiresApproval: true },
        ]}
        canAdmin={true}
        onSave={vi.fn()}
      />,
    );
    expect(host.textContent).not.toMatch(/\b(self_only|req|auto)\b/);
    expect(host.querySelector("[data-scope-badge]")).toBeNull();
    expect(host.textContent).toContain("내 작업만");
    expect(host.textContent).toContain("팀 전체");
    expect(host.textContent).toContain("회사 전체");
    expect(host.textContent).toContain("실행 전 승인 필요");
    expect(host.textContent).toContain("자동 실행");

    await render(<ApprovalQueueDrawer open approvals={[]} canAdmin={true} onClose={vi.fn()} />);
    expect(host.textContent).toContain("현재 처리 대기 중인 승인 요청이 없습니다.");
    expect(host.textContent).not.toContain("bot_channel_owner_approval");
  });

  it("traps focus, shows risk levels + context + non-owner copy guidance, and keeps keyboard listener stable across note typing", async () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Open approvals";
    document.body.appendChild(trigger);
    trigger.focus();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const addSpy = vi.spyOn(window, "addEventListener");
    const onClose = vi.fn();
    const onDecision = vi.fn();

    await render(
      <ApprovalQueueDrawer
        open approvals={APPROVALS} canAdmin={false} viewerId="u-alex"
        now={Date.parse("2026-12-11T01:00:00.000Z")} onClose={onClose} onDecision={onDecision}
      />,
    );

    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close approvals drawer");
    expect(classifyApprovalRisk("shell.exec", "")).toBe("high");
    expect(classifyApprovalRisk("mail.triage", "send")).toBe("medium");
    expect(classifyApprovalRisk("files.read", "read")).toBe("low");

    const highCard = host.querySelector('[data-approval-card="pa-high"]')!;
    expect(highCard.textContent).toContain("명령 실행");
    expect(highCard.querySelector('[data-risk-level="high"]')?.textContent).toContain("높음");
    expect(highCard.querySelector("[data-approval-flow]")?.textContent).toContain("Dev");
    expect(highCard.querySelector("[data-approval-flow]")?.textContent).toContain("maya-mac");
    expect(highCard.querySelector("[data-approval-context]")?.textContent).toContain("run shell.exec deploy-check.sh");
    expect(highCard.querySelector("[data-permission-locked]")?.textContent).toContain("소유자(Maya)만 승인할 수 있습니다");

    await click(highCard.querySelector('[data-copy-approval-info="pa-high"]'));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]?.[0]).toContain("Maya");

    expect(host.querySelector("footer")?.textContent).toContain("A 승인 · D 거절 · J/K 이동");

    // Typing into the note input on the owned card must NOT re-attach window keydown listeners.
    const keydownAddsBefore = addSpy.mock.calls.filter(([t]) => t === "keydown").length;
    const medInput = host.querySelector<HTMLInputElement>('[data-approval-card="pa-med"] input')!;
    await setVal(medInput, "a");
    await setVal(medInput, "ab");
    await setVal(medInput, "abc");
    const keydownAddsAfter = addSpy.mock.calls.filter(([t]) => t === "keydown").length;
    expect(keydownAddsAfter).toBe(keydownAddsBefore);

    // Move focus to pa-med with 'j' and approve with 'A'
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "A", bubbles: true })); });
    expect(onDecision).toHaveBeenCalledWith("pa-med", "approve", "abc");

    // Escape closes once and restores focus on unmount
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => { root?.unmount(); });
    root = null;
    expect(document.activeElement).toBe(trigger);
  });
});
