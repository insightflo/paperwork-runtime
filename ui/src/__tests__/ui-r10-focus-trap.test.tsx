/** @vitest-environment jsdom */
import { act, useRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { FleetConcurrencyDrawer } from "../components/FleetConcurrencyDrawer";
import { MissionExceptionHuddleDrawer } from "../components/MissionExceptionHuddleDrawer";
import { InboxQuickSearch } from "../components/inbox/InboxQuickSearch";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;
const mount = async (node: ReactNode) => { await act(async () => { root.render(node); }); };
const q = <T extends Element>(sel: string) => host.querySelector<T>(sel)!;
const pressKey = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};

function TrapHarness({
  initialOpen = false, empty = false, useInitialRef = false, onCloseSpy,
}: { initialOpen?: boolean; empty?: boolean; useInitialRef?: boolean; onCloseSpy?: () => void }) {
  const [open, setOpen] = useState(initialOpen);
  const boxRef = useRef<HTMLDivElement>(null);
  const secondRef = useRef<HTMLButtonElement>(null);
  useFocusTrap({
    open, containerRef: boxRef, initialFocusRef: useInitialRef ? secondRef : undefined,
    onClose: () => { onCloseSpy?.(); setOpen(false); },
  });
  return (
    <div>
      <button type="button" data-testid="trigger" onClick={() => setOpen(true)}>Open</button>
      {open ? (
        <div ref={boxRef} role="dialog" aria-modal="true" data-testid="trap-box">
          {empty ? <span>No controls</span> : (
            <>
              <button type="button" data-testid="first">First</button>
              <button ref={secondRef} type="button" data-testid="second">Second</button>
              <button type="button" data-testid="last">Last</button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

describe("UI Round 10 Track 3: useFocusTrap & overlay integration", () => {
  beforeEach(() => { document.body.innerHTML = ""; host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
  afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); document.body.innerHTML = ""; });

  it("traps Tab/Shift+Tab, honors initialFocusRef and fallback tabIndex=-1, closes on Escape, and restores focus", async () => {
    const onCloseSpy = vi.fn();
    await mount(<TrapHarness useInitialRef onCloseSpy={onCloseSpy} />);
    const trigger = q<HTMLButtonElement>('[data-testid="trigger"]');
    trigger.focus();
    await act(async () => { trigger.click(); });

    const [first, second, last] = ["first", "second", "last"].map((id) => q<HTMLButtonElement>(`[data-testid="${id}"]`));
    expect(document.activeElement).toBe(second);
    last.focus();
    pressKey(last, "Tab"); expect(document.activeElement).toBe(first);
    pressKey(first, "Tab", { shiftKey: true }); expect(document.activeElement).toBe(last);
    pressKey(last, "Escape", { isComposing: true }); expect(onCloseSpy).not.toHaveBeenCalled();
    pressKey(last, "Escape"); expect(onCloseSpy).toHaveBeenCalledTimes(1); expect(document.activeElement).toBe(trigger);

    const ext = document.body.appendChild(document.createElement("button"));
    ext.focus();
    await mount(<TrapHarness key="empty" initialOpen empty />);
    const box = q<HTMLDivElement>('[data-testid="trap-box"]');
    expect(box.getAttribute("tabindex")).toBe("-1"); expect(document.activeElement).toBe(box);
    await mount(<div />); expect(document.activeElement).toBe(ext);
  });

  it("wires useFocusTrap into FleetConcurrencyDrawer and MissionExceptionHuddleDrawer with focus restoration", async () => {
    function DrawersHarness() {
      const [fleetOpen, setFleetOpen] = useState(false);
      const [huddleOpen, setHuddleOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="open-fleet" onClick={() => setFleetOpen(true)}>Fleet</button>
          <button type="button" data-testid="open-huddle" onClick={() => setHuddleOpen(true)}>Huddle</button>
          <FleetConcurrencyDrawer open={fleetOpen} onClose={() => setFleetOpen(false)} csvExportUrl="/api/export.csv">
            <button type="button" data-testid="fleet-child">Refresh</button>
          </FleetConcurrencyDrawer>
          <MissionExceptionHuddleDrawer open={huddleOpen} onClose={() => setHuddleOpen(false)} missionTitle="Mission A" />
        </div>
      );
    }
    await mount(<DrawersHarness />);
    const openFleet = q<HTMLButtonElement>('[data-testid="open-fleet"]');
    openFleet.focus();
    await act(async () => { openFleet.click(); });
    const csvLink = q<HTMLAnchorElement>('a[download="queue-telemetry.csv"]');
    const fleetChild = q<HTMLButtonElement>('[data-testid="fleet-child"]');
    expect(document.activeElement).toBe(csvLink);
    pressKey(csvLink, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(fleetChild);
    pressKey(fleetChild, "Escape");
    expect(document.activeElement).toBe(openFleet);

    const openHuddle = q<HTMLButtonElement>('[data-testid="open-huddle"]');
    openHuddle.focus();
    await act(async () => { openHuddle.click(); });
    const huddleClose = q<HTMLButtonElement>('button[aria-label="닫기"]');
    const auditTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')][1]!;
    expect(document.activeElement).toBe(huddleClose);
    pressKey(huddleClose, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(auditTab);
    pressKey(auditTab, "Escape");
    expect(document.activeElement).toBe(openHuddle);
  });

  it("wires useFocusTrap into InboxQuickSearch while preserving R3 modal guard and Escape return-focus", async () => {
    function QuickSearchHarness() {
      const [query, setQuery] = useState("billing");
      return (
        <div>
          <button type="button" data-testid="inbox-trigger">Row 1</button>
          <InboxQuickSearch value={query} onChange={setQuery} matchCount={1} totalCount={3} />
        </div>
      );
    }
    await mount(<QuickSearchHarness />);
    const trigger = q<HTMLButtonElement>('[data-testid="inbox-trigger"]');
    const input = q<HTMLInputElement>('input[aria-label="Filter inbox"]');
    trigger.focus();

    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    pressKey(window, "/");
    expect(document.activeElement).toBe(trigger);
    modal.remove();

    pressKey(window, "/");
    expect(document.activeElement).toBe(input);
    const clearBtn = q<HTMLButtonElement>('button[aria-label="Clear inbox filter"]');
    pressKey(input, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(clearBtn);
    pressKey(clearBtn, "Tab");
    expect(document.activeElement).toBe(input);
    pressKey(input, "Escape");
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(trigger);
  });
});
