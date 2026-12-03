import { EventEmitter } from "node:events";
import type { LiveEvent, LiveEventType } from "@paperclipai/shared";

type LiveEventPayload = Record<string, unknown>;
type LiveEventListener = (event: LiveEvent) => void;

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

const outboundTransports = new Set<(event: LiveEvent) => void>();

let nextEventId = 0;

function dispatchOutbound(event: LiveEvent) {
  for (const hook of outboundTransports) {
    try {
      hook(event);
    } catch {
      // never fail local publish
    }
  }
}

export function registerLiveEventTransport(hook: (event: LiveEvent) => void): () => void {
  outboundTransports.add(hook);
  return () => {
    outboundTransports.delete(hook);
  };
}

export function deliverRemoteLiveEvent(event: LiveEvent): LiveEvent {
  nextEventId += 1;
  const localEvent: LiveEvent = {
    ...event,
    id: nextEventId,
  };
  emitter.emit(localEvent.companyId, localEvent);
  if (localEvent.companyId !== "*") {
    emitter.emit("*", localEvent);
  }
  return localEvent;
}

function toLiveEvent(input: {
  companyId: string;
  type: LiveEventType;
  payload?: LiveEventPayload;
}): LiveEvent {
  nextEventId += 1;
  return {
    id: nextEventId,
    companyId: input.companyId,
    type: input.type,
    createdAt: new Date().toISOString(),
    payload: input.payload ?? {},
  };
}

export function publishLiveEvent(input: {
  companyId: string;
  type: LiveEventType;
  payload?: LiveEventPayload;
}) {
  const event = toLiveEvent(input);
  emitter.emit(input.companyId, event);
  if (input.companyId !== "*") {
    emitter.emit("*", event);
  }
  dispatchOutbound(event);
  return event;
}

export function publishGlobalLiveEvent(input: {
  type: LiveEventType;
  payload?: LiveEventPayload;
}) {
  const event = toLiveEvent({ companyId: "*", type: input.type, payload: input.payload });
  emitter.emit("*", event);
  dispatchOutbound(event);
  return event;
}

export function subscribeCompanyLiveEvents(companyId: string, listener: LiveEventListener) {
  emitter.on(companyId, listener);
  return () => emitter.off(companyId, listener);
}

export function subscribeGlobalLiveEvents(listener: LiveEventListener) {
  emitter.on("*", listener);
  return () => emitter.off("*", listener);
}
