// Portions adapted from get-bb/bb (packages/provider-parity/src/index.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

import { describe, expect, it } from "vitest";
import type { AdapterExecutionContext, StdoutLineParser, TranscriptEntry } from "../types.js";
import {
  compareParityCells,
  countParityInputs,
  runParityCell,
  type ParityLeg,
} from "./parity-harness.js";
import {
  createScriptedEchoAdapter,
  parseScriptedEchoDeltaLine,
  parseScriptedEchoStdout,
  planScriptedEchoLines,
  type ScriptedEchoOptions,
  type ScriptedEchoStep,
} from "./scripted-echo-adapter.js";

const STEPS: ScriptedEchoStep[] = [
  { type: "thinking", text: "plan" },
  { type: "assistant", text: "ok", chunks: 2 },
  { type: "command", command: "ls", output: "a.txt" },
  { type: "assistant", text: "done" },
];

async function run(options: ScriptedEchoOptions) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const adapter = createScriptedEchoAdapter(options);
  const ctx = {
    runId: "run-1",
    agent: { id: "a", companyId: "c", name: "echo", adapterType: "scripted_echo", adapterConfig: {} },
    runtime: {},
    config: {},
    context: {},
    onLog: async (stream: "stdout" | "stderr", chunk: string) => void (stream === "stdout" ? stdout : stderr).push(chunk),
  } as unknown as AdapterExecutionContext;
  const result = await adapter.execute(ctx);
  return { adapter, result, stdout: stdout.join(""), stderr: stderr.join(""), stdoutLines: stdout };
}

const lines = (...objs: unknown[]) => objs.map((o) => JSON.stringify(o));

const CLAUDE_FIXTURE = lines(
  { type: "assistant", message: { content: [{ type: "thinking", thinking: "plan" }] } },
  { type: "assistant", message: { content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "bash", input: { command: "ls" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } },
  { type: "assistant", message: { content: [{ type: "text", text: "done" }] } },
  { type: "result", usage: { input_tokens: 100, output_tokens: 50 }, total_cost_usd: 0 },
);

const CODEX_FIXTURE = lines(
  { type: "item.completed", item: { type: "reasoning", text: "plan" } },
  { type: "item.completed", item: { type: "agent_message", text: "ok" } },
  { type: "item.completed", item: { type: "command_execution", id: "c1", command: "ls", aggregated_output: "a.txt", exit_code: 0 } },
  { type: "item.completed", item: { type: "agent_message", text: "done" } },
  { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 50 } },
);

const claudeParser: StdoutLineParser = (line, ts) => {
  const ev = JSON.parse(line) as any;
  if (ev.type === "result") {
    return [{ kind: "result", ts, text: "", inputTokens: ev.usage.input_tokens, outputTokens: ev.usage.output_tokens, cachedTokens: 0, costUsd: ev.total_cost_usd, subtype: "success", isError: false, errors: [] }];
  }
  const out: TranscriptEntry[] = [];
  for (const block of ev.message.content as any[]) {
    if (block.type === "thinking") out.push({ kind: "thinking", ts, text: block.thinking });
    else if (block.type === "text") out.push({ kind: "assistant", ts, text: block.text });
    else if (block.type === "tool_use") out.push({ kind: "tool_call", ts, name: block.name, input: block.input, toolUseId: block.id });
    else if (block.type === "tool_result") out.push({ kind: "tool_result", ts, toolUseId: block.tool_use_id, content: block.content, isError: false });
  }
  return out;
};

const codexParser: StdoutLineParser = (line, ts) => {
  const ev = JSON.parse(line) as any;
  if (ev.type === "turn.completed") {
    return [{ kind: "result", ts, text: "", inputTokens: ev.usage.input_tokens, outputTokens: ev.usage.output_tokens, cachedTokens: 0, costUsd: 0, subtype: "success", isError: false, errors: [] }];
  }
  const item = ev.item;
  if (item.type === "reasoning") return [{ kind: "thinking", ts, text: item.text }];
  if (item.type === "agent_message") return [{ kind: "assistant", ts, text: item.text }];
  return [
    { kind: "tool_call", ts, name: "bash", input: { command: item.command }, toolUseId: item.id },
    { kind: "tool_result", ts, toolUseId: item.id, content: item.aggregated_output, isError: item.exit_code !== 0 },
  ];
};

