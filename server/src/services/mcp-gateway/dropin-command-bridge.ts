// Portions adapted from facebookincubator/muse-gadget-sdk (linux/src/musegadget/commands.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0
// Exposes online endpoints' validated drop-in commands as virtual MCP gateway tools: `endpoint_<deviceSlug>__<command>`.
import { evaluateAgentMcpAccess, type AgentMcpAccessPolicy } from "../agent-mcp-access-policy.js";
import { redactSecretText } from "../bot-audit-sanitize.js";
import { buildDropInTaskEnvelope, type DeviceDropIns, type DropInSpec, type DropInTaskEnvelope } from "../endpoint-dropin-catalog.js";
import { exposedName, NAME_SEPARATOR } from "./names.js";

/** The device waits `timeoutMs`; the caller waits this much longer so a device timeout arrives as an error, not a lost call. */
export const TIMEOUT_GRACE_MS = 5_000;
export const ENDPOINT_SERVER_PREFIX = "endpoint_";
export const DROPIN_RPC_CODES = { denied: -32003, invalidParams: -32602, internal: -32000 } as const;
const MAX_DETAIL_CHARS = 200;
const MAX_SLUG_CHARS = 20;

export interface DropInDispatchInput {
  companyId: string; deviceId: string; envelope: DropInTaskEnvelope; waitMs: number; requireApproval: boolean; signal?: AbortSignal;
}
export interface DropInDispatchResult { ok: boolean; output?: string; error?: string }
export interface DropInAuditRecord {
  companyId: string; deviceId: string; command: string; tool: string; agentId: string | null; tokenId: string;
  argKeys: string[]; outcome: "completed" | "failed" | "denied" | "error"; durationMs: number; detail?: string;
}
export interface DropInBridgeDeps {
  listDevices(companyId: string): Promise<DeviceDropIns[]>;
  /** Enqueues the envelope on the device and waits for its acknowledgement (injected so the bridge never owns task storage). */
  dispatch(input: DropInDispatchInput): Promise<DropInDispatchResult>;
  audit?(record: DropInAuditRecord): void | Promise<void>;
  now?: () => number;
}
export interface DropInPrincipal { companyId: string; agentId: string | null; tokenId: string; policy: AgentMcpAccessPolicy | null }
export interface DropInTool { name: string; description: string; inputSchema: Record<string, unknown> }
export type DropInCallOutcome = { result: unknown; error?: undefined } | { result?: undefined; error: { code: number; message: string } };
export interface DropInBridge {
  /** Tools the principal's MCP policy allows, one per online device command. */
  listTools(principal: DropInPrincipal): Promise<DropInTool[]>;
  /** Cheap syntactic claim on the `endpoint_*` namespace; lookup and policy happen in `call`. */
  owns(toolName: string): boolean;
  call(principal: DropInPrincipal, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<DropInCallOutcome>;
}

interface Entry { serverKey: string; toolName: string; device: DeviceDropIns; spec: DropInSpec }

/** Lowercase `[a-z0-9_]+`, no leading/trailing or doubled underscores (so the first `__` always splits server from tool). */
export function deviceSlug(deviceId: string): string {
  const slug = deviceId.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, MAX_SLUG_CHARS).replace(/_+$/, "");
  return slug || "device";
}

function buildEntries(devices: readonly DeviceDropIns[]): Entry[] {
  const entries: Entry[] = [];
  const slugs = new Set<string>();
  const names = new Set<string>();
  for (const device of [...devices].sort((a, b) => a.deviceId.localeCompare(b.deviceId))) {
    let slug = deviceSlug(device.deviceId);
    for (let n = 2; slugs.has(slug); n += 1) slug = `${deviceSlug(device.deviceId)}_${n}`;
    slugs.add(slug);
    const serverKey = ENDPOINT_SERVER_PREFIX + slug;
    for (const spec of device.commands) {
      const toolName = exposedName(serverKey, spec.name.replaceAll(".", "_"));
      if (names.has(toolName)) continue;
      names.add(toolName);
      entries.push({ serverKey, toolName, device, spec });
    }
  }
  return entries;
}

