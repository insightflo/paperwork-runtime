// Portions adapted from get-bb/bb (tests/scripted-echo-provider/src/provider-bridge.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

import type {
  AdapterEnvironmentCheck,
  AdapterExecutionContext,
  AdapterExecutionResult,
  ServerAdapterModule,
  StdoutLineParser,
  TranscriptEntry,
} from "../types.js";
import { createDeltaAssembler } from "../provider-bridge/delta-assembler.js";
import { isThreadDelta, type ThreadDelta } from "../provider-bridge/delta-types.js";
import type { GrammarViolation } from "../provider-bridge/event-grammar.js";

export const SCRIPTED_ECHO_ADAPTER_TYPE = "scripted_echo";
const MODEL = "scripted-echo-1";
const DEFAULT_RECOVERY_HINT = "Re-authenticate the scripted_echo provider and retry.";
const DEFAULT_USAGE = { inputTokens: 100, outputTokens: 50 };

export type ScriptedEchoStep =
  | { type: "assistant" | "thinking"; text: string; /** Delta mode only: split text into N chunks. */ chunks?: number }
  | { type: "command"; command: string; output?: string; exitCode?: number };

/** Deterministic, fault-injecting provider script; never spawns an external CLI. */
export interface ScriptedEchoOptions {
  steps?: ScriptedEchoStep[];
  /** Pause between emitted lines. */
  delayMs?: number;
  /** Crash (exit 1) right before the step with this index is emitted. */
  crashOnStep?: number;
  /** Insert one malformed JSON line before the emitted line at this index. */
  malformedJsonLine?: number;
  /** Omit the final turn.completed / result event. */
  missingResultEvent?: boolean;
  /** Fail immediately with an authentication error. */
  authRequired?: boolean;
  /** Stop responding after N emitted lines (reported as a timeout). */
  stallAfterChunks?: number;
  recoveryHint?: string;
  /** true: emit `ThreadDelta` lines; false: emit plain echo events. */
  emitDeltas?: boolean;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface PlannedLine {
  line: string;
  /** Step index the line belongs to; null for header/footer/injected lines. */
  step: number | null;
}

const DEFAULT_STEPS: ScriptedEchoStep[] = [{ type: "assistant", text: "echo" }];

function splitChunks(text: string, count: number): string[] {
  const n = Math.max(1, Math.floor(count));
  const size = Math.max(1, Math.ceil(text.length / n));
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out.length > 0 ? out : [""];
}

function deltaLines(step: ScriptedEchoStep, index: number): ThreadDelta[] {
  const itemKey = `step-${index}`;
  if (step.type === "command") {
    const deltas: ThreadDelta[] = [{ kind: "item.started", itemKey, shape: "command", name: "bash", input: { command: step.command } }];
    if (step.output) deltas.push({ kind: "item.output_delta", itemKey, channel: "stdout", text: step.output });
    deltas.push({ kind: "item.completed", itemKey, exitCode: step.exitCode ?? 0 });
    return deltas;
  }
  return [
    { kind: "item.started", itemKey, shape: step.type },
    ...splitChunks(step.text, step.chunks ?? 1).map((text): ThreadDelta => ({ kind: "item.text_delta", itemKey, channel: step.type as "assistant" | "thinking", text })),
    { kind: "item.completed", itemKey },
  ];
}

function plainLine(step: ScriptedEchoStep, index: number): unknown {
  if (step.type !== "command") return { type: step.type, text: step.text };
  return { type: "command", id: `step-${index}`, command: step.command, output: step.output ?? "", exitCode: step.exitCode ?? 0 };
}

/** Pure line plan for a script; exported so tests and parity fixtures can reuse it. */
export function planScriptedEchoLines(options: ScriptedEchoOptions = {}): PlannedLine[] {
  const steps = options.steps ?? DEFAULT_STEPS;
  const usage = options.usage ?? DEFAULT_USAGE;
  const emitDeltas = options.emitDeltas ?? true;
  const planned: PlannedLine[] = [];
  const add = (value: unknown, step: number | null) => planned.push({ line: JSON.stringify(value), step });

  if (emitDeltas) add({ kind: "turn.started", providerTurnId: "turn-1" } satisfies ThreadDelta, null);
  steps.forEach((step, index) => {
    if (emitDeltas) deltaLines(step, index).forEach((d) => add(d, index));
    else add(plainLine(step, index), index);
  });
  if (emitDeltas) {
    add({ kind: "usage.reported", ...usage } satisfies ThreadDelta, null);
    add({ kind: "turn.completed", providerTurnId: "turn-1", status: "completed" } satisfies ThreadDelta, null);
  } else {
    add({ type: "result", ...usage, cachedTokens: 0, costUsd: 0 }, null);
  }
  if (options.missingResultEvent) planned.pop();
  if (options.malformedJsonLine !== undefined) {
    const at = Math.min(Math.max(0, options.malformedJsonLine), planned.length);
    planned.splice(at, 0, { line: '{"type":"assistant","text":', step: null });
  }
  return planned;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function failure(options: ScriptedEchoOptions, code: string, message: string, extra: Partial<AdapterExecutionResult>): AdapterExecutionResult {
  const errorMeta = options.recoveryHint ? { recoveryHint: options.recoveryHint } : undefined;
  return { exitCode: 1, signal: null, timedOut: false, errorCode: code, errorMessage: message, errorMeta, provider: SCRIPTED_ECHO_ADAPTER_TYPE, model: MODEL, ...extra };
}

export function createScriptedEchoAdapter(options: ScriptedEchoOptions = {}): ServerAdapterModule {
  const hint = options.recoveryHint ?? DEFAULT_RECOVERY_HINT;
  return {
    type: SCRIPTED_ECHO_ADAPTER_TYPE,
    async execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
      if (options.authRequired) {
        await ctx.onLog("stderr", `authentication required: ${hint}\n`);
        return failure({ ...options, recoveryHint: hint }, "scripted_auth_required", "Authentication required", {});
      }
      const planned = planScriptedEchoLines(options);
      let emitted = 0;
      for (const entry of planned) {
        if (options.crashOnStep !== undefined && entry.step === options.crashOnStep) {
          await ctx.onLog("stderr", `scripted_echo crashed at step ${entry.step}\n`);
          return failure(options, "scripted_crash", `scripted_echo crashed at step ${entry.step}`, { resultJson: { emittedLines: emitted } });
        }
        if (options.stallAfterChunks !== undefined && emitted >= options.stallAfterChunks) {
          await ctx.onLog("stderr", `scripted_echo stalled after ${emitted} chunks\n`);
          return failure(options, "scripted_stall", `scripted_echo stalled after ${emitted} chunks`, {
            exitCode: null, signal: "SIGTERM", timedOut: true, resultJson: { emittedLines: emitted },
          });
        }
        if (options.delayMs && emitted > 0) await sleep(options.delayMs);
        await ctx.onLog("stdout", `${entry.line}\n`);
        await ctx.onActivity?.("stdout");
        emitted += 1;
      }
      const parsed = parseScriptedEchoStdout(planned.map((p) => `${p.line}\n`).join(""));
      const lastAssistant = [...parsed.entries].reverse().find((e) => e.kind === "assistant");
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        usage: options.usage ?? DEFAULT_USAGE,
        provider: SCRIPTED_ECHO_ADAPTER_TYPE,
        model: MODEL,
        costUsd: 0,
        summary: lastAssistant && "text" in lastAssistant ? lastAssistant.text : null,
        resultJson: { emittedLines: emitted, malformedLineCount: parsed.malformedLineCount },
        ...(parsed.sawResult ? {} : { errorCode: "scripted_missing_result", errorMessage: "scripted_echo finished without a result event" }),
      };
    },
    async testEnvironment(ctx) {
      const checks: AdapterEnvironmentCheck[] = options.authRequired
        ? [{ code: "scripted_echo_auth_required", level: "error", message: "Authentication required", hint }]
        : [{ code: "scripted_echo_ready", level: "info", message: "Scripted echo provider is ready (no external CLI)" }];
      const status = options.authRequired ? "fail" : "pass";
      return { adapterType: ctx.adapterType || SCRIPTED_ECHO_ADAPTER_TYPE, status, checks, testedAt: new Date().toISOString() };
    },
  };
}

