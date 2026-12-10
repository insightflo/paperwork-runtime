/** @vitest-environment jsdom */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { voiceRealtimeApi, type CreateVoiceSessionResult, type VoiceSessionRecord } from "../api/voiceRealtime";
import {
  createBrowserVoiceRoomTransport,
  VOICE_FALLBACK_STATUS_MESSAGE,
  type VoiceRoomTransport,
  type VoiceTransportState,
} from "../lib/voice-room-transport";
import { VoiceCallDrawer } from "./VoiceCallDrawer";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const RAW_JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.secretSignatureToken";
const SESSION: VoiceSessionRecord = {
  id: "vs-1", companyId: "company-1", channelId: "ch-1", threadId: "th-1", agentId: "agent-1",
  initiatedByUserId: "user-1", roomName: "pw-voice-company1-abc123", model: "gpt-realtime",
  status: "active", startedAt: "2026-12-11T00:00:00.000Z", endedAt: null, durationSec: 0,
  inputAudioTokens: 0, outputAudioTokens: 0, inputTextTokens: 0, outputTextTokens: 0,
  costCents: 0, summaryMessageId: null, costEventId: null, metadata: {},
  createdAt: "2026-12-11T00:00:00.000Z", updatedAt: "2026-12-11T00:00:00.000Z",
};
const CREATED: CreateVoiceSessionResult = { session: SESSION, roomUrl: "wss://livekit.example.com", participantToken: RAW_JWT };

let root: Root | null = null;
const container = document.createElement("div");

async function renderDrawer(ui: ReactElement) {
  if (!root) { document.body.appendChild(container); root = createRoot(container); }
  await act(async () => { root!.render(ui); });
}

function makeMockTransport(): VoiceRoomTransport {
  let listener: ((state: VoiceTransportState) => void) | null = null;
  return {
    connect: vi.fn(async () => { listener?.({ phase: "connected", muted: false, message: "실시간 음성 통화에 연결되었습니다." }); }),
    setMuted: vi.fn(async (muted: boolean) => { listener?.({ phase: "connected", muted, message: "실시간 음성 통화에 연결되었습니다." }); }),
    disconnect: vi.fn(async () => { listener?.({ phase: "disconnected", muted: false, message: "통화가 종료되었습니다." }); }),
    onStateChange: vi.fn((cb: (state: VoiceTransportState) => void) => { listener = cb; return () => { listener = null; }; }),
  };
}

