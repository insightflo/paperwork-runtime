// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelDebugSandbox } from "./ChannelDebugSandbox";
import { channelApi } from "../api/channel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../api/channel", () => ({ channelApi: { test: vi.fn() } }));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => <button {...props}>{children}</button>,
}));

let root: Root | null = null;
const container = document.createElement("div");

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function renderSandbox(props?: Partial<Parameters<typeof ChannelDebugSandbox>[0]>) {
  document.body.appendChild(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={queryClient}>
        <ChannelDebugSandbox companyId="company-1" isConfigured canWrite configuredBotUsername="paperbot" enabled {...props} />
      </QueryClientProvider>,
    );
  });
  await flush();
}

async function clickTestButton() {
  const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("연결 확인"));
  expect(btn).toBeTruthy();
  await act(async () => { btn!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await flush();
  await flush();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(channelApi.test).mockResolvedValue({ ok: true, botUsername: "paperbot" });
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  container.remove();
});

describe("ChannelDebugSandbox", () => {
  it("runs live connection verification and displays Korean status and latency", async () => {
    const onStatusChange = vi.fn();
    await renderSandbox({ onStatusChange });
    expect(container.querySelector('[data-testid="telegram-connection-badge"]')?.textContent).toBe("미검증");

    await clickTestButton();
    expect(channelApi.test).toHaveBeenCalledWith("company-1");
    expect(container.querySelector('[data-testid="telegram-connection-badge"]')?.textContent).toBe("연결됨");
    expect(container.textContent).toContain("@paperbot");
    expect(container.textContent).toMatch(/\d+ms/);
    expect(onStatusChange).toHaveBeenCalledWith("connected", "paperbot");
  });

  it("shows recovery guidance on error and redacts any raw bot token from output", async () => {
    const rawToken = "123456789:AAFakeSecretTokenValue_99999";
    vi.mocked(channelApi.test).mockResolvedValueOnce({ ok: false, error: `401 Unauthorized for bot ${rawToken}` });
    await renderSandbox();
    await clickTestButton();

    const alert = container.querySelector('[data-testid="channel-debug-recovery"]');
    expect(alert?.textContent).toContain("[보안상 가려짐]");
    expect(alert?.textContent).not.toContain(rawToken);
    expect(alert?.textContent).toContain("@BotFather");
    expect(container.querySelector('[data-testid="telegram-connection-badge"]')?.textContent).toBe("연결 실패");
  });

  it("renders planned channels inside a collapsed disclosure with zero fake controls", async () => {
    await renderSandbox({ isConfigured: false });
    const details = container.querySelector<HTMLDetailsElement>('[data-testid="planned-channels-disclosure"]');
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    for (const label of ["Slack", "Discord", "KakaoTalk", "연동 준비 중"]) {
      expect(details?.textContent).toContain(label);
    }
    expect(details?.querySelectorAll("input, button, [role='switch']").length).toBe(0);
    expect(container.querySelector("button")?.disabled).toBe(true);
  });

  it("enforces <=155L cap and Warm Paper token hygiene", () => {
    const src = readFileSync(resolve(import.meta.dirname, "./ChannelDebugSandbox.tsx"), "utf8");
    const lines = src.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
    expect(lines).toBeLessThanOrEqual(155);
    expect(src).not.toMatch(/\bslate-\d+|\bcyan-\d+|\bh-screen\b|(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
  });
});
