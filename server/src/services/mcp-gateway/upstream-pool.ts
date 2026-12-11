// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/engine/upstream.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
/**
 * Upstream MCP client pool.
 *
 * Purpose
 * - Own one authenticated MCP client per gateway connection (`http`, `sse`, or admin
 *   allowlisted `stdio`), with bounded idle cleanup and a short-lived tool catalog.
 * - Enforce the egress policy on every connect AND every HTTP request (anti DNS
 *   rebinding), never follow redirects, and never log resolved secret header values.
 *
 * Control-plane caution
 * - Headers/env are resolved by the caller from `company_secrets` at connect time and
 *   kept in memory only. Rotate a secret by calling `invalidate`.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  McpEgressError,
  assertSafeMcpEgressTarget,
  assertSafeMcpStdioCommand,
  sanitizeStdioEnv,
  type EgressOptions,
  type PinnedEgressTarget,
} from "./egress-policy.js";
import { namesOf, type ConnectionNames } from "./names.js";
import { redactHeaders, redactSecretValues } from "./param-headers.js";

export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const CLIENT_INFO = { name: "paperwork-mcp-gateway", version: "1.0.0" };

export interface UpstreamTarget {
  /** Gateway connection id. */
  id: string;
  slug: string;
  companyId: string;
  transport: "http" | "sse" | "stdio";
  endpointUrl?: string | null;
  command?: string | null;
  args?: readonly string[];
  /** Resolved header values (secrets in memory only; never logged in clear). */
  headers?: Readonly<Record<string, string>>;
  /** Resolved stdio env values (secrets in memory only). */
  env?: Readonly<Record<string, string>>;
}

export type UpstreamFailCode =
  | "transport_missing"
  | "egress_blocked"
  | "connect_failed"
  | "connect_timeout"
  | "pool_full";

export class UpstreamError extends Error {
  constructor(readonly code: UpstreamFailCode, message: string = code) {
    super(message);
    this.name = "UpstreamError";
  }
}

export interface PooledUpstream {
  readonly target: UpstreamTarget;
  readonly client: Client;
  readonly names: ConnectionNames;
  tools(): Promise<Tool[]>;
  callTool(upstreamName: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<unknown>;
  listResources(signal?: AbortSignal): Promise<Array<{ uri: string; name: string }>>;
  close(): Promise<void>;
}

export interface UpstreamPoolOptions extends EgressOptions {
  idleMs?: number;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  catalogTtlMs?: number;
  pinTtlMs?: number;
  maxClients?: number;
  now?: () => number;
  log?: (event: string, detail?: Record<string, unknown>) => void;
  fetch?: typeof fetch;
}

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export function targetKey(target: Pick<UpstreamTarget, "companyId" | "id">): string {
  return `${target.companyId}:${target.id}`;
}

export class UpstreamPool {
  private readonly pooled = new Map<string, PooledUpstream & { lastUsedAt: number }>();
  private readonly pins = new Map<string, { at: number; target: PinnedEgressTarget }>();
  private readonly timer: NodeJS.Timeout | undefined;
  private readonly opts: Required<Omit<UpstreamPoolOptions, keyof EgressOptions>> & EgressOptions;

  constructor(options: UpstreamPoolOptions = {}) {
    const { allowLoopbackHttp, env, resolver, ...rest } = options;
    this.opts = {
      allowLoopbackHttp, env, resolver,
      idleMs: rest.idleMs ?? 5 * 60_000,
      connectTimeoutMs: rest.connectTimeoutMs ?? 15_000,
      callTimeoutMs: rest.callTimeoutMs ?? 60_000,
      catalogTtlMs: rest.catalogTtlMs ?? 30_000,
      pinTtlMs: rest.pinTtlMs ?? 30_000,
      maxClients: rest.maxClients ?? 64,
      now: rest.now ?? Date.now,
      log: rest.log ?? (() => undefined),
      fetch: rest.fetch ?? fetch,
    };
    this.timer = setInterval(() => this.sweep(), Math.min(this.opts.idleMs, 60_000));
    this.timer.unref?.();
  }

  /** Returns the live client for `target`, connecting on first use. */
  async acquire(target: UpstreamTarget): Promise<PooledUpstream> {
    const key = targetKey(target);
    const live = this.pooled.get(key);
    if (live) {
      live.lastUsedAt = this.opts.now();
      return live;
    }
    if (this.pooled.size >= this.opts.maxClients) {
      this.sweep();
      if (this.pooled.size >= this.opts.maxClients) throw new UpstreamError("pool_full");
    }
    const upstream = await this.connect(target);
    this.pooled.set(key, { ...upstream, lastUsedAt: this.opts.now() });
    return upstream;
  }