/** Parse one NDJSON line as a `ThreadDelta`; malformed or non-delta lines yield []. */
export function parseScriptedEchoDeltaLine(line: string): ThreadDelta[] {
  try {
    const value: unknown = JSON.parse(line);
    return isThreadDelta(value) ? [value] : [];
  } catch {
    return [];
  }
}

/** Plain (non-delta) echo events as a `StdoutLineParser`. */
export const parseScriptedEchoPlainLine: StdoutLineParser = (line, ts) => {
  let value: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) return [];
    value = parsed as Record<string, unknown>;
  } catch {
    return [];
  }
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  switch (value.type) {
    case "assistant":
    case "thinking":
      return [{ kind: value.type, ts, text: String(value.text ?? "") }];
    case "command": {
      const id = String(value.id ?? "command");
      return [
        { kind: "tool_call", ts, name: "bash", input: { command: value.command }, toolUseId: id },
        { kind: "tool_result", ts, toolUseId: id, toolName: "bash", content: String(value.output ?? ""), isError: num(value.exitCode) !== 0 },
      ];
    }
    case "result":
      return [{ kind: "result", ts, text: "", inputTokens: num(value.inputTokens), outputTokens: num(value.outputTokens), cachedTokens: num(value.cachedTokens), costUsd: num(value.costUsd), subtype: "completed", isError: false, errors: [] }];
    default:
      return [];
  }
};

export interface ScriptedEchoParseResult {
  deltas: ThreadDelta[];
  entries: TranscriptEntry[];
  malformedLineCount: number;
  sawResult: boolean;
  grammarViolations: GrammarViolation[];
}

/** Convert a scripted NDJSON stream (delta or plain events) into deltas and transcript entries. */
export function parseScriptedEchoStdout(stdout: string, opts: { now?: () => number } = {}): ScriptedEchoParseResult {
  const now = opts.now ?? (() => 0);
  const assembler = createDeltaAssembler({ providerId: SCRIPTED_ECHO_ADAPTER_TYPE, now });
  const deltas: ThreadDelta[] = [];
  const plainEntries: TranscriptEntry[] = [];
  let malformedLineCount = 0;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      JSON.parse(line);
    } catch {
      malformedLineCount += 1;
      continue;
    }
    const parsedDeltas = parseScriptedEchoDeltaLine(line);
    for (const delta of parsedDeltas) {
      deltas.push(delta);
      assembler.push(delta);
    }
    if (parsedDeltas.length === 0) plainEntries.push(...parseScriptedEchoPlainLine(line, new Date(now()).toISOString()));
  }
  assembler.flush();
  const snapshot = assembler.snapshot();
  const entries = [...snapshot.entries, ...plainEntries];
  const sawResult = entries.some((e) => e.kind === "result");
  return { deltas, entries, malformedLineCount, sawResult, grammarViolations: snapshot.grammarViolations };
}
