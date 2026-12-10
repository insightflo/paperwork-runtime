// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { CompanySecret } from "@paperwork/shared";
import { endpointBotsApi, type EndpointWakeWebhookConfig } from "../api/endpointBots";
import { secretsApi } from "../api/secrets";
import { EndpointWakeWebhookPanel } from "./EndpointWakeWebhookPanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "abcdef12-2222-4222-8222-222222222222";
const EXPECTED_SECRET_NAME = "endpoint_wake_secret_abcdef12";

function makeSecret(id: string, name: string): CompanySecret {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id, companyId: COMPANY_ID, name, provider: "local_encrypted", externalRef: null,
    latestVersion: 1, description: null, createdByAgentId: null, createdByUserId: null,
    createdAt: now, updatedAt: now,
  };
}

let host: HTMLDivElement;
let root: Root;
let getMock: MockInstance<typeof endpointBotsApi.getWakeWebhook>;
let upsertMock: MockInstance<typeof endpointBotsApi.upsertWakeWebhook>;
let deleteMock: MockInstance<typeof endpointBotsApi.deleteWakeWebhook>;
let triggerMock: MockInstance<typeof endpointBotsApi.triggerWake>;
let listSecretsMock: MockInstance<typeof secretsApi.list>;
let createSecretMock: MockInstance<typeof secretsApi.create>;
let rotateSecretMock: MockInstance<typeof secretsApi.rotate>;

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function mountPanel() {
  await act(async () => {
    root.render(<EndpointWakeWebhookPanel companyId={COMPANY_ID} deviceId={DEVICE_ID} deviceName="작업용 Mac" />);
  });
  await flush();
}
function setInput(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
const buttonByText = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === text);

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  getMock = vi.spyOn(endpointBotsApi, "getWakeWebhook");
  upsertMock = vi.spyOn(endpointBotsApi, "upsertWakeWebhook");
  deleteMock = vi.spyOn(endpointBotsApi, "deleteWakeWebhook");
  triggerMock = vi.spyOn(endpointBotsApi, "triggerWake");
  listSecretsMock = vi.spyOn(secretsApi, "list");
  createSecretMock = vi.spyOn(secretsApi, "create");
  rotateSecretMock = vi.spyOn(secretsApi, "rotate");
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
});

