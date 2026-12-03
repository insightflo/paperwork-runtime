import { asNumber, asString, parseJson } from "@paperclipai/adapter-utils/server-utils";
export { extractRunEndRecovery, extractRunTailRecovery, type RunEndRecovery } from "./parse-recovery.js";

export type CommandCodeResultSubtype = "success" | "error" | "max_turns";

export interface ParsedCommandCodeOutput {
  sessionId: string | null;
  subtype: CommandCodeResultSubtype | null;
  /** Stop reason from the result line (e.g. "end_turn", "permission_denied"). */
  stopReason: string | null;
  /** Authoritative final answer from the always-last result line. */
  finalMessage: string | null;
  messages: string[];
  errors: string[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
  };
  /** Command Code results carry no cost field; always null, never fabricated. */
  costUsd: null;
  /** Counts/positions only: no stdout content, secrets, or agent prose. */
  diagnostics?: CommandCodeOutputDiagnostics;
  toolCalls: Array<{
    toolCallId: string;
    toolName: string;
    args: unknown;
    result: string | null;
    isError: boolean;
  }>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Read a usage block. Documented Command Code keys are inputTokens /
 * outputTokens / cacheReadTokens / cacheWriteTokens; cacheReadTokens maps to
 * Paperclip cachedInputTokens. Generic aliases are accepted defensively.
 */
export function readUsage(raw: unknown): ParsedCommandCodeOutput["usage"] | null {
  const u = asRecord(raw);
  if (!u) return null;
  const inputTokens = asNumber(u.inputTokens ?? u.input_tokens ?? u.input, NaN);
  const outputTokens = asNumber(u.outputTokens ?? u.output_tokens ?? u.output, NaN);
  const cachedInputTokens = asNumber(
    u.cacheReadTokens ?? u.cachedInputTokens ?? u.cacheRead ?? u.cached_input_tokens,
    NaN,
  );
  if (!Number.isFinite(inputTokens) && !Number.isFinite(outputTokens)) return null;
  return {
    inputTokens: finiteOr(inputTokens, 0),
    outputTokens: finiteOr(outputTokens, 0),
    cachedInputTokens: finiteOr(cachedInputTokens, 0),
  };
}

function addUsage(
  base: ParsedCommandCodeOutput["usage"],
  add: ParsedCommandCodeOutput["usage"],
): ParsedCommandCodeOutput["usage"] {
  return {
    inputTokens: base.inputTokens + add.inputTokens,
    outputTokens: base.outputTokens + add.outputTokens,
    cachedInputTokens: base.cachedInputTokens + add.cachedInputTokens,
  };
}

function readErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  const rec = asRecord(error);
  if (rec) return asString(rec.message, "");
  return error == null ? "" : String(error);
}

export interface CommandCodeOutputDiagnostics {
  nonEmptyLines: number;
  ignoredNoiseLines: number;
  noiseFramedJsonLines: number;
  malformedFrameLines: number;
  eventFrames: number;
  resultFrames: number;
  validResultFrames: number;
  invalidResultFrames: number;
  lastValidResultLine: number | null;
  linesAfterLastValidResult: number | null;
}

function emptyDiagnostics(): CommandCodeOutputDiagnostics {
  return {
    nonEmptyLines: 0, ignoredNoiseLines: 0, noiseFramedJsonLines: 0, malformedFrameLines: 0,
    eventFrames: 0, resultFrames: 0, validResultFrames: 0, invalidResultFrames: 0,
    lastValidResultLine: null, linesAfterLastValidResult: null,
  };
}

type JsonFrameExtraction = Readonly<{
  frames: Record<string, unknown>[];
  noiseFramed: boolean;
  malformedCandidate: boolean;
}>;

function balancedJsonObjectEnd(text: string, start: number): number | null {
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
      if (depth < 0) return null;
    }
  }
  return null;
}

export function extractJsonFrames(line: string): JsonFrameExtraction {
  const direct = asRecord(parseJson(line));
  if (direct) return { frames: [direct], noiseFramed: false, malformedCandidate: false };
  const starts = new Set<number>();
  for (const prefix of ['{"type":"result"', '{"type":"event"']) {
    for (let at = line.indexOf(prefix); at >= 0; at = line.indexOf(prefix, at + 1)) starts.add(at);
  }
  const frames: Record<string, unknown>[] = [];
  let malformed = false;
  for (const start of [...starts].sort((a, b) => a - b)) {
    const end = balancedJsonObjectEnd(line, start);
    if (end === null) { malformed = true; continue; }
    const frame = asRecord(parseJson(line.slice(start, end)));
    if (frame) frames.push(frame);
    else malformed = true;
  }
  return { frames, noiseFramed: frames.length > 0, malformedCandidate: malformed };
}

export function eventPayload(frame: Record<string, unknown>): Record<string, unknown> | null {
  return asString(frame.type, "") === "event" ? asRecord(frame.event) : null;
}

