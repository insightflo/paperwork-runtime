// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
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
  channelApi: { getConfig: vi.fn(), updateConfig: vi.fn(), deleteConfig: vi.fn(), test: vi.fn() },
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
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function render(props?: { embedded?: boolean }) {
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  invalidateSpy = vi.spyOn(queryClient, "invalidateQueries") as unknown as ReturnType<typeof vi.fn>;
  await act(async () => {
    root!.render(<QueryClientProvider client={queryClient}><ChannelConfig {...props} /></QueryClientProvider>);
  });
  await flush();
  await flush();
}
async function click(element: Element | null) {
  expect(element, "click target exists").toBeTruthy();
  await act(async () => { element!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await flush();
  await flush();
}
async function setInput(selector: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(selector);
  expect(input, `input ${selector} exists`).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    input!.dispatchEvent(new Event("change", { bubbles: true }));
  });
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
  vi.mocked(secretsApi.create).mockResolvedValue({ id: "secret-auto-1", name: "telegram-bot-token" } as never);
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  container.remove();
});

describe("ChannelConfig Telegram onboarding, controls & debug sandbox", () => {
  it("toggles enabled state with stored identifiers and uses unified Korean copy", async () => {
    await render();
    expect(container.textContent).not.toContain("next runtime start");
    expect(container.textContent).toContain("다시 켜면 즉시 재개됩니다");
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

  it("handles inline Korean disconnect confirmation, cancel, delete, and alert errors", async () => {
    await render();
    await click(buttonByText("연결 해제"));
    expect(container.querySelector('[aria-label="텔레그램 연결 해제 확인"]')).not.toBeNull();
    expect(channelApi.deleteConfig).not.toHaveBeenCalled();

    await click(buttonByText("취소"));
    expect(container.querySelector('[aria-label="텔레그램 연결 해제 확인"]')).toBeNull();

    await click(buttonByText("연결 해제"));
    await click(buttonByText("연결 해제 확인"));
    expect(channelApi.deleteConfig).toHaveBeenCalledTimes(1);
    expect(channelApi.deleteConfig).toHaveBeenCalledWith(COMPANY_ID);

    vi.mocked(channelApi.deleteConfig).mockRejectedValueOnce(new Error("disconnect failed"));
    await click(buttonByText("연결 해제"));
    await click(buttonByText("연결 해제 확인"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("disconnect failed");
  });

  it("hides duplicate summary strip and aligns max-w-4xl when embedded", async () => {
    await render({ embedded: true });
    expect(container.querySelector('[aria-label="Channel summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="channel-config-root"]')?.className).toContain("max-w-4xl");
    expect(container.querySelector('[data-testid="telegram-header-status"]')?.textContent).toContain("@paperbot");
  });

  it("collapses custom secret name under 고급 설정 and auto-defaults to telegram-bot-token", async () => {
    vi.mocked(channelApi.getConfig).mockResolvedValueOnce(null);
    await render({ embedded: true });

    const adv = container.querySelector<HTMLDetailsElement>('[data-testid="telegram-advanced-settings"]');
    expect(adv).not.toBeNull();
    expect(adv?.open).toBe(false);

    await setInput("#channel-bot-token", "123456789:AATestTokenValue123456");
    await setInput("#channel-bot-username", "@newPaperBot");
    const form = container.querySelector("form")!;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();
    await flush();

    expect(secretsApi.create).toHaveBeenCalledWith(COMPANY_ID, {
      name: "telegram-bot-token",
      value: "123456789:AATestTokenValue123456",
      description: "Telegram bot token",
    });
    expect(channelApi.updateConfig).toHaveBeenCalledWith(COMPANY_ID, {
      botUsername: "newPaperBot",
      botTokenSecretId: "secret-auto-1",
    });
  });

  it("preserves write-only token masking and delegates connection test to ChannelDebugSandbox", async () => {
    vi.mocked(secretsApi.list).mockResolvedValueOnce([{ id: "secret-1", name: "telegram-bot-token" } as never]);
    await render();

    const tokenInput = container.querySelector<HTMLInputElement>("#channel-bot-token");
    expect(tokenInput?.type).toBe("password");
    expect(tokenInput?.value).toBe("");
    const maskedBox = container.querySelector('[data-testid="telegram-token-masked"]');
    expect(maskedBox?.textContent).toContain("저장된 봇 토큰 (원본 미노출)");
    expect(maskedBox?.textContent).toContain("telegram-bot-token");

    await click(buttonByText("연결 확인"));
    expect(channelApi.test).toHaveBeenCalledWith(COMPANY_ID);
    expect(container.querySelector('[data-testid="telegram-connection-badge"]')?.textContent).toBe("연결됨");
  });

  it("enforces Warm Paper token hygiene and strict line caps on ChannelConfig & TelegramConnectionActions", () => {
    const channelSrc = readFileSync(resolve(import.meta.dirname, "./ChannelConfig.tsx"), "utf8");
    const actionsSrc = readFileSync(resolve(import.meta.dirname, "../components/TelegramConnectionActions.tsx"), "utf8");
    const count = (s: string) => s.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
    expect(count(channelSrc)).toBeLessThanOrEqual(375);
    expect(count(actionsSrc)).toBeLessThanOrEqual(138);
    expect(actionsSrc).not.toContain("next runtime start");
    for (const src of [channelSrc, actionsSrc]) {
      expect(src).not.toMatch(/\bslate-\d+|\bcyan-\d+|\bh-screen\b|(?<![\w-])#[0-9a-fA-F]{3,8}\b/);
    }
  });
});
