// Portions adapted from get-bb/bb (packages/provider-bridge-protocol/src/assembler/delta-assembler.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

import type { TranscriptEntry } from "../types.js";
import type { DeltaItemShape, DeltaTextChannel, ThreadDelta, TranscriptDeltaEvent } from "./delta-types.js";
import { THREAD_DELTA_KEY_SEPARATOR } from "./delta-types.js";
import { TranscriptEventGrammar, type GrammarViolation } from "./event-grammar.js";

/** Adjacent text chunks arriving within this window are coalesced into one entry. */
export const TEXT_DELTA_FLUSH_MS = 50;

export type CumulativeTextDiff =
  | { type: "append"; text: string }
  /** `next` is not an extension of `previous`; consumers must replace, not append. */
  | { type: "reset"; text: string };

export function diffCumulativeText(previous: string, next: string): CumulativeTextDiff {
  if (next.startsWith(previous)) return { type: "append", text: next.slice(previous.length) };
  return { type: "reset", text: next };
}

export interface AssembledUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
}

export interface DeltaAssemblerOptions {
  providerId: string;
  textDeltaFlushMs?: number;
  /** Epoch-millisecond clock; inject for deterministic tests. */
  now?: () => number;
}

export interface DeltaAssemblerSnapshot {
  providerId: string;
  entries: TranscriptEntry[];
  events: TranscriptDeltaEvent[];
  usage: AssembledUsage;
  grammarViolations: GrammarViolation[];
  openItems: string[];
}

export interface DeltaAssembler {
  /** Feed one delta; returns the transcript events finalized by this call. */
  push(delta: ThreadDelta): TranscriptDeltaEvent[];
  /** Force-flush pending text buffers; returns the events they produced. */
  flush(): TranscriptDeltaEvent[];
  /** Non-destructive view of everything assembled so far, including pending text. */
  snapshot(): DeltaAssemblerSnapshot;
  grammarViolations(): GrammarViolation[];
  reset(): void;
}

interface ItemState {
  shape: DeltaItemShape;
  name?: string;
  output: string;
}

interface TextBuffer {
  itemKey: string;
  channel: "assistant" | "thinking";
  text: string;
  firstAt: number;
}

const emptyUsage = (): AssembledUsage => ({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 });
const isTextChannel = (c: DeltaTextChannel): c is "assistant" | "thinking" => c === "assistant" || c === "thinking";
const bufferKey = (itemKey: string, channel: string) => `${itemKey}${THREAD_DELTA_KEY_SEPARATOR}${channel}`;

function addUsage(target: AssembledUsage, delta: Extract<ThreadDelta, { kind: "usage.reported" }>): void {
  target.inputTokens += delta.inputTokens ?? 0;
  target.outputTokens += delta.outputTokens ?? 0;
  target.cachedInputTokens += delta.cachedInputTokens ?? 0;
  target.costUsd += delta.costUsd ?? 0;
}

function stripItemKey(event: TranscriptDeltaEvent): TranscriptEntry {
  const { itemKey: _itemKey, ...entry } = event;
  return entry as TranscriptEntry;
}

