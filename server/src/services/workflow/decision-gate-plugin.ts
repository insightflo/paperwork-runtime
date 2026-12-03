import { lookup as dnsLookup } from "node:dns/promises";
import type { CheckpointCoarseAction, CheckpointEvidenceEnvelope } from "./checkpoint-evidence.js";
import { redactEvidenceString } from "./checkpoint-evidence.js";
import { normalizeProposedOptions, type DecisionGateProposedOption } from "./decision-gate-a-options.js";

export type DecisionGateAction = CheckpointCoarseAction;

export interface DecisionGateVerdict {
  action: DecisionGateAction; reason: string; backoffMinutes?: number;
  proposedActionSummary?: string; confidence?: number; proposedOptions?: DecisionGateProposedOption[];
  providerId: string; latencyMs: number; shadow: boolean;
}

export interface DecisionGateProvider {
  id: string;
  decide(input: { gate: "A" | "C"; evidence: CheckpointEvidenceEnvelope; maxAttempts: number; signal?: AbortSignal }):
    Promise<Omit<DecisionGateVerdict, "providerId" | "latencyMs" | "shadow">>;
}
const ACTIONS: readonly DecisionGateAction[] =
  ["continue", "rerun_step", "reopen_issue", "adopt_artifacts", "close", "wait", "escalate"];
async function runWithTimeout<T>(
  timeoutMs: number, outerSignal: AbortSignal | undefined, timeoutMessage: string,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal?.aborted) onOuterAbort();
  else outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(timeoutMessage);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}
function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactEvidenceString(raw).slice(0, 240);
}
function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
function normalizeProviderVerdict(raw: Omit<DecisionGateVerdict, "providerId" | "latencyMs" | "shadow">) {
  const value = raw as Partial<Omit<DecisionGateVerdict, "providerId" | "latencyMs" | "shadow">>;
  if (!ACTIONS.includes(value.action as DecisionGateAction)) return null;
  const confidence = typeof value.confidence === "number" && Number.isFinite(value.confidence)
    && value.confidence >= 0 && value.confidence <= 1 ? value.confidence : undefined;
  const backoffMinutes = finitePositive(value.backoffMinutes);
  const proposedOptions = normalizeProposedOptions(value.proposedOptions);
  return {
    action: value.action as DecisionGateAction,
    reason: typeof value.reason === "string" && value.reason.trim()
      ? redactEvidenceString(value.reason) : "provider returned no reason",
    ...(backoffMinutes !== undefined ? { backoffMinutes } : {}),
    ...(typeof value.proposedActionSummary === "string" && value.proposedActionSummary.trim()
      ? { proposedActionSummary: redactEvidenceString(value.proposedActionSummary) } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(proposedOptions ? { proposedOptions } : {}),
  };
}

export async function evaluateDecisionGate(input: {
  gate: "A" | "C"; evidence: CheckpointEvidenceEnvelope; provider: DecisionGateProvider;
  maxAttempts: number; mode?: "off" | "shadow" | "on"; timeoutMs?: number; signal?: AbortSignal;
}): Promise<DecisionGateVerdict> {
  const mode = input.mode ?? "on";
  const shadow = mode === "shadow";
  const started = Date.now();
  const base = { providerId: input.provider.id, shadow };
  if (mode === "off") {
    return { ...base, action: "escalate", reason: "decision gate mode is off; failing closed", latencyMs: 0 };
  }
  const finish = (verdict: Omit<DecisionGateVerdict, "providerId" | "latencyMs" | "shadow">): DecisionGateVerdict => ({
    ...base, ...verdict, latencyMs: Math.max(0, Date.now() - started),
  });
  try {
    const raw = await runWithTimeout(input.timeoutMs ?? 8_000, input.signal, "decision_gate_timeout",
      (signal) => input.provider.decide({
        gate: input.gate,
        evidence: input.evidence,
        maxAttempts: input.maxAttempts,
        signal,
      }));
    const normalized = normalizeProviderVerdict(raw);
    if (!normalized) {
      return finish({ action: "escalate", reason: "decision gate provider returned an invalid action; failing closed" });
    }
    if (input.evidence.attempts.retryCount >= input.maxAttempts
      && (normalized.action === "continue" || normalized.action === "rerun_step")) {
      return finish({
        ...normalized,
        action: "escalate",
        reason: `decision_gate_max_attempts_fuse: retryCount ${input.evidence.attempts.retryCount} `
          + `>= maxAttempts ${input.maxAttempts}; provider proposed ${normalized.action}`,
      });
    }
    return finish(normalized);
  } catch (error) {
    return finish({ action: "escalate", reason: `decision gate provider failed closed: ${errorText(error)}` });
  }
}

export interface DecisionGateEwmaEntry { samples: number; successes: number; ewma: number }

export type DecisionGateEwmaLedger = Record<string, DecisionGateEwmaEntry>;
function readEwmaEntry(value: unknown): DecisionGateEwmaEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (!Number.isSafeInteger(row.samples) || !Number.isSafeInteger(row.successes) || typeof row.ewma !== "number"
    || !Number.isFinite(row.ewma) || row.ewma < 0 || row.ewma > 1) return null;
  const samples = Math.max(0, row.samples as number);
  return { samples, successes: Math.min(samples, Math.max(0, row.successes as number)), ewma: row.ewma };
}

