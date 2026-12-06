import { asNumber, asString, parseJson, parseObject } from "@paperwork/adapter-utils/server-utils";

export type PiCostPricingStatus = "measured" | "zero" | "partial" | "unknown";

interface ParsedPiOutput {
  sessionId: string | null;
  messages: string[];
  errors: string[];
  truncated: boolean;
  lastStopReason: string | null;
  costPricingStatus: PiCostPricingStatus;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    peakTurnContextTokens?: number;
    lastTurnContextTokens?: number;
    costUsd: number | null;
  };
  finalMessage: string | null;
  toolCalls: Array<{ toolCallId: string; toolName: string; args: unknown; result: string | null; isError: boolean }>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

// Tool results can embed unbounded command or file output (hundreds of KB in
// one JSONL event). Execution consumers only match tool calls by id and count
// them — never read the result body — so cap what the parsed record stores
// instead of duplicating multi-hundred-KB strings through JSON.stringify.
// Usage/cost/error extraction reads structured fields, not this text.
const TOOL_RESULT_TEXT_CAP_CHARS = 8_192;

function capToolResultText(text: string): string {
  if (typeof text !== "string" || text.length <= TOOL_RESULT_TEXT_CAP_CHARS) return text;
  const omitted = text.length - TOOL_RESULT_TEXT_CAP_CHARS;
  return `${text.slice(0, TOOL_RESULT_TEXT_CAP_CHARS)}\n[paperclip] truncated ${omitted} chars of tool result output`;
}

function serializeToolResult(result: unknown): string {
  return capToolResultText(typeof result === "string" ? result : JSON.stringify(result));
}

function isWellShapedContent(content: unknown): content is string | Array<{ type: string; text?: string }> {
  if (typeof content === "string") return true;
  return Array.isArray(content) && content.every((part) => {
    const item = asRecord(part);
    if (!item || typeof item.type !== "string") return false;
    return item.type === "text" ? typeof item.text === "string"
      : item.text === undefined || typeof item.text === "string";
  });
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => asRecord(part)?.type === "text" && typeof asRecord(part)?.text === "string")
    .map((part) => (asRecord(part)!.text as string))
    .join("");
}

function updateTurnContextUsage(usage: ParsedPiOutput["usage"], inputTokens: number, cacheReadTokens: number): void {
  const turnContextTokens = inputTokens + cacheReadTokens;
  if (!Number.isFinite(turnContextTokens) || turnContextTokens <= 0) return;
  usage.peakTurnContextTokens = Math.max(usage.peakTurnContextTokens ?? 0, turnContextTokens);
  usage.lastTurnContextTokens = turnContextTokens;
}