export function createDeltaAssembler(options: DeltaAssemblerOptions): DeltaAssembler {
  const flushMs = options.textDeltaFlushMs ?? TEXT_DELTA_FLUSH_MS;
  const now = options.now ?? Date.now;
  const iso = (ms: number) => new Date(ms).toISOString();

  const grammar = new TranscriptEventGrammar();
  const events: TranscriptDeltaEvent[] = [];
  const items = new Map<string, ItemState>();
  const buffers = new Map<string, TextBuffer>();
  const cumulative = new Map<string, string>();
  let usage = emptyUsage();
  let turnUsage = emptyUsage();
  let turnErrors: string[] = [];

  const textEvent = (b: TextBuffer, delta: boolean): TranscriptDeltaEvent =>
    ({ kind: b.channel, ts: iso(b.firstAt), text: b.text, delta, itemKey: b.itemKey });

  function flushBuffers(only?: (buf: TextBuffer) => boolean): void {
    for (const [key, buf] of buffers) {
      if (only && !only(buf)) continue;
      buffers.delete(key);
      if (buf.text.length > 0) events.push(textEvent(buf, true));
    }
  }

  function appendText(itemKey: string, channel: "assistant" | "thinking", text: string, at: number): void {
    if (text.length === 0) return;
    const key = bufferKey(itemKey, channel);
    const existing = buffers.get(key);
    if (existing) existing.text += text;
    else buffers.set(key, { itemKey, channel, text, firstAt: at });
  }

  function handleText(delta: Extract<ThreadDelta, { kind: "item.text_delta" | "item.text_snapshot" }>, at: number): void {
    const key = bufferKey(delta.itemKey, delta.channel);
    const previous = cumulative.get(key) ?? "";
    let piece: string;
    if (delta.kind === "item.text_delta") {
      piece = delta.text;
      cumulative.set(key, previous + delta.text);
    } else {
      const diff = diffCumulativeText(previous, delta.text);
      cumulative.set(key, delta.text);
      if (diff.type === "reset") {
        // Replace semantics: flush what we had, then emit the full new text as a non-delta entry.
        flushBuffers((b) => b.itemKey === delta.itemKey && b.channel === delta.channel);
        if (isTextChannel(delta.channel) && diff.text.length > 0) {
          events.push(textEvent({ itemKey: delta.itemKey, channel: delta.channel, text: diff.text, firstAt: at }, false));
        } else {
          const item = items.get(delta.itemKey);
          if (item) item.output = diff.text;
        }
        return;
      }
      piece = diff.text;
    }
    if (isTextChannel(delta.channel)) appendText(delta.itemKey, delta.channel, piece, at);
    else {
      const item = items.get(delta.itemKey);
      if (item) item.output += piece;
    }
  }

  function handleOutput(delta: Extract<ThreadDelta, { kind: "item.output_delta" }>): void {
    const item = items.get(delta.itemKey);
    if (!item) return; // orphan output: grammar already recorded the violation
    item.output += delta.text;
    const key = bufferKey(delta.itemKey, delta.channel);
    cumulative.set(key, (cumulative.get(key) ?? "") + delta.text);
  }

  function handleCompleted(delta: Extract<ThreadDelta, { kind: "item.completed" }>, at: number): void {
    const item = items.get(delta.itemKey);
    if (!item) return;
    items.delete(delta.itemKey);
    if (item.shape === "assistant" || item.shape === "thinking") {
      const streamed = cumulative.has(bufferKey(delta.itemKey, item.shape));
      if (!streamed && delta.text) {
        events.push(textEvent({ itemKey: delta.itemKey, channel: item.shape, text: delta.text, firstAt: at }, false));
      }
      return;
    }
    const failed = delta.status === "failed" || (delta.exitCode !== undefined && delta.exitCode !== 0);
    events.push({
      kind: "tool_result",
      ts: iso(at),
      toolUseId: delta.itemKey,
      ...(item.name ? { toolName: item.name } : {}),
      content: item.output,
      isError: failed,
      itemKey: delta.itemKey,
    });
  }

  function handleTurnCompleted(delta: Extract<ThreadDelta, { kind: "turn.completed" }>, at: number): void {
    const u = turnUsage;
    events.push({
      kind: "result", ts: iso(at), text: "", inputTokens: u.inputTokens, outputTokens: u.outputTokens,
      cachedTokens: u.cachedInputTokens, costUsd: u.costUsd, subtype: delta.status,
      isError: delta.status !== "completed", errors: turnErrors,
    });
    items.clear();
    cumulative.clear();
    turnErrors = [];
  }

  function apply(delta: ThreadDelta, at: number): void {
    switch (delta.kind) {
      case "item.text_delta":
      case "item.text_snapshot":
        handleText(delta, at);
        return;
      case "item.output_delta":
        handleOutput(delta);
        return;
      case "usage.reported":
        addUsage(usage, delta);
        addUsage(turnUsage, delta);
        return;
    }
    // Every remaining kind is a structural boundary: settle pending text first to keep ordering stable.
    flushBuffers();
    switch (delta.kind) {
      case "turn.started":
        items.clear();
        cumulative.clear();
        turnUsage = emptyUsage();
        turnErrors = [];
        return;
      case "turn.completed":
        handleTurnCompleted(delta, at);
        return;
      case "item.started":
        if (items.has(delta.itemKey)) return; // duplicate start: grammar records it
        items.set(delta.itemKey, { shape: delta.shape, name: delta.name, output: "" });
        if (delta.shape !== "assistant" && delta.shape !== "thinking") {
          events.push({
            kind: "tool_call",
            ts: iso(at),
            name: delta.name ?? delta.shape,
            input: delta.input ?? {},
            toolUseId: delta.itemKey,
            itemKey: delta.itemKey,
          });
        }
        return;
      case "item.completed":
        handleCompleted(delta, at);
        return;
      case "error.raised":
        turnErrors.push(delta.message);
        events.push({ kind: "stderr", ts: iso(at), text: delta.code ? `[${delta.code}] ${delta.message}` : delta.message });
        return;
    }
  }

  return {
    push(delta) {
      const start = events.length;
      const at = now();
      grammar.observe(delta);
      apply(delta, at);
      flushBuffers((buf) => at - buf.firstAt >= flushMs);
      return events.slice(start);
    },
    flush() {
      const start = events.length;
      flushBuffers();
      return events.slice(start);
    },
    snapshot() {
      const pending = [...buffers.values()].filter((b) => b.text.length > 0).map((b) => textEvent(b, true));
      const all = [...events, ...pending];
      return {
        providerId: options.providerId,
        entries: all.map(stripItemKey),
        events: all,
        usage: { ...usage },
        grammarViolations: grammar.violations(),
        openItems: [...items.keys()],
      };
    },
    grammarViolations: () => grammar.violations(),
    reset() {
      grammar.reset();
      events.length = 0;
      items.clear();
      buffers.clear();
      cumulative.clear();
      usage = emptyUsage();
      turnUsage = emptyUsage();
      turnErrors = [];
    },
  };
}
