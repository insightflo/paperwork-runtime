/** @vitest-environment jsdom */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotControlPlaneEndpointsTab, BotControlPlaneExternalChannelsTab } from "./BotControlPlaneTabs";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../../pages/PersonalEndpoints", () => ({
  PersonalEndpoints: ({ companyId, embedded }: { companyId?: string; embedded?: boolean }) => (
    <div data-testid="mock-personal-endpoints" data-company={companyId ?? ""} data-embedded={String(Boolean(embedded))} />
  ),
}));
vi.mock("../../pages/ChannelConfig", () => ({
  ChannelConfig: ({ companyId, embedded }: { companyId?: string; embedded?: boolean }) => (
    <div data-testid="mock-channel-config" data-company={companyId ?? ""} data-embedded={String(Boolean(embedded))} />
  ),
}));
vi.mock("../VoiceRealtimeConfigCard", () => ({
  VoiceRealtimeConfigCard: ({ companyId }: { companyId: string }) => (
    <section data-testid="voice-realtime-config-card" data-company={companyId} />
  ),
}));

let root: Root | null = null;
const container = document.createElement("div");

async function render(ui: ReactElement) {
  if (!root) {
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root!.render(ui); });
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container.remove();
});

describe("BotControlPlaneTabs shell layout (R01-03, R01-04, R01-10)", () => {
  it("keeps the onboarding guide collapsed by default without a raw device.guide eyebrow and expands on toggle click", async () => {
    await render(<BotControlPlaneEndpointsTab companyId="company-1" />);

    const rootEl = container.querySelector('[data-testid="bot-control-plane-endpoints"]')!;
    expect(rootEl).toBeTruthy();
    expect(container.querySelector('[aria-labelledby="bot-control-plane-device-guide"]')).toBeNull();
    expect(container.querySelector("p.uppercase")).toBeNull();

    const details = container.querySelector<HTMLDetailsElement>('[data-testid="endpoint-onboarding-guide"]')!;
    const summary = details.querySelector("summary")!;
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);
    expect(summary.textContent).toContain("처음 연결하시나요? 연결 순서 보기");
    expect(summary.textContent).not.toContain("device.guide");

    await act(async () => { summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    expect(details.open).toBe(true);

    await act(async () => { summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    expect(details.open).toBe(false);

    const embedded = container.querySelector('[data-testid="mock-personal-endpoints"]')!;
    expect(embedded.getAttribute("data-company")).toBe("company-1");
    expect(embedded.getAttribute("data-embedded")).toBe("true");
  });

  it("renders external channels and voice realtime card in a single unbordered container without card-in-card nesting", async () => {
    await render(<BotControlPlaneExternalChannelsTab companyId="company-7" />);

    const wrapper = container.querySelector('[data-testid="bot-control-plane-external-channels"]')!;
    expect(wrapper).toBeTruthy();
    expect(wrapper.className).toContain("max-w-5xl");
    expect(wrapper.className).not.toMatch(/\bborder\b|\bbg-card\b|\bshadow-sm\b|\brounded-xl\b/);

    const channel = container.querySelector('[data-testid="mock-channel-config"]')!;
    expect(channel.getAttribute("data-company")).toBe("company-7");
    expect(channel.getAttribute("data-embedded")).toBe("true");

    const voice = container.querySelector('[data-testid="voice-realtime-config-card"]')!;
    expect(voice.getAttribute("data-company")).toBe("company-7");
  });
});
