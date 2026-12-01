import { randomBytes } from "node:crypto";
import { workflowStepRuns, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import type { CoreWorkflowToolExecutionResult } from "./core-tool-executor.js";
import { consumeHttpToolResponse, nonEmptyString, readObject, redactSecret, resolveResponseContract, result } from "./http-tool-response.js";
import { fixedHttpTimeout, progressCallbackBase, progressTokenHash, readToolProgressPolicy, ToolProgressError } from "../tools/progress-policy.js";
import { createToolProgressStore } from "../tools/progress-store.js";
import { withToolProgress } from "../tools/progress-monitor.js";
import { httpDispatcher, undiciFetch } from "./http-tool-dispatcher.js";
import { runtimeExecutionLifecycle, type RuntimeExecutionLifecycle, type RuntimeExecutionScope } from "../runtime-execution-lifecycle.js";
import { collectTargetErrorSuffix, collectTargetNotFound, isCollectionTarget404, readCollectTargetContract, withCollectionTarget } from "./collect-target-fallback.js";
export { redactSecret, persistArtifact } from "./http-tool-response.js";

export type HttpWorkflowToolExecutionInput = {
  companyId: string; toolName: string; parameters: unknown; requestId: string;
  stepOutputDir?: string | null; adapterConfig: Record<string, unknown>;
};
export type HttpWorkflowToolExecutionDeps = {
  /** Injected fetch must honor the non-standard `dispatcher` init option
   * (the re-exported undiciFetch does); the global fetch may silently
   * ignore it depending on the Node/undici version. */
  fetchImpl?: typeof fetch;
  resolveSecretValue: (companyId: string, secretId: string, version: number | "latest") => Promise<string>;
  progress?: { db: Db; toolId: string; workflowRunId?: string | null; stepId?: string | null; callbackBaseUrl?: string };
  /** Core passes its native-first selection, including null when no validated authority exists. */
  runtimeScope?: RuntimeExecutionScope | null;
  runtimeLifecycle?: RuntimeExecutionLifecycle;
};
function resolveHeaderAuth(auth: unknown): { headerName: string; secretId: string; version: number | "latest" } | null {
  const cfg = readObject(auth);
  const headerName = nonEmptyString(cfg.headerName);
  const secretId = nonEmptyString(cfg.secretId);
  if (cfg.type !== "header" || !headerName || !/^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(headerName) || !secretId) return null;
  const version = cfg.version;
  if (version !== "latest" && !(typeof version === "number" && Number.isInteger(version) && version > 0)) return null;
  return { headerName, secretId, version };
}
async function withFixedDeadline<T>(timeoutMs: number, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new ToolProgressError(500, "tool_http_timeout");
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  try { return await Promise.race([operation(controller.signal), deadline]); }
  finally { clearTimeout(timer!); }
}
export async function executeHttpWorkflowTool(input: HttpWorkflowToolExecutionInput, deps: HttpWorkflowToolExecutionDeps): Promise<CoreWorkflowToolExecutionResult> {
  const { toolName } = input;
  const config = readObject(input.adapterConfig);
  const invalid = (message: string) => result(toolName, 422, message);
  const url = nonEmptyString(config.url);
  let protocol: string;
  try { protocol = url ? new URL(url).protocol : ""; } catch { protocol = ""; }
  if (!url || !["http:", "https:"].includes(protocol)) return invalid(`Workflow tool "${toolName}" requires an absolute http(s) url`);
  if (config.allowInsecureUrl !== true && protocol !== "https:") {
    return invalid(`Workflow tool "${toolName}" requires an absolute https url (set adapterConfig "allowInsecureUrl" to true to allow http)`);
  }
  if (nonEmptyString(config.method)?.toUpperCase() !== "POST") return invalid(`Workflow tool "${toolName}" only supports POST requests`);
  const auth = resolveHeaderAuth(config.auth);
  if (!auth) return invalid(`Workflow tool "${toolName}" has an invalid header auth configuration`);
  const responseContract = resolveResponseContract(config.response);
  if (!responseContract) return invalid(`Workflow tool "${toolName}" has an invalid response configuration`);
  let token = "";
  let headerValue = "";
  try {
    const policy = readToolProgressPolicy(config);
    const timeoutMs = fixedHttpTimeout(config.timeoutMs);
    // Transport-level waits must not undercut the configured deadline: Node's
    // bundled undici fetch aborts after its default 300s headersTimeout even
    // when the tool allows longer (2026-09-16 shorts-assemble incident). The
    // shared dispatcher disables transport waits; our own deadline machinery
    // (withFixedDeadline / withToolProgress) remains the sole authority.
    const dispatcher = httpDispatcher();
    if (policy && !deps.progress) throw new ToolProgressError(422, "tool_progress_missing_context");
    const callbackBase = policy ? progressCallbackBase(deps.progress?.callbackBaseUrl) : undefined;
    try { headerValue = await deps.resolveSecretValue(input.companyId, auth.secretId, auth.version); }
    catch { /* same bounded auth failure for unavailable/empty secrets */ }
    if (!headerValue) return result(toolName, 403, `Workflow tool "${toolName}" auth secret could not be resolved`);
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json",
      [auth.headerName]: headerValue, "X-Papercompany-Request-Id": input.requestId };
    const directExecution = deps.runtimeScope === undefined && deps.progress?.workflowRunId && deps.progress.stepId
      ? await deps.progress.db.select({ id: workflowStepRuns.id, generation: workflowStepRuns.executionGeneration })
        .from(workflowStepRuns).where(and(eq(workflowStepRuns.workflowRunId, deps.progress.workflowRunId),
          eq(workflowStepRuns.stepId, deps.progress.stepId), eq(workflowStepRuns.lastDispatchRequestId, input.requestId)))
        .limit(1).then(([attempt]) => attempt) : null;
    const runtimeScope = deps.runtimeScope !== undefined ? deps.runtimeScope : directExecution &&
      (deps.runtimeLifecycle ?? runtimeExecutionLifecycle).createScope({
      requestId: input.requestId, executionId: deps.progress!.workflowRunId!, attemptId: directExecution.id,
      executionGeneration: directExecution.generation,
    });
    const operation = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      const collect = readCollectTargetContract(input.parameters);
      const attempt = async (targetUrl: string | null) => {
        const parameters = collect && targetUrl ? withCollectionTarget(input.parameters, collect.inputField, targetUrl)
          : collect ? withCollectionTarget(input.parameters, collect.inputField, collect.primaryUrl) : input.parameters;
        const init = { method: "POST", headers, body: JSON.stringify(parameters ?? {}), signal, dispatcher,
          ...(policy ? { redirect: "error" as const } : {}) };
        const res = deps.fetchImpl
          ? await deps.fetchImpl(url, init as RequestInit)
          : await undiciFetch(url, init) as unknown as Response;
        signal.throwIfAborted();
        const response = await consumeHttpToolResponse(res, input, responseContract, [headerValue, token], signal);
        if (response.body.error) response.body.error = redactSecret(redactSecret(response.body.error, token), headerValue);
        return response;
      };
      const start = async () => {
        const primary = await attempt(null);
        if (!collect || !isCollectionTarget404(primary.body.error)) return primary;
        const attempts = [{ kind: "primary", url: collect.primaryUrl, status: 404 }];
        for (const fallback of collect.fallbacks) {
          const next = await attempt(fallback.url);
          if (next.status === 200) {
            next.body.data = { ...readObject(next.body.data), collectTargetResolution: { kind: fallback.kind, url: fallback.url, retriedPrimary: false } };
            return next;
          }
          if (!isCollectionTarget404(next.body.error)) return next;
          attempts.push({ kind: fallback.kind, url: fallback.url, status: 404 });
        }
        const retry = await attempt(null);
        if (retry.status === 200) {
          retry.body.data = { ...readObject(retry.body.data), collectTargetResolution: { kind: "primary_retry", url: collect.primaryUrl, retriedPrimary: true } };
          return retry;
        }
        if (!isCollectionTarget404(retry.body.error)) return retry;
        attempts.push({ kind: "primary_retry", url: collect.primaryUrl, status: 404 });
        const typed = collectTargetNotFound(collect, attempts);
        retry.body.data = { ...readObject(retry.body.data), collectTargetNotFound: typed };
        retry.body.error = `${retry.body.error ?? "collection target returned 404"} [${collectTargetErrorSuffix(typed)}]`;
        return retry;
      };
      const decision = runtimeScope?.start(start) ?? { kind: "started" as const, value: start() };
      if (decision.kind === "deferred_before_start") return { status: 503 as const, deferredBeforeStart: decision.deferred,
        body: { tool: toolName, source: "core" as const, error: decision.deferred.reasonCode } };
      if (decision.kind === "additional_start_blocked") throw new Error("runtime_additional_start_blocked");
      return await decision.value;
    };
    if (!policy) return await withFixedDeadline(timeoutMs, operation);
    const context = deps.progress!;
    const store = createToolProgressStore(context.db);
    token = randomBytes(32).toString("hex");
    const heartbeat = await store.start({ companyId: input.companyId, toolId: context.toolId, requestId: input.requestId,
      adapterType: "http", workflowRunId: context.workflowRunId, stepId: context.stepId }, policy, progressTokenHash(token));
    headers["X-Papercompany-Progress-Version"] = "1";
    headers["X-Papercompany-Execution-Id"] = heartbeat.id;
    headers["X-Papercompany-Progress-Url"] = `${callbackBase}/api/companies/${input.companyId}/tool-executions/${heartbeat.id}/progress`;
    headers["X-Papercompany-Progress-Token"] = token;
    return await withToolProgress({ store, heartbeat, operation,
      succeeded: (value) => value.status === 200 || Boolean(value.deferredBeforeStart) });
  } catch (error) {
    if (error instanceof ToolProgressError && error.status === 422) return invalid(error.reason);
    const timeout = error instanceof ToolProgressError && error.reason === "tool_http_timeout" ||
      error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name);
    const detail = error instanceof ToolProgressError && error.reason.startsWith("tool_progress_")
      ? error.reason : timeout ? "request timed out" : "request failed";
    return result(toolName, 500, `Workflow tool "${toolName}" ${detail} (request id: ${input.requestId})`);
  }
}
