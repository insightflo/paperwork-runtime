import type { DeferredBeforeStart, RuntimeExecutionIdentity } from "../runtime-execution-lifecycle.js";

/** Namespace separator between plugin ID and tool name (`<pluginId>:<toolName>`). */
export const TOOL_NAMESPACE_SEPARATOR = ":";

/** Native run context passed when an agent invokes a workflow/plugin tool. */
export interface ToolRunContext {
  agentId: string;
  runId: string;
  companyId: string;
  projectId: string;
}

/** Native tool handler result shape matching JSON-RPC `executeTool` responses. */
export interface ToolResult {
  content?: string;
  data?: unknown;
  error?: string;
}

/** JSON-RPC 2.0 request/response identifier. */
export type ToolRpcId = string | number;

/** JSON-RPC 2.0 error payload carried in failed tool outcomes. */
export interface ToolRpcError<TData = unknown> {
  readonly code: number;
  readonly message: string;
  readonly data?: TData;
}

/** JSON-RPC 2.0 response envelope for tool execution outcomes. */
export type ToolRpcResponse<TResult = unknown, TData = unknown> =
  | { readonly jsonrpc: "2.0"; readonly id: ToolRpcId; readonly result: TResult; readonly error?: never }
  | { readonly jsonrpc: "2.0"; readonly id: ToolRpcId | null; readonly result?: never; readonly error: ToolRpcError<TData> };

/** Settled or uncertain outcome of an observed tool invocation. */
export type ToolOutcome =
  | { kind: "result"; result: ToolResult; response: ToolRpcResponse }
  | { kind: "error"; error: ToolRpcError; response: ToolRpcResponse }
  | { kind: "unknown" };

/** Consumer-facing observation handle for a retained tool invocation. */
export type ObservedTool =
  | { kind: "definitely_unsent" }
  | {
      kind: "sent_or_unknown";
      initial: Promise<ToolResult>;
      actual: Promise<ToolOutcome>;
      state(): "pending" | "settled" | "unknown";
      acknowledge(): boolean;
    };

/** Native observation result returned when routing a retained tool execution. */
export type ObservedToolExecution = {
  pluginId: string;
  toolName: string;
  identity: RuntimeExecutionIdentity;
} & (
  | { kind: "deferred_before_start"; deferredBeforeStart: DeferredBeforeStart }
  | { kind: "definitely_unsent" }
  | { kind: "sent_or_unknown"; observation: Extract<ObservedTool, { kind: "sent_or_unknown" }> }
);