function inputSchema(spec: DropInSpec): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const group of [spec.optional, spec.required]) {
    for (const [key, param] of Object.entries(group ?? {})) {
      properties[key] = { type: param.type, ...(param.description ? { description: param.description } : {}) };
    }
  }
  return { type: "object", properties, required: Object.keys(spec.required ?? {}), additionalProperties: false };
}

const fail = (code: number, message: string): DropInCallOutcome => ({ error: { code, message } });
const text = (value: string, isError = false) => ({ content: [{ type: "text", text: redactSecretText(value) }], ...(isError ? { isError: true } : {}) });

export function createDropInBridge(deps: DropInBridgeDeps): DropInBridge {
  const now = deps.now ?? Date.now;
  const entriesOf = async (companyId: string) => buildEntries(await deps.listDevices(companyId));
  const audit = async (record: DropInAuditRecord) => { try { await deps.audit?.(record); } catch { /* audit is best-effort */ } };

  return {
    owns: (toolName) => toolName.startsWith(ENDPOINT_SERVER_PREFIX) && toolName.includes(NAME_SEPARATOR),

    async listTools(principal) {
      return (await entriesOf(principal.companyId))
        .filter((entry) => evaluateAgentMcpAccess(principal.policy, entry.serverKey).allowed)
        .map((entry) => ({ name: entry.toolName, description: entry.spec.description, inputSchema: inputSchema(entry.spec) }));
    },

    async call(principal, toolName, args, signal) {
      const serverKey = toolName.slice(0, Math.max(toolName.indexOf(NAME_SEPARATOR), 0));
      const decision = evaluateAgentMcpAccess(principal.policy, serverKey);
      if (!decision.allowed) return fail(DROPIN_RPC_CODES.denied, `MCP access denied: ${decision.reason}`);
      const entry = (await entriesOf(principal.companyId)).find((candidate) => candidate.toolName === toolName);
      if (!entry) return fail(DROPIN_RPC_CODES.invalidParams, "Unknown endpoint drop-in tool");

      const { device, spec } = entry;
      const base = { companyId: principal.companyId, deviceId: device.deviceId, command: spec.name, tool: toolName,
        agentId: principal.agentId, tokenId: principal.tokenId, argKeys: Object.keys(args).slice(0, 32) };
      let envelope: DropInTaskEnvelope;
      try {
        envelope = buildDropInTaskEnvelope({ detectedClis: [spec] }, spec.name, args);
      } catch (error) {
        const detail = redactSecretText(error instanceof Error ? error.message : "invalid params").slice(0, MAX_DETAIL_CHARS);
        await audit({ ...base, outcome: "denied", durationMs: 0, detail });
        return fail(DROPIN_RPC_CODES.invalidParams, detail);
      }

      const startedAt = now();
      try {
        const reply = await deps.dispatch({ companyId: principal.companyId, deviceId: device.deviceId, envelope,
          waitMs: envelope.timeoutMs + TIMEOUT_GRACE_MS, requireApproval: spec.requireApproval === true, signal });
        const detail = reply.ok ? undefined : redactSecretText(reply.error ?? "command failed").slice(0, MAX_DETAIL_CHARS);
        await audit({ ...base, outcome: reply.ok ? "completed" : "failed", durationMs: now() - startedAt, ...(detail ? { detail } : {}) });
        return { result: reply.ok ? text(reply.output ?? "") : text(detail ?? "command failed", true) };
      } catch (error) {
        const detail = redactSecretText(error instanceof Error ? error.message : "dispatch failed").slice(0, MAX_DETAIL_CHARS);
        await audit({ ...base, outcome: "error", durationMs: now() - startedAt, detail });
        return fail(DROPIN_RPC_CODES.internal, detail);
      }
    },
  };
}