export function parsePiJsonl(stdout: string): ParsedPiOutput {
  const result: ParsedPiOutput = {
    sessionId: null,
    messages: [],
    errors: [],
    truncated: false,
    lastStopReason: null,
    costPricingStatus: "unknown",
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: null },
    finalMessage: null,
    toolCalls: [],
  };

  let currentToolCall: { toolCallId: string; toolName: string; args: unknown } | null = null;
  let usageRecordCount = 0;
  let pricedUsageRecordCount = 0;
  const structuredErrors: Array<{ message: string; recoverableTurn: boolean }> = [];
  const addReportedCost = (usage: Record<string, unknown>): void => {
    usageRecordCount += 1;
    const cost = asRecord(usage.cost);
    const rawCost = cost ? cost.total ?? usage.costUsd : usage.costUsd;
    const costUsd = asNumber(rawCost, Number.NaN);
    if (!Number.isFinite(costUsd)) return;
    pricedUsageRecordCount += 1;
    result.usage.costUsd = (result.usage.costUsd ?? 0) + costUsd;
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const event = parseJson(line);
    if (!event) continue;

    const eventType = asString(event.type, "");

    // RPC protocol & start lifecycle events
    if (eventType === "response" || eventType === "extension_ui_request" || eventType === "extension_ui_response" || eventType === "extension_error" || eventType === "agent_start" || eventType === "turn_start") continue;

    if (eventType === "agent_end") {
      const messages = event.messages as Array<Record<string, unknown>> | undefined;
      if (messages && messages.length > 0) {
        const lastMessage = messages[messages.length - 1];
        if (lastMessage?.role === "assistant") {
          const content = lastMessage.content as string | Array<{ type: string; text?: string }>;
          result.finalMessage = extractTextContent(content);
          const endStop = asString(lastMessage.stopReason, "").trim().toLowerCase();
          if ((endStop === "length" || endStop === "max_tokens") && !result.truncated) {
            result.lastStopReason = endStop;
            result.truncated = true;
            const errorMessage = asString(lastMessage.errorMessage, "").trim();
            structuredErrors.push({
              message: errorMessage || `Pi assistant turn truncated with stopReason=${endStop} (output token limit reached).`,
              recoverableTurn: true,
            });
          } else if (result.lastStopReason == null && endStop) {
            result.lastStopReason = endStop;
          }
        }
      }
      continue;
    }

    if (eventType === "auto_retry_end") {
      if (event.success !== true) {
        const finalError = asString(event.finalError, "").trim();
        structuredErrors.push({
          message: finalError || "Pi exhausted automatic retries without producing a response.",
          recoverableTurn: false,
        });
      }
      continue;
    }

    if (eventType === "error") {
      const message = asString(event.message, "").trim();
      if (message) structuredErrors.push({ message, recoverableTurn: false });
      continue;
    }

    // Turn lifecycle
    if (eventType === "turn_end") {
      const message = asRecord(event.message);
      if (message) {
        const status = asString(message.status, "").trim().toLowerCase();
        const stopReason = asString(message.stopReason, "").trim().toLowerCase();
        if (message.role === "assistant" || stopReason) {
          result.lastStopReason = stopReason || result.lastStopReason;
        }
        const aborted = status === "aborted" || stopReason === "aborted";
        const turnFailed = status === "error" || stopReason === "error";
        const truncated = stopReason === "length" || stopReason === "max_tokens";
        if (aborted || turnFailed || truncated) {
          if (truncated) result.truncated = true;
          const errorMessage = asString(message.errorMessage, "").trim();
          structuredErrors.push({
            message: errorMessage || (truncated && !aborted && !turnFailed
              ? `Pi assistant turn truncated with stopReason=${stopReason} (output token limit reached).`
              : `Pi assistant turn failed${stopReason ? ` with stopReason=${stopReason}` : ""}.`),
            recoverableTurn: !aborted,
          });
        } else if (message.role === "assistant" && message.stopReason === "stop"
          && status !== "error" && isWellShapedContent(message.content)) {
          // Only a later assistant stop proves that pending provider-turn errors recovered.
          // Top-level and exhausted-retry failures, and aborted turns, remain sticky.
          result.truncated = false;
          for (let index = structuredErrors.length - 1; index >= 0; index -= 1) {
            if (structuredErrors[index]!.recoverableTurn) structuredErrors.splice(index, 1);
          }
        }

        const text = extractTextContent(message.content);
        if (text) {
          result.finalMessage = text;
          result.messages.push(text);
        }
        
        // Extract usage and cost from assistant message
        const usage = asRecord(message.usage);
        if (usage) {
          const inputTokens = asNumber(usage.input, 0);
          const cacheReadTokens = asNumber(usage.cacheRead, 0);
          result.usage.inputTokens += inputTokens;
          result.usage.outputTokens += asNumber(usage.output, 0);
          result.usage.cachedInputTokens += cacheReadTokens;
          updateTurnContextUsage(result.usage, inputTokens, cacheReadTokens);
          
          // Pi stores cost in usage.cost.total (and broken down in usage.cost.input, etc.)
          addReportedCost(usage);
        }
      }
      
      // Tool results are in toolResults array
      const toolResults = event.toolResults as Array<Record<string, unknown>> | undefined;
      if (toolResults) {
        for (const tr of toolResults) {
          const toolCallId = asString(tr.toolCallId, "");
          const content = tr.content;
          const isError = tr.isError === true;
          
          // Find matching tool call by toolCallId
          const existingCall = result.toolCalls.find((tc) => tc.toolCallId === toolCallId);
          if (existingCall) {
            existingCall.result = serializeToolResult(content);
            existingCall.isError = isError;
          }
        }
      }
      continue;
    }

    // Message updates (streaming)
    if (eventType === "message_update") {
      const assistantEvent = asRecord(event.assistantMessageEvent);
      if (assistantEvent) {
        const msgType = asString(assistantEvent.type, "");
        if (msgType === "text_delta") {
          const delta = asString(assistantEvent.delta, "");
          if (delta) {
            // Append to last message or create new
            if (result.messages.length === 0) {
              result.messages.push(delta);
            } else {
              result.messages[result.messages.length - 1] += delta;
            }
          }
        }
      }
      continue;
    }

    // Tool execution
    if (eventType === "tool_execution_start") {
      const toolCallId = asString(event.toolCallId, "");
      const toolName = asString(event.toolName, "");
      currentToolCall = { toolCallId, toolName, args: event.args };
      result.toolCalls.push({ toolCallId, toolName, args: event.args, result: null, isError: false });
      continue;
    }

    if (eventType === "tool_execution_end") {
      const toolCallId = asString(event.toolCallId, "");
      // Find the tool call by toolCallId (not toolName, to handle multiple calls to same tool)
      const existingCall = result.toolCalls.find((tc) => tc.toolCallId === toolCallId);
      if (existingCall) {
        existingCall.result = serializeToolResult(event.result);
        existingCall.isError = event.isError === true;
      }
      currentToolCall = null;
      continue;
    }

    // Usage tracking if available in the event (fallback for standalone usage events)
    if (eventType === "usage" || event.usage) {
      const usage = asRecord(event.usage);
      if (usage) {
        // Support both Pi format (input/output/cacheRead) and generic format (inputTokens/outputTokens/cachedInputTokens)
        const inputTokens = asNumber(usage.inputTokens ?? usage.input, 0);
        const cacheReadTokens = asNumber(usage.cachedInputTokens ?? usage.cacheRead, 0);
        result.usage.inputTokens += inputTokens;
        result.usage.outputTokens += asNumber(usage.outputTokens ?? usage.output, 0);
        result.usage.cachedInputTokens += cacheReadTokens;
        updateTurnContextUsage(result.usage, inputTokens, cacheReadTokens);
        
        // Cost may be in usage.costUsd (direct) or usage.cost.total (Pi format)
        addReportedCost(usage);
      }
    }
  }

  if (pricedUsageRecordCount > 0) {
    result.costPricingStatus = pricedUsageRecordCount < usageRecordCount ? "partial" : (result.usage.costUsd ?? 0) === 0 ? "zero" : "measured";
  }
  result.errors = structuredErrors.map(({ message }) => message);
  return result;
}

export function isPiUnknownSessionError(stdout: string, stderr: string): boolean {
  const haystack = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");

  return /unknown\s+session|session\s+not\s+found|session\s+.*\s+not\s+found|no\s+session/i.test(haystack);
}
