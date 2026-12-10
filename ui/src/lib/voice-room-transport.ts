export type VoiceTransportPhase =
  | "idle"
  | "connecting"
  | "connected"
  | "ready_fallback"
  | "disconnected"
  | "error";

export interface VoiceTransportState {
  phase: VoiceTransportPhase;
  muted: boolean;
  message: string;
}

export interface VoiceTransportConnectInput {
  roomUrl: string;
  token: string;
}

export interface VoiceRoomTransport {
  connect(input: VoiceTransportConnectInput): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  disconnect(): Promise<void>;
  onStateChange(cb: (state: VoiceTransportState) => void): () => void;
}

interface LiveKitRoomLike {
  connect(url: string, token: string): Promise<void>;
  disconnect(): Promise<void> | void;
  localParticipant?: { setMicrophoneEnabled?: (enabled: boolean) => Promise<unknown> | unknown };
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

interface LiveKitModuleLike {
  Room: new () => LiveKitRoomLike;
}

type LiveKitRuntimeHost = typeof globalThis & {
  LivekitClient?: LiveKitModuleLike;
  livekitClient?: LiveKitModuleLike;
  __PAPERWORK_LIVEKIT_CLIENT__?: LiveKitModuleLike;
  __PAPERWORK_LOAD_LIVEKIT__?: () => Promise<LiveKitModuleLike | null>;
};

export const VOICE_FALLBACK_STATUS_MESSAGE =
  "LiveKit 브라우저 연결 준비 완료 — 세션 토큰 발급됨 (실시간 WebRTC 워커 연결 대기)";

const isLiveKitModule = (value: unknown): value is LiveKitModuleLike =>
  typeof value === "object" && value !== null && typeof (value as { Room?: unknown }).Room === "function";

async function resolveRuntimeLiveKit(): Promise<LiveKitModuleLike | null> {
  const host = globalThis as LiveKitRuntimeHost;
  const direct = host.__PAPERWORK_LIVEKIT_CLIENT__ ?? host.LivekitClient ?? host.livekitClient;
  if (isLiveKitModule(direct)) return direct;
  if (typeof host.__PAPERWORK_LOAD_LIVEKIT__ === "function") {
    try {
      const loaded = await host.__PAPERWORK_LOAD_LIVEKIT__();
      if (isLiveKitModule(loaded)) return loaded;
    } catch {
      return null;
    }
  }
  return null;
}

export function createBrowserVoiceRoomTransport(): VoiceRoomTransport {
  let state: VoiceTransportState = { phase: "idle", muted: false, message: "" };
  let activeRoom: LiveKitRoomLike | null = null;
  let disconnectListener: (() => void) | null = null;
  const listeners = new Set<(next: VoiceTransportState) => void>();

  const emit = (next: VoiceTransportState) => {
    state = next;
    for (const cb of listeners) cb(state);
  };

  return {
    async connect({ roomUrl, token }) {
      if (!roomUrl.trim() || !token.trim()) {
        const message = "음성 방 연결 정보가 올바르지 않습니다.";
        emit({ phase: "error", muted: false, message });
        throw new Error(message);
      }
      emit({ phase: "connecting", muted: false, message: "음성 방에 연결하는 중..." });
      const livekit = await resolveRuntimeLiveKit();
      if (!livekit) {
        emit({ phase: "ready_fallback", muted: false, message: VOICE_FALLBACK_STATUS_MESSAGE });
        return;
      }
      const room = new livekit.Room();
      try {
        await room.connect(roomUrl, token);
        await room.localParticipant?.setMicrophoneEnabled?.(true);
      } catch {
        const message = "실시간 음성 방 연결에 실패했습니다.";
        emit({ phase: "error", muted: false, message });
        throw new Error(message);
      }
      disconnectListener = () => {
        activeRoom = null;
        emit({ phase: "disconnected", muted: false, message: "음성 방 연결이 종료되었습니다." });
      };
      room.on?.("disconnected", disconnectListener);
      activeRoom = room;
      emit({ phase: "connected", muted: false, message: "실시간 음성 통화에 연결되었습니다." });
    },

    async setMuted(muted) {
      await activeRoom?.localParticipant?.setMicrophoneEnabled?.(!muted);
      emit({ ...state, muted });
    },

    async disconnect() {
      const room = activeRoom;
      activeRoom = null;
      if (room) {
        if (disconnectListener) room.off?.("disconnected", disconnectListener);
        disconnectListener = null;
        await room.disconnect();
      }
      emit({ phase: "disconnected", muted: false, message: "통화가 종료되었습니다." });
    },

    onStateChange(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
}
