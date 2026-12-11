// Portions adapted from get-bb/bb (packages/provider-bridge-protocol/src/thread-delta.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

import type { TranscriptEntry } from "../types.js";

/** JSON-RPC style notification method carrying `ThreadDelta` batches. */
export const THREAD_DELTA_NOTIFICATION_METHOD = "thread/delta";
/** Separator used when packing a `DeltaItemKey` into a single string. */
export const THREAD_DELTA_KEY_SEPARATOR = "\u001f";
/** Version of the lifecycle grammar the assembler enforces. */
export const ASSEMBLER_GRAMMAR_VERSION = 3;

export type DeltaItemShape =
  | "fileRead"
  | "search"
  | "delegation"
  | "planSteps"
  | "backgroundTask"
  | "command"
  | "fileChange"
  | "extension"
  | "assistant"
  | "thinking";

export type DeltaTextChannel = "assistant" | "thinking" | "stdout" | "stderr" | "diff";
export type DeltaOutputChannel = "stdout" | "stderr" | "diff";
export type DeltaTurnStatus = "completed" | "failed" | "interrupted";

export const DELTA_ITEM_SHAPES: readonly DeltaItemShape[] = [
  "fileRead",
  "search",
  "delegation",
  "planSteps",
  "backgroundTask",
  "command",
  "fileChange",
  "extension",
  "assistant",
  "thinking",
];
export const DELTA_TEXT_CHANNELS: readonly DeltaTextChannel[] = [
  "assistant",
  "thinking",
  "stdout",
  "stderr",
  "diff",
];
const DELTA_OUTPUT_CHANNELS: readonly string[] = ["stdout", "stderr", "diff"];
const DELTA_TURN_STATUSES: readonly string[] = ["completed", "failed", "interrupted"];

/** Structured identity of a streamed item before it is packed into a string key. */
export interface DeltaItemKey {
  providerItemId?: string;
  channel?: string;
  parentRef?: string;
}

export type ThreadDelta =
  | { kind: "turn.started"; providerTurnId: string }
  | { kind: "turn.completed"; providerTurnId: string; status: DeltaTurnStatus }
  | {
      kind: "item.started";
      itemKey: string;
      shape: DeltaItemShape;
      name?: string;
      input?: unknown;
    }
  | { kind: "item.text_delta"; itemKey: string; channel: DeltaTextChannel; text: string }
  /** Cumulative text: `text` is the full content so far, not an increment. */
  | { kind: "item.text_snapshot"; itemKey: string; channel: DeltaTextChannel; text: string }
  | { kind: "item.output_delta"; itemKey: string; channel: DeltaOutputChannel; text: string }
  | {
      kind: "item.completed";
      itemKey: string;
      status?: "completed" | "failed";
      exitCode?: number;
      /** Final text for items that never streamed any (assistant/thinking). */
      text?: string;
    }
  | {
      kind: "usage.reported";
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      costUsd?: number;
    }
  | { kind: "error.raised"; message: string; code?: string; fatal?: boolean };

export type ThreadDeltaKind = ThreadDelta["kind"];

/**
 * Normalized projection of a delta onto Paperwork's `TranscriptEntry`;
 * `itemKey` lets consumers correlate entries with their source item.
 */
export type TranscriptDeltaEvent = TranscriptEntry & { itemKey?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

/** Lightweight runtime guard; validates the fields the assembler relies on. */
export function isThreadDelta(value: unknown): value is ThreadDelta {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  switch (value.kind) {
    case "turn.started":
      return isNonEmptyString(value.providerTurnId);
    case "turn.completed":
      return isNonEmptyString(value.providerTurnId) && DELTA_TURN_STATUSES.includes(value.status as string);
    case "item.started":
      return isNonEmptyString(value.itemKey) && DELTA_ITEM_SHAPES.includes(value.shape as DeltaItemShape);
    case "item.text_delta":
    case "item.text_snapshot":
      return (
        isNonEmptyString(value.itemKey) &&
        DELTA_TEXT_CHANNELS.includes(value.channel as DeltaTextChannel) &&
        typeof value.text === "string"
      );
    case "item.output_delta":
      return (
        isNonEmptyString(value.itemKey) &&
        DELTA_OUTPUT_CHANNELS.includes(value.channel as string) &&
        typeof value.text === "string"
      );
    case "item.completed":
      return (
        isNonEmptyString(value.itemKey) &&
        isOptionalNonEmptyString(value.status) &&
        isOptionalNumber(value.exitCode)
      );
    case "usage.reported":
      return (
        isOptionalNumber(value.inputTokens) &&
        isOptionalNumber(value.outputTokens) &&
        isOptionalNumber(value.cachedInputTokens) &&
        isOptionalNumber(value.costUsd) &&
        [value.inputTokens, value.outputTokens, value.cachedInputTokens, value.costUsd].some(isFiniteNumber)
      );
    case "error.raised":
      return typeof value.message === "string" && isOptionalString(value.code);
    default:
      return false;
  }
}

/**
 * Pack a structured key as `providerItemId␟channel␟parentRef`, trimming
 * trailing empty parts. Throws when a part embeds the separator or all parts
 * are empty (an empty key could never be matched again).
 */
export function formatDeltaItemKey(key: DeltaItemKey): string {
  const parts = [key.providerItemId ?? "", key.channel ?? "", key.parentRef ?? ""];
  for (const part of parts) {
    if (part.includes(THREAD_DELTA_KEY_SEPARATOR)) {
      throw new Error("delta item key parts must not contain the internal separator (\\u001f)");
    }
  }
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  if (parts.length === 0) throw new Error("delta item key requires at least one non-empty part");
  return parts.join(THREAD_DELTA_KEY_SEPARATOR);
}

/** Inverse of `formatDeltaItemKey`; returns null for malformed keys. */
export function parseDeltaItemKey(raw: string): DeltaItemKey | null {
  if (raw.length === 0) return null;
  const parts = raw.split(THREAD_DELTA_KEY_SEPARATOR);
  if (parts.length > 3) return null;
  const [providerItemId, channel, parentRef] = parts;
  const key: DeltaItemKey = {};
  if (providerItemId) key.providerItemId = providerItemId;
  if (channel) key.channel = channel;
  if (parentRef) key.parentRef = parentRef;
  return Object.keys(key).length === 0 ? null : key;
}
