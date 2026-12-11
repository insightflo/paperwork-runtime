// Portions adapted from get-bb/bb (packages/provider-bridge-protocol/src/testing/bridge-delta-assembly.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

import { describe, expect, it } from "vitest";
import { createDeltaAssembler, diffCumulativeText, TEXT_DELTA_FLUSH_MS } from "./delta-assembler.js";
import {
  ASSEMBLER_GRAMMAR_VERSION,
  THREAD_DELTA_KEY_SEPARATOR,
  formatDeltaItemKey,
  isThreadDelta,
  parseDeltaItemKey,
  type ThreadDelta,
} from "./delta-types.js";

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

function setup(flushMs?: number) {
  const c = clock();
  const assembler = createDeltaAssembler({ providerId: "test", textDeltaFlushMs: flushMs, now: c.now });
  return { c, assembler };
}

const text = (itemKey: string, t: string, channel: "assistant" | "thinking" = "assistant"): ThreadDelta => ({
  kind: "item.text_delta",
  itemKey,
  channel,
  text: t,
});

describe("delta types", () => {
  it("exposes protocol constants", () => {
    expect(TEXT_DELTA_FLUSH_MS).toBe(50);
    expect(ASSEMBLER_GRAMMAR_VERSION).toBe(3);
    expect(THREAD_DELTA_KEY_SEPARATOR).toBe("\u001f");
  });

  it("round-trips item keys and rejects bad parts", () => {
    const key = formatDeltaItemKey({ providerItemId: "i1", channel: "stdout", parentRef: "p" });
    expect(parseDeltaItemKey(key)).toEqual({ providerItemId: "i1", channel: "stdout", parentRef: "p" });
    expect(formatDeltaItemKey({ providerItemId: "solo" })).toBe("solo");
    expect(() => formatDeltaItemKey({ providerItemId: "a\u001fb" })).toThrow();
    expect(() => formatDeltaItemKey({})).toThrow();
    expect(parseDeltaItemKey("a\u001fb\u001fc\u001fd")).toBeNull();
    expect(parseDeltaItemKey("")).toBeNull();
  });

  it("guards deltas at runtime", () => {
    expect(isThreadDelta({ kind: "turn.started", providerTurnId: "t" })).toBe(true);
    expect(isThreadDelta(text("i", "x"))).toBe(true);
    expect(isThreadDelta({ kind: "item.text_delta", itemKey: "i", channel: "bogus", text: "x" })).toBe(false);
    expect(isThreadDelta({ kind: "item.output_delta", itemKey: "i", channel: "assistant", text: "x" })).toBe(false);
    expect(isThreadDelta({ kind: "usage.reported", inputTokens: "1" })).toBe(false);
    expect(isThreadDelta({ kind: "nope" })).toBe(false);
    expect(isThreadDelta(null)).toBe(false);
  });
});

describe("diffCumulativeText", () => {
  it("returns the suffix for monotonic growth and a reset otherwise", () => {
    expect(diffCumulativeText("", "abc")).toEqual({ type: "append", text: "abc" });
    expect(diffCumulativeText("abc", "abcdef")).toEqual({ type: "append", text: "def" });
    expect(diffCumulativeText("abc", "abc")).toEqual({ type: "append", text: "" });
    expect(diffCumulativeText("abc", "xyz")).toEqual({ type: "reset", text: "xyz" });
    expect(diffCumulativeText("abcdef", "abc")).toEqual({ type: "reset", text: "abc" });
  });
});