/**
 * Parse the documented Command Code headless NDJSON stream.
 *
 * Outer frames: `{"type":"event","event":{...AgentEvent...}}` and one
 * always-last `{"type":"result","subtype":"success|error|max_turns",...}`.
 * Unknown nested event types are ignored (forward-compatible). The result line
 * is authoritative for usage, finalText, sessionId, and outcome.
 */
export function parseCommandCodeJsonl(stdout: string): ParsedCommandCodeOutput {
  const result: ParsedCommandCodeOutput = {
    sessionId: null,
    subtype: null,
    stopReason: null,
    finalMessage: null,
    messages: [],
    errors: [],
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    costUsd: null,
    toolCalls: [],
  };

  // Provisional usage accumulated from turn/model events; only used if no
  // authoritative result.usage arrives. Never accumulated on top of the total.
  let provisionalUsage: ParsedCommandCodeOutput["usage"] | null = null;
  let resultUsageSeen = false;

  const diagnostics = emptyDiagnostics();
  result.diagnostics = diagnostics;
  let nonEmptyLine = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    nonEmptyLine += 1;
    diagnostics.nonEmptyLines = nonEmptyLine;

    const extraction = extractJsonFrames(line);
    if (extraction.noiseFramed) diagnostics.noiseFramedJsonLines += 1;
    if (extraction.malformedCandidate) diagnostics.malformedFrameLines += 1;
    if (extraction.frames.length === 0) {
      if (!extraction.malformedCandidate) diagnostics.ignoredNoiseLines += 1;
      continue; // non-JSON line: never execution authority
    }

    for (const frame of extraction.frames) {
      const frameType = asString(frame.type, "");
      if (frameType === "result") diagnostics.resultFrames += 1;
      if (frameType === "event") diagnostics.eventFrames += 1;

      if (frameType === "result") {
        const subtype = asString(frame.subtype, "");
        if (subtype !== "success" && subtype !== "error" && subtype !== "max_turns") {
          diagnostics.invalidResultFrames += 1;
          continue;
        }
        diagnostics.validResultFrames += 1;
        diagnostics.lastValidResultLine = nonEmptyLine;
        result.subtype = subtype;
        const sid = asString(frame.sessionId, "");
        if (sid) result.sessionId = sid;
        const stopReason = asString(frame.stopReason, "");
        if (stopReason) result.stopReason = stopReason;
        const finalText = asString(frame.finalText, "");
        if (finalText) {
          result.finalMessage = finalText;
          result.messages.push(finalText);
        }
        if (subtype === "error") {
          const errMsg = readErrorText(frame.error);
          if (errMsg) result.errors.push(errMsg);
        }
        // Authoritative totals: REPLACE any provisional event usage.
        const usage = readUsage(frame.usage);
        if (usage) {
          result.usage = usage;
          resultUsageSeen = true;
        }
        continue;
      }

      if (frameType !== "event") continue; // unknown outer frame: ignore

      const event = eventPayload(frame);
      if (!event) continue;
      const eventType = asString(event.type, "");

      if (eventType === "run_start") {
        const sid = asString(event.sessionId, "");
        if (sid) result.sessionId = sid;
        continue;
      }
      if (eventType === "tool_queued") {
        result.toolCalls.push({
          toolCallId: asString(event.toolCallId, ""),
          toolName: asString(event.toolName, ""),
          args: event.input,
          result: null,
          isError: false,
        });
        continue;
      }
      if (eventType === "tool_completed" || eventType === "tool_errored") {
        const id = asString(event.toolCallId, "");
        const existing = result.toolCalls.find((tc) => id && tc.toolCallId === id);
        const payload = eventType === "tool_completed" ? event.result : event.error;
        const text = typeof payload === "string" ? payload : JSON.stringify(payload ?? "");
        if (existing) {
          existing.result = text;
          existing.isError = eventType === "tool_errored";
        }
        continue;
      }
      // Provisional per-inference usage; only used if the result line is missing
      // (which fails closed anyway). model_request_end only — turn_end totals
      // overlap it and would double-count.
      if (!resultUsageSeen && eventType === "model_request_end") {
        const usage = readUsage(event.usage);
        if (usage) provisionalUsage = provisionalUsage ? addUsage(provisionalUsage, usage) : usage;
      }
      // Unknown nested AgentEvent types are ignored (forward-compatible).
    }
  }
  diagnostics.linesAfterLastValidResult = diagnostics.lastValidResultLine === null
    ? null
    : diagnostics.nonEmptyLines - diagnostics.lastValidResultLine;

  if (!resultUsageSeen && provisionalUsage) result.usage = provisionalUsage;
  return result;
}

export function isCommandCodeUnknownSessionError(stdout: string, stderr: string): boolean {
  const haystack = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  return /unknown\s+session|session\s+not\s+found|session\s+.*\s+not\s+found|no\s+such\s+(session|conversation)|conversation\s+not\s+found|could\s+not\s+resume|cannot\s+resume|invalid\s+session/i.test(
    haystack,
  );
}
