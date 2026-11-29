import { createHash } from "node:crypto";

export interface ToolCallSignatureInput {
  toolName: string;
  args: unknown;
  readOnly: boolean;
  mutationEpoch?: number;
}

export interface ToolCallHistoryEntry {
  signature: string;
  callIndex: number;
  mutationEpoch: number;
}

export interface ToolCallDedupDecision {
  isDuplicate: boolean;
  signature: string;
  priorCallIndex: number | null;
  reason: string;
}

function canonicalJsonValue(value: unknown): string | undefined {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJsonValue(entry) ?? "null").join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .flatMap((key) => {
        const serialized = canonicalJsonValue(record[key]);
        return serialized === undefined ? [] : [`${JSON.stringify(key)}:${serialized}`];
      });
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function canonicalJson(value: unknown): string {
  return canonicalJsonValue(value) ?? "null";
}

export function canonicalToolCallSignature(toolName: string, args: unknown): string {
  return createHash("sha256")
    .update(`${toolName.trim()}:${canonicalJson(args)}`)
    .digest("hex")
    .slice(0, 16);
}

export function checkDuplicateToolCall(
  input: ToolCallSignatureInput,
  history: ReadonlyArray<ToolCallHistoryEntry>,
): ToolCallDedupDecision {
  const signature = canonicalToolCallSignature(input.toolName, input.args);
  if (!input.readOnly) {
    return { isDuplicate: false, signature, priorCallIndex: null, reason: "mutating_tool" };
  }

  const mutationEpoch = input.mutationEpoch ?? 0;
  let priorCallIndex: number | null = null;
  for (const entry of history) {
    if (entry.signature !== signature || entry.mutationEpoch !== mutationEpoch) continue;
    if (priorCallIndex === null || entry.callIndex > priorCallIndex) priorCallIndex = entry.callIndex;
  }

  if (priorCallIndex === null) {
    return { isDuplicate: false, signature, priorCallIndex: null, reason: "no_matching_prior_call" };
  }
  return { isDuplicate: true, signature, priorCallIndex, reason: "duplicate_read_only_call" };
}