  /** Always opens a fresh client (also used by `acquire`); the egress policy runs first. */
  async connect(target: UpstreamTarget): Promise<PooledUpstream> {
    const headers = { ...(target.headers ?? {}) };
    const guarded: FetchLike = async (url, init) => {
      const pinned = await this.pin(String(url));
      return this.opts.fetch(url, { ...init, redirect: pinned.redirect } as RequestInit);
    };
    let transport: StreamableHTTPClientTransport | SSEClientTransport | StdioClientTransport;
    if (target.transport === "http" || target.transport === "sse") {
      if (!target.endpointUrl) throw new UpstreamError("transport_missing");
      const url = new URL(target.endpointUrl);
      await this.pin(url.toString());
      const init = { requestInit: { headers }, fetch: guarded };
      transport = target.transport === "http"
        ? new StreamableHTTPClientTransport(url, init)
        : new SSEClientTransport(url, init);
    } else if (target.transport === "stdio") {
      if (!target.command) throw new UpstreamError("transport_missing");
      let safe: { command: string; shell: false };
      try {
        safe = assertSafeMcpStdioCommand(target.command, { env: this.opts.env });
        if (safe.shell !== false) throw new Error("shell_forbidden");
      } catch (error) {
        throw new UpstreamError("egress_blocked", error instanceof Error ? error.message : "stdio_rejected");
      }
      transport = new StdioClientTransport({
        command: safe.command,
        args: [...(target.args ?? [])],
        env: sanitizeStdioEnv(this.opts.env ?? process.env, { ...(target.env ?? {}) }),
        // The SDK spawns with cross-spawn `shell: false`; `safe.shell` is asserted for clarity.
        stderr: "pipe",
      });
    } else {
      throw new UpstreamError("transport_missing");
    }
    const client = new Client(CLIENT_INFO, { capabilities: {} });
    try {
      await withTimeout(client.connect(transport), this.opts.connectTimeoutMs);
    } catch (error) {
      await transport.close().catch(() => undefined);
      const code: UpstreamFailCode = error instanceof McpEgressError || error instanceof UpstreamError
        ? "egress_blocked"
        : error instanceof Error && error.name === "TimeoutError" ? "connect_timeout" : "connect_failed";
      throw new UpstreamError(code, redactMessage(error, headers));
    }
    this.opts.log("upstream-connected", {
      slug: target.slug, transport: target.transport, headers: redactHeaders(headers),
    });
    return this.wrap(target, client);
  }

  invalidate(companyId: string, id?: string): number {
    let closed = 0;
    for (const [key, entry] of this.pooled) {
      if (!key.startsWith(`${companyId}:`) || (id !== undefined && key !== targetKey({ companyId, id }))) continue;
      this.pooled.delete(key);
      closed += 1;
      void entry.close().catch(() => undefined);
    }
    return closed;
  }

  sweep(): void {
    const now = this.opts.now();
    for (const [key, entry] of this.pooled) {
      if (now - entry.lastUsedAt > this.opts.idleMs) {
        this.pooled.delete(key);
        void entry.close().catch(() => undefined);
      }
    }
    for (const [origin, pin] of this.pins) {
      if (now - pin.at > this.opts.pinTtlMs) this.pins.delete(origin);
    }
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    const entries = [...this.pooled.values()];
    this.pooled.clear();
    await Promise.all(entries.map((entry) => entry.close().catch(() => undefined)));
  }

  get size(): number {
    return this.pooled.size;
  }

  private async pin(url: string): Promise<PinnedEgressTarget> {
    const origin = new URL(url).origin;
    const cached = this.pins.get(origin);
    if (cached && this.opts.now() - cached.at < this.opts.pinTtlMs) return cached.target;
    let target: PinnedEgressTarget;
    try {
      target = await assertSafeMcpEgressTarget(url, this.opts);
    } catch (error) {
      throw new UpstreamError("egress_blocked", error instanceof Error ? error.message : "egress_blocked");
    }
    if (this.pins.size > 256) this.pins.clear();
    this.pins.set(origin, { at: this.opts.now(), target });
    return target;
  }

  private wrap(target: UpstreamTarget, client: Client): PooledUpstream {
    const names = namesOf(target.slug);
    let catalog: { at: number; tools: Tool[] } | undefined;
    const refresh = async (): Promise<Tool[]> => {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: this.opts.callTimeoutMs });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      names.register(tools.map((tool) => tool.name));
      catalog = { at: this.opts.now(), tools };
      return tools;
    };
    return {
      target,
      client,
      names,
      tools: async () => {
        if (!catalog || this.opts.now() - catalog.at > this.opts.catalogTtlMs) await refresh();
        return catalog!.tools;
      },
      callTool: (name, args, signal) => withTimeout(
        client.callTool({ name, arguments: args }, undefined, { signal, timeout: this.opts.callTimeoutMs }),
        this.opts.callTimeoutMs,
      ),
      listResources: async (signal) => {
        const out: Array<{ uri: string; name: string }> = [];
        let cursor: string | undefined;
        do {
          const page = await client.listResources(cursor ? { cursor } : undefined, { signal, timeout: this.opts.callTimeoutMs });
          out.push(...page.resources.map((r) => ({ uri: r.uri, name: r.name })));
          cursor = page.nextCursor;
        } while (cursor);
        return out;
      },
      close: () => client.close().catch(() => undefined),
    };
  }
}

/** Free text from upstream failures with every resolved secret value removed. */
function redactMessage(error: unknown, headers: Readonly<Record<string, string>>): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactSecretValues(message, Object.values(headers)).slice(0, 300);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`timed out after ${ms}ms`);
      error.name = "TimeoutError";
      reject(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}
