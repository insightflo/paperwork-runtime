import type { LiveEvent } from "@paperclipai/shared";

export const MAX_LIVE_EVENT_BUFFERED_AMOUNT_BYTES = 8 * 1024 * 1024;

const serializedByEvent = new WeakMap<LiveEvent, string>();

export function serializeLiveEventForBroadcast(event: LiveEvent): string {
  const cached = serializedByEvent.get(event);
  if (cached !== undefined) return cached;

  const serialized = JSON.stringify(event);
  serializedByEvent.set(event, serialized);
  return serialized;
}

export interface LiveEventSocket {
  readyState: number;
  bufferedAmount?: number;
  send(data: string): void;
  terminate(): void;
}

export function sendLiveEventToSocket(
  socket: LiveEventSocket,
  event: LiveEvent,
  openReadyState: number,
  maxBufferedAmountBytes = MAX_LIVE_EVENT_BUFFERED_AMOUNT_BYTES,
): "sent" | "not-open" | "terminated" {
  if (socket.readyState !== openReadyState) return "not-open";

  if ((socket.bufferedAmount ?? 0) > maxBufferedAmountBytes) {
    socket.terminate();
    return "terminated";
  }

  socket.send(serializeLiveEventForBroadcast(event));

  if ((socket.bufferedAmount ?? 0) > maxBufferedAmountBytes) {
    socket.terminate();
    return "terminated";
  }

  return "sent";
}