const claudeLeg: ParityLeg = { id: "claude", kind: "stdout", parseLine: claudeParser };
const codexLeg: ParityLeg = { id: "codex", kind: "stdout", parseLine: codexParser };
const echoLeg: ParityLeg = { id: "scripted_echo", kind: "delta", parseLine: parseScriptedEchoDeltaLine };
const echoLines = (steps: ScriptedEchoStep[] = STEPS) => planScriptedEchoLines({ steps }).map((p) => p.line);

describe("createScriptedEchoAdapter", () => {
  it("runs a clean deterministic script without spawning a CLI", async () => {
    const { adapter, result, stdout, stderr } = await run({ steps: STEPS });
    expect(adapter.type).toBe("scripted_echo");
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, provider: "scripted_echo", summary: "done", usage: { inputTokens: 100, outputTokens: 50 } });
    expect(result.errorCode).toBeUndefined();
    expect(stderr).toBe("");
    const parsed = parseScriptedEchoStdout(stdout);
    expect(parsed.malformedLineCount).toBe(0);
    expect(parsed.grammarViolations).toEqual([]);
    expect(parsed.sawResult).toBe(true);
    expect(countParityInputs(parsed.entries)).toEqual({ thinking: 1, assistant: 2, tool_call: 1, tool_result: 1, result: 1 });
    expect(await adapter.testEnvironment({ companyId: "c", adapterType: "scripted_echo", config: {} })).toMatchObject({ status: "pass" });
  });

  it("supports plain (non-delta) echo events", async () => {
    const { stdout } = await run({ steps: STEPS, emitDeltas: false });
    const parsed = parseScriptedEchoStdout(stdout);
    expect(parsed.deltas).toEqual([]);
    expect(countParityInputs(parsed.entries)).toEqual({ thinking: 1, assistant: 2, tool_call: 1, tool_result: 1, result: 1 });
  });

  it("honours delayMs between emitted lines", async () => {
    const started = Date.now();
    const { stdoutLines } = await run({ delayMs: 15 });
    expect(stdoutLines.length).toBe(6);
    expect(Date.now() - started).toBeGreaterThanOrEqual(60);
  });

  it("crashes before the configured step", async () => {
    const { result, stdout, stderr } = await run({ steps: STEPS, crashOnStep: 1, recoveryHint: "retry" });
    expect(result).toMatchObject({ exitCode: 1, errorCode: "scripted_crash", errorMeta: { recoveryHint: "retry" } });
    expect(stderr).toContain("crashed at step 1");
    const parsed = parseScriptedEchoStdout(stdout);
    expect(parsed.sawResult).toBe(false);
    expect(parsed.entries.map((e) => e.kind)).toEqual(["thinking"]);
  });

  it("injects a malformed JSON line that the parser counts and skips", async () => {
    const { stdout, result } = await run({ malformedJsonLine: 2 });
    expect(result.exitCode).toBe(0);
    const parsed = parseScriptedEchoStdout(stdout);
    expect(parsed.malformedLineCount).toBe(1);
    expect(parsed.sawResult).toBe(true);
    expect(parsed.entries.find((e) => e.kind === "assistant")).toMatchObject({ text: "echo" });
  });

  it("reports a missing result event", async () => {
    const { result, stdout } = await run({ missingResultEvent: true });
    expect(result).toMatchObject({ exitCode: 0, errorCode: "scripted_missing_result" });
    expect(parseScriptedEchoStdout(stdout).sawResult).toBe(false);
  });

  it("fails fast with authRequired and surfaces the recovery hint", async () => {
    const { adapter, result, stdout, stderr } = await run({ authRequired: true, recoveryHint: "run login" });
    expect(stdout).toBe("");
    expect(stderr).toContain("run login");
    expect(result).toMatchObject({ exitCode: 1, errorCode: "scripted_auth_required", errorMeta: { recoveryHint: "run login" } });
    const env = await adapter.testEnvironment({ companyId: "c", adapterType: "scripted_echo", config: {} });
    expect(env.status).toBe("fail");
    expect(env.checks[0]).toMatchObject({ level: "error", hint: "run login" });
  });

  it("stalls after N chunks and reports a timeout", async () => {
    const { result, stdoutLines } = await run({ stallAfterChunks: 2 });
    expect(stdoutLines).toHaveLength(2);
    expect(result).toMatchObject({ exitCode: null, signal: "SIGTERM", timedOut: true, errorCode: "scripted_stall" });
  });
});

