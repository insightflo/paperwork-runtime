export interface PendingToolCall {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  readOnly?: boolean;
}

export interface DedupedToolBatch {
  execute: PendingToolCall[];
  coalesced: Array<{
    droppedCallId: string;
    canonicalCallId: string;
  }>;
  savedCalls: number;
}

function isPlainJsonRecord(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function serializeJsonValue(value: unknown, ancestors: WeakSet<object>): string | undefined {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  if (typeof value === "bigint") {
    throw new TypeError("tool call args must be JSON-serializable");
  }
  if (typeof value === "number" && !Number.isFinite(value)) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (!Array.isArray(value) && !isPlainJsonRecord(value)) {
    // Date/Map/Set 등은 own enumerable 키가 없어 모두 "{}"로 붕괴할 수 있으므로
    // bigint 과 같은 정책으로 거부해 서로 다른 호출의 잘못된 병합을 막는다.
    throw new TypeError("tool call args must be JSON-serializable (non-plain object)");
  }

  if (ancestors.has(value)) {
    throw new TypeError("tool call args must not contain circular references");
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((entry) => serializeJsonValue(entry, ancestors) ?? "null").join(",")}]`;
    }

    const record = value as Record<string, unknown>;
    const properties: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const serialized = serializeJsonValue(record[key], ancestors);
      if (serialized !== undefined) {
        properties.push(`${JSON.stringify(key)}:${serialized}`);
      }
    }
    return `{${properties.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function stableStringifyJson(value: unknown): string {
  return serializeJsonValue(value, new WeakSet()) ?? "null";
}

function canonicalSignature(call: PendingToolCall): string {
  return `[${JSON.stringify(call.toolName)},${stableStringifyJson(call.args)}]`;
}

export function dedupToolCallBatch(calls: readonly PendingToolCall[]): DedupedToolBatch {
  const execute: PendingToolCall[] = [];
  const coalesced: DedupedToolBatch["coalesced"] = [];
  const canonicalCallIdBySignature = new Map<string, string>();

  for (const call of calls) {
    if (call.readOnly !== true) {
      execute.push(call);
      continue;
    }

    const signature = canonicalSignature(call);
    const canonicalCallId = canonicalCallIdBySignature.get(signature);
    if (canonicalCallId === undefined) {
      canonicalCallIdBySignature.set(signature, call.callId);
      execute.push(call);
      continue;
    }

    coalesced.push({
      droppedCallId: call.callId,
      canonicalCallId,
    });
  }

  return {
    execute,
    coalesced,
    savedCalls: coalesced.length,
  };
}
