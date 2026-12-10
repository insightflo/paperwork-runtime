/** @vitest-environment jsdom */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { voiceRealtimeApi, type VoiceRealtimeConfigView } from "../api/voiceRealtime";
import { VoiceRealtimeConfigCard } from "./VoiceRealtimeConfigCard";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const CONFIGURED_VIEW: VoiceRealtimeConfigView = {
  configured: true,
  enabled: true,
  livekitUrl: "wss://livekit.example.com",
  defaultModel: "gpt-realtime",
  hasLivekitApiKey: true,
  hasLivekitApiSecret: true,
  hasOpenaiApiKey: true,
  readyForCalls: true,
  updatedAt: "2026-12-10T00:00:00.000Z",
};

let root: Root | null = null;
const container = document.createElement("div");

async function renderCard(ui: ReactElement) {
  if (!root) {
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root!.render(ui); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function inputByLabel(labelText: string): HTMLInputElement {
  const label = [...container.querySelectorAll("label")].find((el) => el.textContent?.trim() === labelText);
  expect(label, `label "${labelText}" exists`).toBeTruthy();
  const id = label!.getAttribute("for");
  const input = id ? ([...container.querySelectorAll<HTMLInputElement>("input")].find((el) => el.id === id) ?? null) : null;
  expect(input, `input for "${labelText}" exists`).toBeTruthy();
  return input!;
}

function buttonByText(label: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes(label));
  expect(btn, `button "${label}" exists`).toBeTruthy();
  return btn!;
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container.remove();
  vi.restoreAllMocks();
});

describe("VoiceRealtimeConfigCard", () => {
  it("displays stored-key badges and status without raw secrets in DOM", async () => {
    vi.spyOn(voiceRealtimeApi, "getConfig").mockResolvedValue(CONFIGURED_VIEW);
    await renderCard(<VoiceRealtimeConfigCard companyId="company-1" />);

    expect(container.textContent).toContain("음성 통화 (LiveKit + OpenAI Realtime)");
    expect(container.textContent).toContain("활성");
    expect(container.textContent).toContain("준비 완료");
    expect(container.textContent).toContain("LiveKit API Key 저장됨");
    expect(container.textContent).toContain("LiveKit API Secret 저장됨");
    expect(container.textContent).toContain("OpenAI Realtime API Key 저장됨");
    expect(inputByLabel("LiveKit API Key").placeholder).toBe("저장된 키 유지 (변경 시에만 입력)");
    expect(inputByLabel("LiveKit API Key").type).toBe("password");
    expect(inputByLabel("LiveKit API Key").autocomplete).toBe("new-password");
    expect(container.innerHTML).not.toMatch(/sk-proj-|API_SECRET_RAW/);
  });

  it("omits blank secret fields on save so stored encrypted secrets are preserved", async () => {
    vi.spyOn(voiceRealtimeApi, "getConfig").mockResolvedValue(CONFIGURED_VIEW);
    const upsertSpy = vi.spyOn(voiceRealtimeApi, "upsertConfig").mockResolvedValue({
      ...CONFIGURED_VIEW,
      defaultModel: "gpt-realtime-mini",
    });
    await renderCard(<VoiceRealtimeConfigCard companyId="company-1" />);

    await setInputValue(inputByLabel("Default Realtime Model"), "gpt-realtime-mini");
    const form = container.querySelector("form")!;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

    expect(upsertSpy).toHaveBeenCalledWith("company-1", {
      enabled: true,
      livekitUrl: "wss://livekit.example.com",
      defaultModel: "gpt-realtime-mini",
    });
    const sent = upsertSpy.mock.calls[0]![1];
    expect(sent).not.toHaveProperty("livekitApiKey");
    expect(sent).not.toHaveProperty("livekitApiSecret");
    expect(sent).not.toHaveProperty("openaiApiKey");
  });

  it("sends newly typed secrets on save and clears all 3 password inputs immediately", async () => {
    vi.spyOn(voiceRealtimeApi, "getConfig").mockResolvedValue({
      ...CONFIGURED_VIEW,
      configured: false,
      enabled: false,
      livekitUrl: null,
      hasLivekitApiKey: false,
      hasLivekitApiSecret: false,
      hasOpenaiApiKey: false,
      readyForCalls: false,
    });
    const upsertSpy = vi.spyOn(voiceRealtimeApi, "upsertConfig").mockResolvedValue(CONFIGURED_VIEW);
    await renderCard(<VoiceRealtimeConfigCard companyId="company-1" />);

    const lkKey = inputByLabel("LiveKit API Key");
    const lkSecret = inputByLabel("LiveKit API Secret");
    const oaKey = inputByLabel("OpenAI Realtime API Key");
    await setInputValue(inputByLabel("LiveKit Server URL"), "wss://livekit.example.com");
    await setInputValue(lkKey, "API_KEY_ONCE_1");
    await setInputValue(lkSecret, "API_SECRET_ONCE_2");
    await setInputValue(oaKey, "sk-realtime-once-3");

    const form = container.querySelector("form")!;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

    expect(upsertSpy).toHaveBeenCalledWith("company-1", expect.objectContaining({
      livekitUrl: "wss://livekit.example.com",
      livekitApiKey: "API_KEY_ONCE_1",
      livekitApiSecret: "API_SECRET_ONCE_2",
      openaiApiKey: "sk-realtime-once-3",
    }));
    expect(lkKey.value).toBe("");
    expect(lkSecret.value).toBe("");
    expect(oaKey.value).toBe("");
    expect(container.innerHTML).not.toContain("API_KEY_ONCE_1");
    expect(container.innerHTML).not.toContain("API_SECRET_ONCE_2");
    expect(container.innerHTML).not.toContain("sk-realtime-once-3");
  });

  it("displays tokenMintOk status when clicking 연결 설정 테스트 and supports inline delete confirm", async () => {
    vi.spyOn(voiceRealtimeApi, "getConfig").mockResolvedValue(CONFIGURED_VIEW);
    const testSpy = vi.spyOn(voiceRealtimeApi, "testConfig").mockResolvedValue({
      ok: true,
      livekitUrlValid: true,
      hasAllCredentials: true,
      tokenMintOk: true,
    });
    const deleteSpy = vi.spyOn(voiceRealtimeApi, "deleteConfig").mockResolvedValue({ deleted: true });
    await renderCard(<VoiceRealtimeConfigCard companyId="company-1" />);

    await act(async () => { buttonByText("연결 설정 테스트").click(); });
    expect(testSpy).toHaveBeenCalledWith("company-1");
    const resultBox = container.querySelector('[data-testid="voice-realtime-test-result"]')!;
    expect(resultBox.textContent).toContain("테스트 통과");
    expect(resultBox.textContent).toContain("tokenMintOk");

    await act(async () => { buttonByText("설정 삭제").click(); });
    await act(async () => { buttonByText("삭제 확인").click(); });
    expect(deleteSpy).toHaveBeenCalledWith("company-1");
    expect(container.textContent).toContain("키 미설정");
  });

  it("renders a read-only admin-only notice gracefully on 403", async () => {
    vi.spyOn(voiceRealtimeApi, "getConfig").mockRejectedValue(new ApiError("Forbidden", 403, { error: "Forbidden" }));
    await renderCard(<VoiceRealtimeConfigCard companyId="company-1" />);

    const notice = container.querySelector('[data-testid="voice-realtime-admin-only"]');
    expect(notice).toBeTruthy();
    expect(notice!.textContent).toContain("관리자");
    expect(container.querySelector("form")).toBeNull();
  });
});