describe("provider parity harness", () => {
  it("passes exact parity between recorded Claude/Codex-style fixtures and the scripted_echo leg", () => {
    const claude = runParityCell(claudeLeg, CLAUDE_FIXTURE);
    const codex = runParityCell(codexLeg, CODEX_FIXTURE);
    const echo = runParityCell(echoLeg, echoLines());
    expect(claude.kindCounts).toEqual({ thinking: 1, assistant: 2, tool_call: 1, tool_result: 1, result: 1 });
    expect(echo.grammarViolationCount).toBe(0);
    expect(echo.usage).toMatchObject({ inputTokens: 100, outputTokens: 50 });
    expect(claude.usage).toMatchObject({ inputTokens: 100, outputTokens: 50 });
    expect(compareParityCells(claude, echo)).toEqual({ ok: true, diffs: [], suppressed: [] });
    expect(compareParityCells(codex, echo).ok).toBe(true);
    expect(compareParityCells(claude, codex).ok).toBe(true);
  });

  it("detects intentional drift and honours the allowlist", () => {
    const claude = runParityCell(claudeLeg, CLAUDE_FIXTURE);
    const drifted = runParityCell(echoLeg, echoLines([...STEPS, { type: "command", command: "pwd", output: "/" }]));
    const cmp = compareParityCells(claude, drifted);
    expect(cmp.ok).toBe(false);
    expect(cmp.diffs).toEqual([
      { field: "rowCount", baseline: 6, candidate: 8 },
      { field: "kind:tool_call", baseline: 1, candidate: 2 },
      { field: "kind:tool_result", baseline: 1, candidate: 2 },
    ]);
    const allowed = compareParityCells(claude, drifted, [
      { field: "rowCount", reason: "extra pwd step" },
      { field: "kind:tool_call", reason: "extra pwd step" },
      { field: "kind:tool_result", reason: "extra pwd step" },
    ]);
    expect(allowed.ok).toBe(true);
    expect(allowed.suppressed).toHaveLength(3);
  });

  it("flags grammar-violation regressions but not improvements", () => {
    const claude = runParityCell(claudeLeg, CLAUDE_FIXTURE);
    const orphan = JSON.stringify({ kind: "item.text_delta", itemKey: "ghost", channel: "assistant", text: "boo" });
    const noisy = runParityCell(echoLeg, [...echoLines(), orphan]);
    expect(noisy.grammarViolationCount).toBe(1);
    const cmp = compareParityCells(claude, noisy);
    expect(cmp.diffs.map((d) => d.field)).toContain("grammarViolations");
    expect(compareParityCells(claude, noisy, [{ field: "grammarViolations", reason: "known orphan" }]).diffs.map((d) => d.field)).not.toContain("grammarViolations");
    expect(compareParityCells(noisy, runParityCell(echoLeg, echoLines())).diffs.map((d) => d.field)).not.toContain("grammarViolations");
  });

  it("detects usage drift and honours usage allowlist entries", () => {
    const claude = runParityCell(claudeLeg, CLAUDE_FIXTURE);
    const doubled = runParityCell(claudeLeg, CLAUDE_FIXTURE.map((l) => l.replace('"input_tokens":100,"output_tokens":50', '"input_tokens":200,"output_tokens":100')));
    const cmp = compareParityCells(claude, doubled);
    expect(cmp.ok).toBe(false);
    expect(cmp.diffs).toEqual([
      { field: "usage.inputTokens", kind: "usage", baseline: 100, candidate: 200 },
      { field: "usage.outputTokens", kind: "usage", baseline: 50, candidate: 100 },
    ]);
    const pricey = { ...claude, usage: { ...claude.usage, costUsd: 0.25, cachedInputTokens: 7 } };
    expect(compareParityCells(claude, pricey).diffs.map((d) => d.field)).toEqual(["usage.cachedInputTokens", "usage.costUsd"]);
    const jitter = { ...claude, usage: { ...claude.usage, costUsd: claude.usage.costUsd + 1e-12 } };
    expect(compareParityCells(claude, jitter).ok).toBe(true);

    const allowed = compareParityCells(claude, doubled, [
      { kind: "usage", field: "usage.inputTokens", reason: "doubled fixture" },
      { kind: "usage", field: "usage.outputTokens", reason: "doubled fixture" },
    ]);
    expect(allowed.ok).toBe(true);
    expect(allowed.suppressed.map((d) => d.field)).toEqual(["usage.inputTokens", "usage.outputTokens"]);
    const partial = compareParityCells(claude, doubled, [{ kind: "usage", field: "usage.inputTokens", reason: "x" }]);
    expect(partial.diffs.map((d) => d.field)).toEqual(["usage.outputTokens"]);
  });
});