async function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("VoiceCallDrawer", () => {
  it("starts a session, connects mock transport, and never renders raw JWT token in DOM", async () => {
    const createSpy = vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    const transport = makeMockTransport();

    await renderDrawer(
      <VoiceCallDrawer open onOpenChange={vi.fn()} companyId="company-1" channelId="ch-1" threadId="th-1" agentId="agent-1" threadTitle="출시 체크리스트" transport={transport} />,
    );
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });

    expect(createSpy).toHaveBeenCalledWith("company-1", { channelId: "ch-1", threadId: "th-1", agentId: "agent-1" });
    expect(transport.connect).toHaveBeenCalledWith({ roomUrl: "wss://livekit.example.com", token: RAW_JWT });
    expect(container.querySelector('[data-testid="voice-call-room-badge"]')?.textContent).toContain(SESSION.roomName);
    expect(container.querySelector('[data-testid="voice-call-timer"]')?.textContent).toBe("00:00");
    expect(container.innerHTML).not.toContain(RAW_JWT);
    expect(container.textContent).not.toContain("secretSignatureToken");
  });

  it("toggles mute state via transport.setMuted and updates aria-pressed", async () => {
    vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    const transport = makeMockTransport();

    await renderDrawer(
      <VoiceCallDrawer open onOpenChange={vi.fn()} companyId="company-1" channelId="ch-1" threadId="th-1" transport={transport} />,
    );
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });

    const muteBtn = container.querySelector<HTMLButtonElement>('[data-testid="voice-call-mute"]')!;
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => { muteBtn.click(); });
    expect(transport.setMuted).toHaveBeenLastCalledWith(true);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { muteBtn.click(); });
    expect(transport.setMuted).toHaveBeenLastCalledWith(false);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("ends call with duration and summary, disconnects transport, and triggers onSessionCompleted", async () => {
    vi.useFakeTimers();
    vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    const completeSpy = vi.spyOn(voiceRealtimeApi, "completeSession").mockResolvedValue({
      session: { ...SESSION, status: "completed", durationSec: 5 },
      alreadyFinalized: false, summaryMessageId: "msg-1", costEventId: null,
    });
    const onSessionCompleted = vi.fn();
    const onOpenChange = vi.fn();
    const transport = createBrowserVoiceRoomTransport();

    await renderDrawer(
      <VoiceCallDrawer open onOpenChange={onOpenChange} companyId="company-1" channelId="ch-1" threadId="th-1" onSessionCompleted={onSessionCompleted} transport={transport} />,
    );
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    expect(container.querySelector('[data-testid="voice-call-status"]')?.textContent).toBe(VOICE_FALLBACK_STATUS_MESSAGE);

    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(container.querySelector('[data-testid="voice-call-timer"]')?.textContent).toBe("00:05");

    await setTextareaValue(container.querySelector<HTMLTextAreaElement>('[data-testid="voice-call-summary"]')!, "출시 체크리스트 확인 완료");
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-end"]')!.click(); });

    expect(completeSpy).toHaveBeenCalledWith("company-1", "vs-1", {
      status: "completed", durationSec: 5, summaryMarkdown: "출시 체크리스트 확인 완료",
    });
    expect(onSessionCompleted).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("renders CTA link to /bots?tab=external-channels when voice realtime is unconfigured", async () => {
    vi.spyOn(voiceRealtimeApi, "createSession").mockRejectedValue(
      new ApiError("Voice realtime is not enabled or configured", 400, { error: "Voice realtime is not enabled or configured" }),
    );

    await renderDrawer(
      <VoiceCallDrawer open onOpenChange={vi.fn()} companyId="company-1" channelId="ch-1" threadId="th-1" transport={makeMockTransport()} />,
    );
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });

    const notice = container.querySelector('[data-testid="voice-call-unconfigured"]');
    expect(notice).toBeTruthy();
    expect(notice?.textContent).toContain("외부 채널 설정에서 LiveKit · OpenAI Realtime 키를 먼저 입력해 주세요");
    expect(container.querySelector<HTMLAnchorElement>('[data-testid="voice-call-config-cta"]')?.getAttribute("href")).toBe("/bots?tab=external-channels");
  });

  it("cancels active session, disconnects transport, and notifies onSessionCompleted when closed via Escape", async () => {
    vi.useFakeTimers();
    vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    const completeSpy = vi.spyOn(voiceRealtimeApi, "completeSession").mockResolvedValue({
      session: { ...SESSION, status: "cancelled", durationSec: 3 },
      alreadyFinalized: false, summaryMessageId: null, costEventId: null,
    });
    const onSessionCompleted = vi.fn();
    const onOpenChange = vi.fn();
    const transport = makeMockTransport();

    await renderDrawer(
      <VoiceCallDrawer open onOpenChange={onOpenChange} companyId="company-1" channelId="ch-1" threadId="th-1" onSessionCompleted={onSessionCompleted} transport={transport} />,
    );
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    await act(async () => { vi.advanceTimersByTime(3_000); });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(transport.disconnect).toHaveBeenCalledTimes(1);
    expect(completeSpy).toHaveBeenCalledWith("company-1", "vs-1", { status: "cancelled", durationSec: 3 });
    expect(onSessionCompleted).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("marks session failed and renders role=alert when transport.connect throws after createSession", async () => {
    vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    const completeSpy = vi.spyOn(voiceRealtimeApi, "completeSession").mockResolvedValue({
      session: { ...SESSION, status: "failed", durationSec: 0 },
      alreadyFinalized: false, summaryMessageId: null, costEventId: null,
    });
    const transport = makeMockTransport();
    (transport.connect as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("LiveKit room unreachable"));

    await renderDrawer(
      <VoiceCallDrawer open onOpenChange={vi.fn()} companyId="company-1" channelId="ch-1" threadId="th-1" transport={transport} />,
    );
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });

    expect(completeSpy).toHaveBeenCalledWith("company-1", "vs-1", { status: "failed", durationSec: 0 });
    expect(transport.disconnect).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="voice-call-unconfigured"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("LiveKit room unreachable");
  });

  it("renders standard role=alert instead of unconfigured CTA on unrelated HTTP 400 validation errors", async () => {
    vi.spyOn(voiceRealtimeApi, "createSession").mockRejectedValue(new ApiError("Invalid agentId", 400, null));

    await renderDrawer(
      <VoiceCallDrawer open onOpenChange={vi.fn()} companyId="company-1" channelId="ch-1" threadId="th-1" transport={makeMockTransport()} />,
    );
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });

    expect(container.querySelector('[data-testid="voice-call-unconfigured"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Invalid agentId");
  });

  it("does not steal focus back to Close button when busy or session state updates", async () => {
    vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    vi.spyOn(voiceRealtimeApi, "completeSession").mockResolvedValue({
      session: { ...SESSION, status: "cancelled", durationSec: 0 },
      alreadyFinalized: false, summaryMessageId: null, costEventId: null,
    });
    const transport = makeMockTransport();

    await renderDrawer(
      <VoiceCallDrawer open onOpenChange={vi.fn()} companyId="company-1" channelId="ch-1" threadId="th-1" transport={transport} />,
    );
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="음성 통화 창 닫기"]')!;
    expect(document.activeElement).toBe(closeBtn);

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    const muteBtn = container.querySelector<HTMLButtonElement>('[data-testid="voice-call-mute"]')!;
    muteBtn.focus();
    expect(document.activeElement).toBe(muteBtn);

    await act(async () => { muteBtn.click(); });
    expect(document.activeElement).toBe(muteBtn);
    expect(document.activeElement).not.toBe(closeBtn);
  });
});
