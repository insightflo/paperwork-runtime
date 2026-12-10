// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelConfig } from "./ChannelConfig";
import { channelApi, type ChannelConfig as ChannelConfigShape } from "../api/channel";
import { secretsApi } from "../api/secrets";
import { queryKeys } from "../lib/queryKeys";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const COMPANY_ID = "company-1";
const CONFIG: ChannelConfigShape = {
  id: "channel-config-1",
  companyId: COMPANY_ID,
  kind: "telegram",
  botUsername: "paperbot",
  botTokenSecretId: "secret-1",
  enabled: true,
  createdAt: "2026-01-01T00:00:00Z",
};

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: COMPANY_ID, canWrite: true, currentRole: "admin" }),
}));
vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));
vi.mock("../api/channel", () => ({
  channelApi: {
    getConfig: vi.fn(),
    updateConfig: vi.fn(),
    deleteConfig: vi.fn(),
    test: vi.fn(),
  },
}));
vi.mock("../api/secrets", () => ({
  secretsApi: { list: vi.fn(), create: vi.fn(), rotate: vi.fn() },
}));
vi.mock("../components/PageSkeleton", () => ({ PageSkeleton: () => <div data-testid="skeleton" /> }));
vi.mock("../components/EmptyState", () => ({
  EmptyState: ({ message }: { message: string; icon?: unknown }) => <div>{message}</div>,
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => <button {...props}>{children}</button>,
}));
vi.mock("@/components/ui/input", () => ({
  Input: (props: Record<string, unknown>) => <input {...props} />,
}));
vi.mock("@/components/ui/separator", () => ({ Separator: () => <hr /> }));

let root: Root | null = null;
let queryClient: QueryClient;
let invalidateSpy: ReturnType<typeof vi.fn>;
const container = document.createElement("div");

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function render() {
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  invalidateSpy = vi.spyOn(queryClient, "invalidateQueries") as unknown as ReturnType<typeof vi.fn>;
  await act(async () => {
    root!.render(<QueryClientProvider client={queryClient}><ChannelConfig /></QueryClientProvider>);
  });
  await flush();
  await flush();
}
async function click(element: Element | null) {
  expect(element, "click target exists").toBeTruthy();
  await act(async () => {
    element!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await flush();
  await flush();
}
function buttonByText(text: string) {
  return [...container.querySelectorAll("button")].find((button) => button.textContent?.includes(text)) ?? null;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(channelApi.getConfig).mockResolvedValue({ ...CONFIG });
  vi.mocked(channelApi.updateConfig).mockResolvedValue({ ...CONFIG, enabled: false });
  vi.mocked(channelApi.deleteConfig).mockResolvedValue({ deleted: true, liveDisconnected: true });
  vi.mocked(channelApi.test).mockResolvedValue({ ok: true, botUsername: "paperbot" });
  vi.mocked(secretsApi.list).mockResolvedValue([]);
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  container.remove();
});

describe("ChannelConfig Telegram connection controls", () => {
  it("toggles enabled state with stored identifiers and invalidates the canonical config query", async () => {
    await render();
    const toggle = container.querySelector('[role="switch"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("true");

    await click(toggle);

    expect(channelApi.updateConfig).toHaveBeenCalledWith(COMPANY_ID, {
      botUsername: CONFIG.botUsername,
      botTokenSecretId: CONFIG.botTokenSecretId,
      enabled: false,
    });
    const payload = vi.mocked(channelApi.updateConfig).mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("botToken");
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.channel.config(COMPANY_ID) });
  });

  it("shows inline confirmation without deleting on the first Disconnect click", async () => {
    await render();
    await click(buttonByText("Disconnect"));

    expect(container.querySelector('[aria-label="Confirm Telegram disconnect"]')).not.toBeNull();
    expect(buttonByText("Cancel")).not.toBeNull();
    expect(buttonByText("Confirm Disconnect")).not.toBeNull();
    expect(channelApi.deleteConfig).not.toHaveBeenCalled();
  });

  it("cancels inline confirmation without deleting", async () => {
    await render();
    await click(buttonByText("Disconnect"));
    await click(buttonByText("Cancel"));

    expect(container.querySelector('[aria-label="Confirm Telegram disconnect"]')).toBeNull();
    expect(channelApi.deleteConfig).not.toHaveBeenCalled();
  });

  it("deletes exactly once after Disconnect then Confirm Disconnect", async () => {
    await render();
    await click(buttonByText("Disconnect"));
    await click(buttonByText("Confirm Disconnect"));

    expect(channelApi.deleteConfig).toHaveBeenCalledTimes(1);
    expect(channelApi.deleteConfig).toHaveBeenCalledWith(COMPANY_ID);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.channel.config(COMPANY_ID) });
  });

  it("surfaces mutation failure in an alert region", async () => {
    vi.mocked(channelApi.deleteConfig).mockRejectedValueOnce(new Error("disconnect failed"));
    await render();
    await click(buttonByText("Disconnect"));
    await click(buttonByText("Confirm Disconnect"));

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("disconnect failed");
  });

  it("renders external IM adapter overview with live Telegram status and honest planned badges", async () => {
    await render();
    const strip = container.querySelector('[data-testid="external-im-adapters"]');
    expect(strip).not.toBeNull();
    expect(strip?.textContent).toContain("Telegram");
    expect(strip?.textContent).toContain("활성");
    for (const planned of ["Slack", "Discord", "KakaoTalk"]) {
      expect(strip?.textContent).toContain(planned);
    }
    expect(strip?.textContent?.match(/준비 중/g)?.length).toBe(3);
    expect(strip?.querySelectorAll("input, button, [role='switch']").length).toBe(0);
  });

  it("updates connection test badge and confirms masked token without exposing raw secret in DOM", async () => {
    vi.mocked(secretsApi.list).mockResolvedValueOnce([
      { id: "secret-1", name: "telegram_bot_token" } as never,
    ]);
    await render();

    const tokenInput = container.querySelector<HTMLInputElement>("#channel-bot-token");
    expect(tokenInput?.type).toBe("password");
    expect(tokenInput?.value).toBe("");
    const maskedBox = container.querySelector('[data-testid="telegram-token-masked"]');
    expect(maskedBox?.textContent).toContain("telegram_bot_token");
    expect(maskedBox?.textContent).toContain("원본 미노출");

    const badge = container.querySelector('[data-testid="telegram-connection-badge"]');
    expect(badge?.textContent).toBe("Not tested");
    await click(buttonByText("Test Connection"));
    expect(channelApi.test).toHaveBeenCalledWith(COMPANY_ID);
    expect(container.querySelector('[data-testid="telegram-connection-badge"]')?.textContent).toBe("Connected");
  });

  it("enforces Warm Paper token hygiene and <=420L line cap on ChannelConfig.tsx", () => {
    const src = readFileSync(resolve(import.meta.dirname, "./ChannelConfig.tsx"), "utf8");
    const lines = src.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
    expect(lines).toBeLessThanOrEqual(420);
    expect(src).not.toMatch(/\bslate-\d+/);
    expect(src).not.toMatch(/\bcyan-\d+/);
    expect(src).not.toMatch(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
    expect(src).not.toMatch(new RegExp(`\\bh-${"screen"}\\b`));
  });
});
