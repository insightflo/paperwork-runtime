/** @vitest-environment jsdom */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { voiceRealtimeApi, type CreateVoiceSessionResult, type VoiceSessionRecord } from "../api/voiceRealtime";
import { createBrowserVoiceRoomTransport, VOICE_FALLBACK_STATUS_MESSAGE, type VoiceRoomTransport, type VoiceTransportState } from "../lib/voice-room-transport";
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
  it("renders 24-bar waveform HUD, hides raw roomName and JWT, and defaults audio input safely", async () => {
    const createSpy = vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    const transport = makeMockTransport();

    await renderDrawer(
      <VoiceCallDrawer open onOpenChange={vi.fn()} companyId="company-1" channelId="ch-1" threadId="th-1" agentId="agent-1" threadTitle="출시 체크리스트" transport={transport} />,
    );
    expect(container.querySelectorAll('[data-testid="voice-waveform-bar"]').length).toBe(24);
    expect(container.querySelector('[data-testid="voice-waveform"]')?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector('[data-testid="voice-presence-badge"]')?.textContent).toBe("대기 중");
    expect(container.querySelector<HTMLSelectElement>('[data-testid="voice-audio-input-select"]')?.textContent).toContain("시스템 기본 마이크");

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    expect(createSpy).toHaveBeenCalledWith("company-1", { channelId: "ch-1", threadId: "th-1", agentId: "agent-1" });
    expect(transport.connect).toHaveBeenCalledWith({ roomUrl: "wss://livekit.example.com", token: RAW_JWT });
    expect(container.querySelector('[data-testid="voice-presence-badge"]')?.textContent).toBe("듣는 중");
    expect(container.querySelector('[data-testid="voice-call-model-chip"]')?.textContent).toBe("gpt-realtime");
    expect(container.querySelector('[data-testid="voice-call-timer"]')?.textContent).toBe("00:00");
    expect(container.querySelector('[data-testid="voice-transcript-dock"]')?.textContent).toContain("실시간 대화 기록");
    expect(container.querySelector("header")?.textContent).toContain("출시 체크리스트");
    expect(container.textContent).not.toContain(SESSION.roomName);
    expect(container.innerHTML).not.toContain(RAW_JWT);
    expect(container.textContent).not.toContain("secretSignatureToken");
  });

  it("toggles mute via transport.setMuted and logs user transcript turn with aria-pressed", async () => {
    vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    const transport = makeMockTransport();

    await renderDrawer(<VoiceCallDrawer open onOpenChange={vi.fn()} companyId="company-1" channelId="ch-1" threadId="th-1" transport={transport} />);
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });

    const muteBtn = container.querySelector<HTMLButtonElement>('[data-testid="voice-call-mute"]')!;
    expect(muteBtn.className).toContain("min-h-11");
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => { muteBtn.click(); });
    expect(transport.setMuted).toHaveBeenLastCalledWith(true);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-testid="voice-transcript-entry-user"]')?.textContent).toContain("음소거");
    await act(async () => { muteBtn.click(); });
    expect(transport.setMuted).toHaveBeenLastCalledWith(false);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("uses auto-summary cue with collapsible optional notes and completes call with summaryMarkdown", async () => {
    vi.useFakeTimers();
    vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    const completeSpy = vi.spyOn(voiceRealtimeApi, "completeSession").mockResolvedValue({
      session: { ...SESSION, status: "completed", durationSec: 5 }, alreadyFinalized: false, summaryMessageId: "msg-1", costEventId: null,
    });
    const onSessionCompleted = vi.fn();
    const onOpenChange = vi.fn();
    const transport = createBrowserVoiceRoomTransport();

    await renderDrawer(<VoiceCallDrawer open onOpenChange={onOpenChange} companyId="company-1" channelId="ch-1" threadId="th-1" onSessionCompleted={onSessionCompleted} transport={transport} />);
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    expect(container.querySelector('[data-testid="voice-call-status"]')?.textContent).toBe(VOICE_FALLBACK_STATUS_MESSAGE);
    expect(container.querySelector('[data-testid="voice-auto-summary-cue"]')?.textContent).toContain("자동 요약 저장 예정");
    const details = container.querySelector<HTMLDetailsElement>('[data-testid="voice-optional-notes"]')!;
    expect(details.open).toBe(false);

    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(container.querySelector('[data-testid="voice-call-timer"]')?.textContent).toBe("00:05");

    details.open = true;
    await setTextareaValue(container.querySelector<HTMLTextAreaElement>('[data-testid="voice-call-summary"]')!, "출시 체크리스트 확인 완료");
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-end"]')!.click(); });

    expect(completeSpy).toHaveBeenCalledWith("company-1", "vs-1", { status: "completed", durationSec: 5, summaryMarkdown: "출시 체크리스트 확인 완료" });
    expect(onSessionCompleted).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("prompts inline close confirm on active Escape/X and settles cancelled only after confirming", async () => {
    vi.useFakeTimers();
    vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValue(CREATED);
    const completeSpy = vi.spyOn(voiceRealtimeApi, "completeSession").mockResolvedValue({
      session: { ...SESSION, status: "cancelled", durationSec: 3 }, alreadyFinalized: false, summaryMessageId: null, costEventId: null,
    });
    const onSessionCompleted = vi.fn();
    const onOpenChange = vi.fn();
    const transport = makeMockTransport();

    await renderDrawer(<VoiceCallDrawer open onOpenChange={onOpenChange} companyId="company-1" channelId="ch-1" threadId="th-1" onSessionCompleted={onSessionCompleted} transport={transport} />);
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    await act(async () => { vi.advanceTimersByTime(3_000); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

    expect(container.querySelector('[data-testid="voice-close-confirm"]')?.textContent).toContain("통화가 진행 중입니다. 종료하고 기록할까요?");
    expect(completeSpy).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-close-confirm-continue"]')!.click(); });
    expect(container.querySelector('[data-testid="voice-close-confirm"]')).toBeNull();
    expect(completeSpy).not.toHaveBeenCalled();

    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="음성 통화 창 닫기"]')!.click(); });
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-close-confirm-end"]')!.click(); });

    expect(transport.disconnect).toHaveBeenCalledTimes(1);
    expect(completeSpy).toHaveBeenCalledWith("company-1", "vs-1", { status: "cancelled", durationSec: 3 });
    expect(onSessionCompleted).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("settles failed on connect throw, distinguishes unconfigured vs 400 alert, and avoids spurious refocus", async () => {
    const createSpy = vi.spyOn(voiceRealtimeApi, "createSession").mockResolvedValueOnce(CREATED);
    const completeSpy = vi.spyOn(voiceRealtimeApi, "completeSession").mockResolvedValue({
      session: { ...SESSION, status: "failed", durationSec: 0 }, alreadyFinalized: false, summaryMessageId: null, costEventId: null,
    });
    const transport = makeMockTransport();
    (transport.connect as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("LiveKit room unreachable"));

    await renderDrawer(<VoiceCallDrawer open onOpenChange={vi.fn()} companyId="company-1" channelId="ch-1" threadId="th-1" transport={transport} />);
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="음성 통화 창 닫기"]')!;
    expect(document.activeElement).toBe(closeBtn);

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    expect(completeSpy).toHaveBeenCalledWith("company-1", "vs-1", { status: "failed", durationSec: 0 });
    expect(transport.disconnect).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("LiveKit room unreachable");

    createSpy.mockRejectedValueOnce(new ApiError("Invalid agentId", 400, null));
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    expect(container.querySelector('[data-testid="voice-call-unconfigured"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Invalid agentId");

    createSpy.mockRejectedValueOnce(new ApiError("Voice realtime is not enabled or configured", 400, { code: "voice_realtime_not_configured" }));
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    expect(container.querySelector<HTMLAnchorElement>('[data-testid="voice-call-config-cta"]')?.getAttribute("href")).toBe("/bots?tab=external-channels");

    createSpy.mockResolvedValueOnce(CREATED);
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="voice-call-start"]')!.click(); });
    const muteBtn = container.querySelector<HTMLButtonElement>('[data-testid="voice-call-mute"]')!;
    muteBtn.focus();
    await act(async () => { muteBtn.click(); });
    expect(document.activeElement).toBe(muteBtn);
    expect(document.activeElement).not.toBe(closeBtn);
  });
});
