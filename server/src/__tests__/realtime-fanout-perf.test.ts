import { describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@paperclipai/shared";
import {
  MAX_LIVE_EVENT_BUFFERED_AMOUNT_BYTES,
  sendLiveEventToSocket,
} from "../realtime/live-events-broadcast.js";

function liveEventFixture(): LiveEvent {
  return {
    id: 42,
    companyId: "company-1",
    type: "heartbeat.run.log",
    createdAt: "2026-01-02T03:04:05.000Z",
    payload: { runId: "run-1", chunk: "hello" },
  };
}

interface FakeSocket {
  readyState: number;
  bufferedAmount: number;
  sent: string[];
  terminateCalls: number;
  send(data: string): void;
  terminate(): void;
}

function fakeSocket(input: {
  readyState?: number;
  bufferedAmount?: number;
  onSend?: (socket: FakeSocket) => void;
} = {}): FakeSocket {
  const sent: string[] = [];
  const socket: FakeSocket = {
    readyState: input.readyState ?? 1,
    bufferedAmount: input.bufferedAmount ?? 0,
    sent,
    terminateCalls: 0,
    send(data: string) {
      sent.push(data);
      input.onSend?.(socket);
    },
    terminate() {
      socket.terminateCalls += 1;
    },
  };
  return socket;
}

describe("live event websocket broadcast serialization", () => {
  it("serializes a shared live event once while preserving the exact wire JSON", () => {
    const event = liveEventFixture();
    const first = fakeSocket();
    const second = fakeSocket();
    const stringifySpy = vi.spyOn(JSON, "stringify");

    let stringifyCalls = 0;
    try {
      expect(sendLiveEventToSocket(first, event, 1)).toBe("sent");
      expect(sendLiveEventToSocket(second, event, 1)).toBe("sent");
      stringifyCalls = stringifySpy.mock.calls.length;
    } finally {
      stringifySpy.mockRestore();
    }

    const expectedWireJson =
      '{"id":42,"companyId":"company-1","type":"heartbeat.run.log","createdAt":"2026-01-02T03:04:05.000Z","payload":{"runId":"run-1","chunk":"hello"}}';
    expect(stringifyCalls).toBe(1);
    expect(first.sent).toEqual([expectedWireJson]);
    expect(second.sent).toEqual([expectedWireJson]);
  });

  it("does not serialize when the socket is not open", () => {
    const socket = fakeSocket({ readyState: 3 });
    const stringifySpy = vi.spyOn(JSON, "stringify");

    let stringifyCalls = 0;
    try {
      expect(sendLiveEventToSocket(socket, liveEventFixture(), 1)).toBe("not-open");
      stringifyCalls = stringifySpy.mock.calls.length;
    } finally {
      stringifySpy.mockRestore();
    }

    expect(stringifyCalls).toBe(0);
    expect(socket.sent).toEqual([]);
    expect(socket.terminateCalls).toBe(0);
  });
});

describe("live event websocket backpressure", () => {
  it("terminates an already stalled socket before adding another frame", () => {
    const socket = fakeSocket({ bufferedAmount: MAX_LIVE_EVENT_BUFFERED_AMOUNT_BYTES + 1 });
    const stringifySpy = vi.spyOn(JSON, "stringify");

    let stringifyCalls = 0;
    try {
      expect(sendLiveEventToSocket(socket, liveEventFixture(), 1)).toBe("terminated");
      stringifyCalls = stringifySpy.mock.calls.length;
    } finally {
      stringifySpy.mockRestore();
    }

    expect(stringifyCalls).toBe(0);
    expect(socket.sent).toEqual([]);
    expect(socket.terminateCalls).toBe(1);
  });

  it("terminates a socket that crosses the buffered-byte cap after a send", () => {
    const socket = fakeSocket({
      bufferedAmount: MAX_LIVE_EVENT_BUFFERED_AMOUNT_BYTES - 1,
      onSend: (target) => {
        target.bufferedAmount = MAX_LIVE_EVENT_BUFFERED_AMOUNT_BYTES + 1;
      },
    });

    expect(sendLiveEventToSocket(socket, liveEventFixture(), 1)).toBe("terminated");
    expect(socket.sent).toHaveLength(1);
    expect(socket.terminateCalls).toBe(1);
  });
});
