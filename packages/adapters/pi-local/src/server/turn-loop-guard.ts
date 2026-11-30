import { createHash } from "node:crypto";
import { asNumber } from "@paperclipai/adapter-utils/server-utils";
import {
  PiPerCallTimeFuse,
  PI_PER_CALL_TIME_FUSE_ERROR_CODE,
  type PiPerCallTimeFuseOptions,
} from "./per-call-time-fuse.js";
import { isPiSafeObservationTool } from "./safe-observation-tools.js";
import { AnonymousToolCallKeys } from "./anonymous-tool-calls.js";

export {
  DEFAULT_PI_PER_CALL_TIME_FUSE_BUDGET_MS,
  PI_PER_CALL_TIME_FUSE_ERROR_CODE,
  buildPiPerCallTimeFuseMessage,
  resolvePiPerCallTimeFuseConfig,
} from "./per-call-time-fuse.js";
export type { PiPerCallClock, PiPerCallTimeFuseConfig, PiPerCallTimeFuseOptions } from "./per-call-time-fuse.js";

export const DEFAULT_PI_MAX_TURNS = 60;
export const PI_TURN_BUDGET_EXCEEDED_ERROR_CODE = "turn_budget_exceeded" as const;
export const PI_NO_PROGRESS_LOOP_ERROR_CODE = "no_progress_loop" as const;
export const DEFAULT_PI_NO_PROGRESS_REPEAT_LIMIT = 4;
export const PI_TURN_BUDGET_WRAP_UP_FRACTION = 0.8;

export type PiTurnLoopErrorCode =
  | typeof PI_TURN_BUDGET_EXCEEDED_ERROR_CODE
  | typeof PI_NO_PROGRESS_LOOP_ERROR_CODE
  | typeof PI_PER_CALL_TIME_FUSE_ERROR_CODE;

export interface PiTurnLoopGuardAbort {
  errorCode: PiTurnLoopErrorCode;
  message: string;
  toolName?: string;
}

export type PiTurnLoopGuardAction =
  | { type: "steer"; message: string }
  | { type: "abort"; abort: PiTurnLoopGuardAbort };

export function resolvePiMaxTurns(config: Record<string, unknown>): number {
  const raw = config.maxTurns ?? config.maxTurnsPerRun;
  if (raw === undefined || raw === null) return DEFAULT_PI_MAX_TURNS;
  const parsed = asNumber(raw, Number.NaN);
  if (!Number.isFinite(parsed)) return DEFAULT_PI_MAX_TURNS;
  return Math.max(0, Math.floor(parsed));
}

export function buildPiTurnBudgetExceededMessage(maxTurns: number): string {
  return `Pi reached the Paperwork turn budget of ${maxTurns} turns and was aborted`;
}

export function buildPiTurnBudgetWrapUpSteerMessage(turnStartCount: number, maxTurns: number): string {
  return `[Paperwork runtime notice] Turn ${turnStartCount} of the ${maxTurns}-turn safety budget. Persist intermediate artifacts and progress now, then wrap up cleanly within the remaining turns. This is a non-fatal wrap-up steer; the runtime will abort only at the last-resort safety fuse.`;
}

export function buildPiNoProgressLoopMessage(toolName: string, repeatLimit: number): string {
  return `Pi aborted because tool "${toolName}" repeated the same failing or non-progressing call ${repeatLimit} consecutive times without diverse progress`;
}

type JsonObject = Record<string, unknown>;

function asRecord(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function readString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  const record = asRecord(value);
  if (!record) return value ?? null;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, stableValue(record[key])]),
  );
}

function hashValue(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(stableValue(value)) ?? "null")
    .digest("hex");
}