export function updateDecisionGateEwma(
  ledger: DecisionGateEwmaLedger | null | undefined,
  update: { gate: "A" | "C"; action: DecisionGateAction; success: boolean; alpha?: number },
): DecisionGateEwmaLedger {
  const next: DecisionGateEwmaLedger = {};
  for (const [key, value] of Object.entries(ledger ?? {})) {
    const entry = readEwmaEntry(value);
    if (entry) next[key] = entry;
  }
  const key = `${update.gate}:${update.action}`;
  const prior = readEwmaEntry(ledger?.[key]) ?? { samples: 0, successes: 0, ewma: 0 };
  const alpha = typeof update.alpha === "number" && Number.isFinite(update.alpha) && update.alpha > 0 && update.alpha <= 1
    ? update.alpha : 0.2;
  const outcome = update.success ? 1 : 0;
  const ewma = prior.samples === 0 ? outcome : alpha * outcome + (1 - alpha) * prior.ewma;
  next[key] = { samples: prior.samples + 1, successes: prior.successes + (update.success ? 1 : 0), ewma };
  return next;
}

export interface CollectTargetUrlValidation {
  ok: boolean; status: number | null; method: "HEAD" | "GET" | "BLOCKED";
  reason: string; finalUrl?: string;
}

export type CollectTargetLookupFn = (hostname: string) => Promise<
  Array<{ address: string; family?: number }> | { address: string; family?: number }
>;
function ipv4Parts(host: string): number[] | null {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
  const parts = host.split(".").map((part) => Number(part));
  return parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}
function privateIpv4Parts(parts: number[]): boolean {
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}
function parseIpv6(hostInput: string): number[] | null {
  let host = hostInput.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const ipv4Tail = host.match(/\d+\.\d+\.\d+\.\d+$/);
  if (ipv4Tail) {
    const parts = ipv4Parts(ipv4Tail[0]);
    if (!parts) return null;
    const high = ((parts[0] << 8) | parts[1]).toString(16);
    const low = ((parts[2] << 8) | parts[3]).toString(16);
    host = `${host.slice(0, host.length - ipv4Tail[0].length)}${high}:${low}`;
  }
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (half: string) => half ? half.split(":") : [];
  const left = parseHalf(halves[0] ?? "");
  const right = parseHalf(halves[1] ?? "");
  const groups = [...left, ...right];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  return [...left, ...Array<string>(missing).fill("0"), ...right].map((group) => Number.parseInt(group, 16));
}
function privateIpv6Parts(parts: number[]): boolean {
  if (parts.every((part, index) => part === (index === 7 ? 1 : 0))) return true;
  if (parts.every((part) => part === 0)) return true;
  if ((parts[0] & 0xfe00) === 0xfc00 || (parts[0] & 0xffc0) === 0xfe80) return true;
  if (parts.slice(0, 5).every((part) => part === 0) && parts[5] === 0xffff) {
    return privateIpv4Parts([parts[6] >> 8, parts[6] & 255, parts[7] >> 8, parts[7] & 255]);
  }
  return false;
}
function literalIpSafetyProblem(hostname: string): string | null {
  const ipv4 = ipv4Parts(hostname);
  if (ipv4) return privateIpv4Parts(ipv4) ? "ssrf_private_ip_blocked" : null;
  const ipv6 = parseIpv6(hostname);
  if (ipv6) return privateIpv6Parts(ipv6) ? "ssrf_private_ip_blocked" : null;
  return null;
}
async function defaultLookup(hostname: string) {
  return dnsLookup(hostname, { all: true, verbatim: true });
}
async function hostSafetyProblem(hostnameInput: string, lookupFn: CollectTargetLookupFn): Promise<string | null> {
  const hostname = hostnameInput.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost")) return "ssrf_localhost_blocked";
  const literalProblem = literalIpSafetyProblem(hostname);
  if (literalProblem) return literalProblem;
  if (ipv4Parts(hostname) || parseIpv6(hostname)) return null;
  let answers: Array<{ address: string; family?: number }>;
  try {
    const resolved = await lookupFn(hostname);
    answers = Array.isArray(resolved) ? resolved : [resolved];
  } catch {
    return "dns_resolution_failed";
  }
  if (answers.length === 0) return "dns_resolution_failed";
  for (const answer of answers) {
    const host = answer.address.replace(/^\[|\]$/g, "").toLowerCase();
    if (literalIpSafetyProblem(host)) return "ssrf_private_resolved_ip_blocked";
  }
  return null;
}