describe("EndpointWakeWebhookPanel", () => {
  it("loads and displays masked hasSecret badge and lastTriggeredAtMs without leaking raw secrets", async () => {
    const lastMs = Date.parse("2026-12-10T12:00:00.000Z");
    getMock.mockResolvedValue({
      configured: true, enabled: true, url: "https://wake.example.com/hook",
      secretId: "sec-1", hasSecret: true, cooldownSec: 600, lastTriggeredAtMs: lastMs,
    });
    listSecretsMock.mockResolvedValue([makeSecret("sec-1", EXPECTED_SECRET_NAME)]);

    await mountPanel();

    expect(getMock).toHaveBeenCalledWith(COMPANY_ID, DEVICE_ID);
    expect(listSecretsMock).toHaveBeenCalledWith(COMPANY_ID);
    expect(host.textContent).toContain("서명 시크릿 연결됨");
    expect(host.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-10T12:00:00.000Z");
    const secretInput = host.querySelector<HTMLInputElement>('input[aria-label="새 서명 시크릿 직접 입력"]')!;
    expect(secretInput.type).toBe("password");
    expect(secretInput.autocomplete).toBe("new-password");
    expect(secretInput.value).toBe("");
  });

  it("creates a new signing secret, saves wake webhook with secretId, and immediately clears password input", async () => {
    const rawSecret = "super-secret-hmac-value-never-show";
    getMock.mockResolvedValue({
      configured: false, enabled: false, url: null, secretId: null,
      hasSecret: false, cooldownSec: 300, lastTriggeredAtMs: null,
    });
    listSecretsMock.mockResolvedValue([]);
    createSecretMock.mockResolvedValue(makeSecret("sec-created", EXPECTED_SECRET_NAME));
    upsertMock.mockResolvedValue({
      configured: true, enabled: true, url: "https://wake.example.com/new",
      secretId: "sec-created", hasSecret: true, cooldownSec: 120, lastTriggeredAtMs: null,
    });

    await mountPanel();

    await act(async () => {
      host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
      setInput(host.querySelector<HTMLInputElement>('input[aria-label="Wake Webhook URL"]')!, "https://wake.example.com/new");
      setInput(host.querySelector<HTMLInputElement>('input[aria-label="Wake 쿨다운 초"]')!, "120");
      setInput(host.querySelector<HTMLInputElement>('input[aria-label="새 서명 시크릿 직접 입력"]')!, rawSecret);
    });
    await act(async () => { buttonByText("저장")!.click(); });
    await flush();

    expect(createSecretMock).toHaveBeenCalledWith(COMPANY_ID, expect.objectContaining({
      name: EXPECTED_SECRET_NAME, value: rawSecret,
    }));
    expect(rotateSecretMock).not.toHaveBeenCalled();
    expect(upsertMock).toHaveBeenCalledWith(COMPANY_ID, DEVICE_ID, {
      enabled: true, url: "https://wake.example.com/new", secretId: "sec-created", cooldownSec: 120,
    });
    const secretInput = host.querySelector<HTMLInputElement>('input[aria-label="새 서명 시크릿 직접 입력"]')!;
    expect(secretInput.value).toBe("");
    expect(host.innerHTML).not.toContain(rawSecret);
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toContain("저장되었습니다");
  });

  it("rotates existing signing secret when matching name already exists", async () => {
    const existing = makeSecret("sec-existing", EXPECTED_SECRET_NAME);
    getMock.mockResolvedValue({
      configured: true, enabled: true, url: "https://wake.example.com/hook",
      secretId: existing.id, hasSecret: true, cooldownSec: 300, lastTriggeredAtMs: null,
    });
    listSecretsMock.mockResolvedValue([existing]);
    rotateSecretMock.mockResolvedValue({ ...existing, latestVersion: 2 });
    upsertMock.mockResolvedValue({
      configured: true, enabled: true, url: "https://wake.example.com/hook",
      secretId: existing.id, hasSecret: true, cooldownSec: 300, lastTriggeredAtMs: null,
    });

    await mountPanel();

    await act(async () => {
      setInput(host.querySelector<HTMLInputElement>('input[aria-label="새 서명 시크릿 직접 입력"]')!, "rotated-secret-99");
    });
    await act(async () => { buttonByText("저장")!.click(); });
    await flush();

    expect(rotateSecretMock).toHaveBeenCalledWith("sec-existing", { value: "rotated-secret-99" });
    expect(createSecretMock).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="새 서명 시크릿 직접 입력"]')!.value).toBe("");
  });

  it("triggers test wake with force=true and renders triggered, cooldown, and ssrf_blocked feedback", async () => {
    const configured: EndpointWakeWebhookConfig = {
      configured: true, enabled: true, url: "https://wake.example.com/hook",
      secretId: null, hasSecret: false, cooldownSec: 300, lastTriggeredAtMs: null,
    };
    getMock.mockResolvedValue(configured);
    listSecretsMock.mockResolvedValue([]);
    triggerMock
      .mockResolvedValueOnce({ triggered: true, status: 202, reason: "ok" })
      .mockResolvedValueOnce({ triggered: false, reason: "cooldown" })
      .mockResolvedValueOnce({ triggered: false, reason: "ssrf_blocked" });

    await mountPanel();

    await act(async () => { buttonByText("테스트 깨우기")!.click(); });
    await flush();
    expect(triggerMock).toHaveBeenCalledWith(COMPANY_ID, DEVICE_ID, true);
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toContain("HTTP 202");

    await act(async () => { buttonByText("테스트 깨우기")!.click(); });
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("쿨다운");

    await act(async () => { buttonByText("테스트 깨우기")!.click(); });
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("SSRF");
  });

  it("requires inline confirmation before calling deleteWakeWebhook", async () => {
    getMock.mockResolvedValue({
      configured: true, enabled: true, url: "https://wake.example.com/hook",
      secretId: "sec-1", hasSecret: true, cooldownSec: 300, lastTriggeredAtMs: null,
    });
    listSecretsMock.mockResolvedValue([makeSecret("sec-1", EXPECTED_SECRET_NAME)]);
    deleteMock.mockResolvedValue({ deleted: true });

    await mountPanel();

    await act(async () => { buttonByText("삭제")!.click(); });
    expect(deleteMock).not.toHaveBeenCalled();
    expect(buttonByText("삭제 확인")).toBeTruthy();

    await act(async () => { buttonByText("삭제 확인")!.click(); });
    await flush();

    expect(deleteMock).toHaveBeenCalledWith(COMPANY_ID, DEVICE_ID);
    expect(host.textContent).not.toContain("서명 시크릿 연결됨");
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toContain("삭제되었습니다");
  });
});