function textSnippet(value: unknown, maxLength = 240): string {
  const raw = typeof value === "string"
    ? value
    : value === undefined || value === null
      ? ""
      : JSON.stringify(stableValue(value)) ?? "null";
  return raw.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

export class PiTurnLoopGuard {
  private readonly maxTurns: number;
  private readonly repeatLimit: number;
  private readonly timeFuse: PiPerCallTimeFuse | null;
  private turnStartCount = 0;
  private wrapUpSteerSent = false;
  private aborted = false;
  private onTimeFuseAbort: ((abort: PiTurnLoopGuardAbort) => void) | null = null;
  private readonly pendingToolCalls = new Map<string, { toolName: string; argsHash: string }>();
  private readonly anonymousToolCalls = new AnonymousToolCallKeys();
  private lastFailingToolSignature: string | null = null;
  private consecutiveIdenticalFailingToolCount = 0;
  private lastObservationSignature: string | null = null;
  private consecutiveIdenticalObservationCount = 0;
  private currentTurnToolSignatures: string[] = [];
  private currentTurnErrorToolNames: string[] = [];
  private lastErrorTurnFingerprint: string | null = null;
  private consecutiveIdenticalErrorTurnCount = 0;

  constructor(options: { maxTurns: number; repeatLimit?: number; timeFuse?: PiPerCallTimeFuseOptions }) {
    this.maxTurns = Math.max(0, Math.floor(options.maxTurns));
    this.repeatLimit = Math.max(1, Math.floor(options.repeatLimit ?? DEFAULT_PI_NO_PROGRESS_REPEAT_LIMIT));
    this.timeFuse = options.timeFuse ? new PiPerCallTimeFuse(options.timeFuse) : null;
  }

  beginAttempt(
    attemptId: string,
    onTimeFuseAbort: ((abort: PiTurnLoopGuardAbort) => void) | null = null,
  ): void {
    this.endAttempt();
    this.timeFuse?.beginAttempt(attemptId, (abort) => {
      const action = this.abort(abort);
      this.onTimeFuseAbort?.(action.abort);
    });
    this.onTimeFuseAbort = onTimeFuseAbort;
  }

  endAttempt(): void {
    this.timeFuse?.endAttempt();
    this.pendingToolCalls.clear();
    this.anonymousToolCalls.clear();
    this.onTimeFuseAbort = null;
  }

  observeLine(line: string): PiTurnLoopGuardAction | null {
    if (this.aborted) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    const event = asRecord(parsed);
    if (!event) return null;

    switch (event.type) {
      case "turn_start":
        return this.observeTurnStart();
      case "tool_execution_start":
        this.observeToolExecutionStart(event);
        return null;
      case "tool_execution_end":
        return this.observeToolExecutionEnd(event);
      case "turn_end":
        return this.observeTurnEnd();
      default:
        return null;
    }
  }

  private observeTurnStart(): PiTurnLoopGuardAction | null {
    this.turnStartCount += 1;
    if (this.maxTurns <= 0) return null;
    if (this.turnStartCount > this.maxTurns) {
      return this.abort({
        errorCode: PI_TURN_BUDGET_EXCEEDED_ERROR_CODE,
        message: buildPiTurnBudgetExceededMessage(this.maxTurns),
      });
    }
    const wrapUpTurn = Math.ceil(this.maxTurns * PI_TURN_BUDGET_WRAP_UP_FRACTION);
    if (this.wrapUpSteerSent || this.turnStartCount < wrapUpTurn) return null;
    this.wrapUpSteerSent = true;
    return {
      type: "steer",
      message: buildPiTurnBudgetWrapUpSteerMessage(this.turnStartCount, this.maxTurns),
    };
  }

  private observeToolExecutionStart(event: JsonObject): void {
    const toolName = readString(event.toolName, "unknown").trim() || "unknown";
    const explicitCallId = readString(event.toolCallId).trim();
    const key = explicitCallId || this.anonymousToolCalls.start(toolName);
    this.pendingToolCalls.set(key, {
      toolName,
      argsHash: hashValue(event.args ?? null),
    });
    this.timeFuse?.start(key, toolName);
  }

  private observeToolExecutionEnd(event: JsonObject): PiTurnLoopGuardAction | null {
    const endToolName = readString(event.toolName).trim() || "unknown";
    const key = readString(event.toolCallId).trim()
      || this.anonymousToolCalls.end(endToolName)
      || `tool:${endToolName}`;
    this.timeFuse?.end(key);
    const pending = this.pendingToolCalls.get(key) ?? null;
    this.pendingToolCalls.delete(key);
    const toolName = (readString(event.toolName).trim() || pending?.toolName || "unknown");
    const argsHash = pending?.argsHash ?? hashValue(event.args ?? null);
    const isError = event.isError === true;
    const errorSnippetHash = isError
      ? hashValue(textSnippet(event.result ?? event.error ?? event.content ?? ""))
      : "";
    const signature = [toolName, argsHash, isError ? "error" : "ok", errorSnippetHash].join("\n");
    this.currentTurnToolSignatures.push(signature);

    if (!isError) {
      this.lastFailingToolSignature = null;
      this.consecutiveIdenticalFailingToolCount = 0;
      if (!isPiSafeObservationTool(toolName) || event.result === undefined) {
        this.lastObservationSignature = null;
        this.consecutiveIdenticalObservationCount = 0;
        return null;
      }
      const observationSignature = [toolName.trim().toLowerCase(), argsHash, hashValue(event.result)].join("\n");
      if (observationSignature === this.lastObservationSignature) {
        this.consecutiveIdenticalObservationCount += 1;
      } else {
        this.lastObservationSignature = observationSignature;
        this.consecutiveIdenticalObservationCount = 1;
      }
      if (this.consecutiveIdenticalObservationCount < this.repeatLimit) return null;
      return this.abortNoProgressLoop(toolName);
    }

    this.lastObservationSignature = null;
    this.consecutiveIdenticalObservationCount = 0;
    this.currentTurnErrorToolNames.push(toolName);
    if (signature === this.lastFailingToolSignature) {
      this.consecutiveIdenticalFailingToolCount += 1;
    } else {
      this.lastFailingToolSignature = signature;
      this.consecutiveIdenticalFailingToolCount = 1;
    }
    if (this.consecutiveIdenticalFailingToolCount < this.repeatLimit) return null;
    return this.abortNoProgressLoop(toolName);
  }

  private observeTurnEnd(): PiTurnLoopGuardAction | null {
    const signatures = this.currentTurnToolSignatures;
    const errorToolNames = this.currentTurnErrorToolNames;
    this.currentTurnToolSignatures = [];
    this.currentTurnErrorToolNames = [];

    if (signatures.length === 0 || errorToolNames.length === 0) {
      this.lastErrorTurnFingerprint = null;
      this.consecutiveIdenticalErrorTurnCount = 0;
      return null;
    }

    const fingerprint = hashValue(signatures.join("\n---\n"));
    if (fingerprint === this.lastErrorTurnFingerprint) {
      this.consecutiveIdenticalErrorTurnCount += 1;
    } else {
      this.lastErrorTurnFingerprint = fingerprint;
      this.consecutiveIdenticalErrorTurnCount = 1;
    }
    if (this.consecutiveIdenticalErrorTurnCount < this.repeatLimit) return null;
    return this.abortNoProgressLoop(errorToolNames[0] ?? "unknown");
  }

  private abortNoProgressLoop(toolName: string): PiTurnLoopGuardAction {
    return this.abort({
      errorCode: PI_NO_PROGRESS_LOOP_ERROR_CODE,
      message: buildPiNoProgressLoopMessage(toolName, this.repeatLimit),
      toolName,
    });
  }

  private abort(abort: PiTurnLoopGuardAbort): { type: "abort"; abort: PiTurnLoopGuardAbort } {
    this.timeFuse?.cancelAll();
    this.aborted = true;
    return { type: "abort", abort };
  }
}