export async function validateCollectTargetUrl(input: {
  url: string; timeoutMs?: number; fetchFn?: typeof fetch; lookupFn?: CollectTargetLookupFn;
  signal?: AbortSignal; maxRedirects?: number;
}): Promise<CollectTargetUrlValidation> {
  const fetchFn = input.fetchFn ?? fetch;
  const lookupFn = input.lookupFn ?? defaultLookup;
  const maxRedirects = input.maxRedirects ?? 5;
  let attemptedMethod: "HEAD" | "GET" = "HEAD";
  const blocked = (reason: string): CollectTargetUrlValidation => ({ ok: false, status: null, method: "BLOCKED", reason });
  const safetyCache = new Map<string, string | null>();
  const urlProblem = async (url: URL): Promise<string | null> => {
    if (url.protocol !== "http:" && url.protocol !== "https:") return "ssrf_scheme_blocked";
    if (url.username || url.password) return "ssrf_userinfo_blocked";
    const key = url.hostname.toLowerCase();
    if (!safetyCache.has(key)) safetyCache.set(key, await hostSafetyProblem(key, lookupFn));
    return safetyCache.get(key) ?? null;
  };
  const validate = async (signal: AbortSignal): Promise<CollectTargetUrlValidation> => {
    let start: URL;
    try {
      start = new URL(input.url);
    } catch {
      return blocked("invalid_url");
    }
    const request = async (method: "HEAD" | "GET", startUrl: URL) => {
      attemptedMethod = method;
      let current = startUrl;
      for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
        const problem = await urlProblem(current);
        if (problem) return { kind: "blocked" as const, reason: problem };
        let response: Response;
        try {
          response = await fetchFn(current, {
            method,
            redirect: "manual",
            signal,
            ...(method === "GET" ? { headers: { Range: "bytes=0-0" } } : {}),
          });
        } catch (error) {
          return { kind: "error" as const, reason: `fetch_failed: ${errorText(error)}` };
        }
        if (response.status < 300 || response.status >= 400) {
          return { kind: "response" as const, response, finalUrl: current.toString() };
        }
        const location = typeof response.headers?.get === "function" ? response.headers.get("location") : null;
        if (!location) return { kind: "response" as const, response, finalUrl: current.toString() };
        try {
          current = new URL(location, current);
        } catch {
          return { kind: "error" as const, reason: "invalid_redirect_location" };
        }
      }
      return { kind: "error" as const, reason: "too_many_redirects" };
    };
    const outcome = (method: "HEAD" | "GET", response: Response, finalUrl: string): CollectTargetUrlValidation => ({
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      method,
      reason: response.status >= 200 && response.status < 300 ? "ok" : `http_status_${response.status}`,
      ...(finalUrl !== start.toString() ? { finalUrl } : {}),
    });
    const head = await request("HEAD", start);
    if (head.kind === "blocked") return blocked(head.reason);
    if (head.kind === "error") return { ok: false, status: null, method: "HEAD", reason: head.reason };
    if (head.response.status !== 405 && head.response.status !== 501) return outcome("HEAD", head.response, head.finalUrl);
    const get = await request("GET", start);
    if (get.kind === "blocked") return blocked(get.reason);
    if (get.kind === "error") return { ok: false, status: null, method: "GET", reason: get.reason };
    return outcome("GET", get.response, get.finalUrl);
  };
  try {
    return await runWithTimeout(input.timeoutMs ?? 5_000, input.signal, "collect_url_validation_timeout", validate);
  } catch (error) {
    return { ok: false, status: null, method: attemptedMethod, reason: `validation_timeout_or_abort: ${errorText(error)}` };
  }
}