describe("createDeltaAssembler", () => {
  it("coalesces adjacent chunks and flushes after the window elapses", () => {
    const { c, assembler } = setup();
    assembler.push({ kind: "turn.started", providerTurnId: "t1" });
    assembler.push({ kind: "item.started", itemKey: "a", shape: "assistant" });
    expect(assembler.push(text("a", "Hel"))).toEqual([]);
    c.advance(10);
    expect(assembler.push(text("a", "lo "))).toEqual([]);
    c.advance(TEXT_DELTA_FLUSH_MS);
    const emitted = assembler.push(text("a", "world"));
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ kind: "assistant", text: "Hello world", delta: true, itemKey: "a" });
    expect(assembler.flush()).toEqual([]);
  });

  it("flushes pending text on item.completed and via flush()", () => {
    const { assembler } = setup();
    assembler.push({ kind: "turn.started", providerTurnId: "t1" });
    assembler.push({ kind: "item.started", itemKey: "a", shape: "assistant" });
    assembler.push(text("a", "one "));
    assembler.push(text("a", "two"));
    expect(assembler.snapshot().entries).toHaveLength(1);
    const flushed = assembler.flush();
    expect(flushed).toMatchObject([{ kind: "assistant", text: "one two" }]);
    assembler.push({ kind: "item.completed", itemKey: "a" });
    expect(assembler.snapshot().entries).toHaveLength(1);
    expect(assembler.grammarViolations()).toEqual([]);
  });

  it("diffs cumulative snapshots and replaces on non-monotonic reset", () => {
    const { assembler } = setup(0);
    assembler.push({ kind: "turn.started", providerTurnId: "t1" });
    assembler.push({ kind: "item.started", itemKey: "a", shape: "assistant" });
    const snap = (t: string): ThreadDelta => ({ kind: "item.text_snapshot", itemKey: "a", channel: "assistant", text: t });
    expect(assembler.push(snap("Hi"))).toMatchObject([{ text: "Hi", delta: true }]);
    expect(assembler.push(snap("Hi there"))).toMatchObject([{ text: " there", delta: true }]);
    expect(assembler.push(snap("Hi there"))).toEqual([]);
    expect(assembler.push(snap("Rewritten"))).toMatchObject([{ text: "Rewritten", delta: false }]);
    expect(assembler.push(snap("Rewritten!"))).toMatchObject([{ text: "!", delta: true }]);
  });

  it("interleaves command, assistant and thinking items without cross-talk", () => {
    const { assembler } = setup();
    const feed: ThreadDelta[] = [
      { kind: "turn.started", providerTurnId: "t1" },
      { kind: "item.started", itemKey: "th", shape: "thinking" },
      { kind: "item.started", itemKey: "as", shape: "assistant" },
      { kind: "item.started", itemKey: "cmd", shape: "command", name: "bash", input: { command: "ls" } },
      text("th", "plan ", "thinking"),
      text("as", "running "),
      { kind: "item.output_delta", itemKey: "cmd", channel: "stdout", text: "a.txt\n" },
      text("th", "it", "thinking"),
      { kind: "item.output_delta", itemKey: "cmd", channel: "stderr", text: "warn\n" },
      text("as", "ls"),
      { kind: "item.completed", itemKey: "cmd", exitCode: 0 },
      { kind: "item.completed", itemKey: "th" },
      { kind: "item.completed", itemKey: "as" },
      { kind: "turn.completed", providerTurnId: "t1", status: "completed" },
    ];
    for (const delta of feed) assembler.push(delta);
    const { entries, grammarViolations } = assembler.snapshot();
    expect(grammarViolations).toEqual([]);
    const byKind = (kind: string) => entries.filter((e) => e.kind === kind);
    expect(byKind("thinking")).toMatchObject([{ text: "plan it" }]);
    expect(byKind("assistant")).toMatchObject([{ text: "running ls" }]);
    expect(byKind("tool_call")).toMatchObject([{ name: "bash", input: { command: "ls" }, toolUseId: "cmd" }]);
    expect(byKind("tool_result")).toMatchObject([
      { toolUseId: "cmd", toolName: "bash", content: "a.txt\nwarn\n", isError: false },
    ]);
    expect(byKind("result")).toMatchObject([{ subtype: "completed", isError: false }]);
  });

  it("records grammar violations for orphan and out-of-order deltas without throwing", () => {
    const { assembler } = setup();
    const feed: ThreadDelta[] = [
      { kind: "item.started", itemKey: "early", shape: "assistant" },
      { kind: "turn.started", providerTurnId: "t1" },
      text("ghost", "orphan"),
      { kind: "item.started", itemKey: "a", shape: "command", name: "bash" },
      { kind: "item.started", itemKey: "a", shape: "command", name: "bash" },
      { kind: "item.completed", itemKey: "a", exitCode: 2 },
      { kind: "item.output_delta", itemKey: "a", channel: "stdout", text: "late" },
      { kind: "item.completed", itemKey: "a" },
      { kind: "item.completed", itemKey: "never" },
      { kind: "item.started", itemKey: "dangling", shape: "search" },
      { kind: "turn.completed", providerTurnId: "other", status: "failed" },
      { kind: "turn.completed", providerTurnId: "t1", status: "completed" },
    ];
    expect(() => feed.forEach((d) => assembler.push(d))).not.toThrow();
    const codes = assembler.grammarViolations().map((v) => v.code);
    expect(codes).toEqual([
      "event_outside_turn",
      "delta_for_unknown_item",
      "duplicate_item_start",
      "delta_after_completion",
      "duplicate_completion",
      "completion_for_unknown_item",
      "turn_id_mismatch",
      "turn_completed_with_open_items",
      "turn_not_active",
    ]);
    const result = assembler.snapshot().entries.find((e) => e.kind === "tool_result");
    expect(result).toMatchObject({ toolUseId: "a", isError: true });
    expect(assembler.snapshot().events.filter((e) => e.kind === "tool_call")).toHaveLength(2);
  });

  it("aggregates usage across reports and surfaces it on the turn result", () => {
    const { assembler } = setup();
    assembler.push({ kind: "turn.started", providerTurnId: "t1" });
    assembler.push({ kind: "usage.reported", inputTokens: 10, outputTokens: 5 });
    assembler.push({ kind: "usage.reported", inputTokens: 2, cachedInputTokens: 4, costUsd: 0.25 });
    assembler.push({ kind: "error.raised", message: "rate limited", code: "429" });
    assembler.push({ kind: "turn.completed", providerTurnId: "t1", status: "failed" });
    const snap = assembler.snapshot();
    expect(snap.usage).toEqual({ inputTokens: 12, outputTokens: 5, cachedInputTokens: 4, costUsd: 0.25 });
    expect(snap.entries.find((e) => e.kind === "stderr")).toMatchObject({ text: "[429] rate limited" });
    expect(snap.entries.find((e) => e.kind === "result")).toMatchObject({
      inputTokens: 12,
      outputTokens: 5,
      cachedTokens: 4,
      costUsd: 0.25,
      subtype: "failed",
      isError: true,
      errors: ["rate limited"],
    });
  });

  it("projects entries with ISO timestamps, final-only text, and reset()", () => {
    const { assembler } = setup();
    assembler.push({ kind: "turn.started", providerTurnId: "t1" });
    assembler.push({ kind: "item.started", itemKey: "a", shape: "assistant" });
    assembler.push({ kind: "item.completed", itemKey: "a", text: "final only" });
    const [entry] = assembler.snapshot().entries;
    expect(entry).toEqual({ kind: "assistant", ts: new Date(1_000).toISOString(), text: "final only", delta: false });
    assembler.reset();
    expect(assembler.snapshot()).toMatchObject({ entries: [], openItems: [], grammarViolations: [] });
  });
});
