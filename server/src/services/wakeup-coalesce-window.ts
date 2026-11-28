export const DEFAULT_COALESCE_WINDOW_MS = 15_000;

export interface WakeupEvent {
  id: string;
  agentId: string;
  issueId: string;
  reason: string;
  timestampMs: number;
  urgent?: boolean;
}

export interface CoalescedWakeupBatch {
  keep: WakeupEvent;
  droppedIds: string[];
  mergedReasons: string[];
}

function compareWakeupEvents(a: WakeupEvent, b: WakeupEvent): number {
  if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function pairKey(event: WakeupEvent): string {
  return JSON.stringify([event.agentId, event.issueId]);
}

function selectKeepIndex(events: readonly WakeupEvent[]): number {
  let keepIndex = 0;
  for (let index = 1; index < events.length; index += 1) {
    const candidate = events[index];
    const keep = events[keepIndex];
    if (
      candidate.timestampMs > keep.timestampMs
      || (candidate.timestampMs === keep.timestampMs && candidate.id < keep.id)
    ) {
      keepIndex = index;
    }
  }
  return keepIndex;
}

function buildBatch(events: readonly WakeupEvent[]): CoalescedWakeupBatch {
  const keepIndex = selectKeepIndex(events);
  const keep = events[keepIndex];
  const droppedIds = events.flatMap((event, index) => (
    index === keepIndex ? [] : [event.id]
  ));
  const seenReasons = new Set<string>();
  const mergedReasons: string[] = [];

  for (const event of events) {
    if (seenReasons.has(event.reason)) continue;
    seenReasons.add(event.reason);
    mergedReasons.push(event.reason);
  }

  return { keep, droppedIds, mergedReasons };
}

export function coalesceWakeupEvents(
  events: readonly WakeupEvent[],
  windowMs = DEFAULT_COALESCE_WINDOW_MS,
): CoalescedWakeupBatch[] {
  const sortedEvents = [...events].sort(compareWakeupEvents);
  const batches: CoalescedWakeupBatch[] = [];
  const nonUrgentByPair = new Map<string, WakeupEvent[]>();

  for (const event of sortedEvents) {
    if (event.urgent === true) {
      batches.push({ keep: event, droppedIds: [], mergedReasons: [event.reason] });
      continue;
    }

    const key = pairKey(event);
    const pairEvents = nonUrgentByPair.get(key);
    if (pairEvents) {
      pairEvents.push(event);
    } else {
      nonUrgentByPair.set(key, [event]);
    }
  }

  for (const pairEvents of nonUrgentByPair.values()) {
    let burstStartMs = 0;
    let burst: WakeupEvent[] = [];

    for (const event of pairEvents) {
      if (burst.length === 0 || event.timestampMs - burstStartMs > windowMs) {
        if (burst.length > 0) batches.push(buildBatch(burst));
        burstStartMs = event.timestampMs;
        burst = [event];
        continue;
      }
      burst.push(event);
    }

    if (burst.length > 0) batches.push(buildBatch(burst));
  }

  return batches.sort((a, b) => compareWakeupEvents(a.keep, b.keep));
}
