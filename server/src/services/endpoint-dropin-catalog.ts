// Portions adapted from facebookincubator/muse-gadget-sdk (linux/src/musegadget/commands.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0
// Drop-in command catalog: validates `dropin:<name>` descriptors advertised in an endpoint's `detectedClis` and builds dispatch envelopes.
import { z } from "zod";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../errors.js";

export const DROPIN_ID_PREFIX = "dropin:";
export const DROPIN_COMMAND_PREFIX = "__paperwork_dropin__:";
export const MAX_DROPIN_NAME_LENGTH = 64;
export const MAX_DROPIN_TIMEOUT_MS = 600_000;
export const DEFAULT_DROPIN_TIMEOUT_MS = 30_000;
const MAX_PARAMS_JSON_CHARS = 16 * 1024;
const NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
// Prefixes the SDK, the endpoint daemon and Paperwork use themselves are reserved.
const RESERVED_PREFIXES = ["system.", "file.", "device.", "link.", "paperwork."] as const;

export function isValidDropInName(name: unknown): name is string {
  return typeof name === "string" && name.length <= MAX_DROPIN_NAME_LENGTH && NAME_RE.test(name)
    && !RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

const PARAM_KINDS = ["string", "integer", "number", "boolean", "object", "array"] as const;
type ParamKind = (typeof PARAM_KINDS)[number];
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
// JSON booleans are never numbers, and `integer` rejects fractions.
const PARAM_CHECKS: Record<ParamKind, (value: unknown) => boolean> = {
  string: (v) => typeof v === "string",
  integer: (v) => typeof v === "number" && Number.isInteger(v),
  number: (v) => typeof v === "number" && Number.isFinite(v),
  boolean: (v) => typeof v === "boolean",
  object: isPlainObject,
  array: Array.isArray,
};

const paramType = z.preprocess(
  (value) => (typeof value === "string" ? { type: value } : value),
  z.object({ type: z.enum(PARAM_KINDS), description: z.string().max(256).optional() }).strict(),
);
// Keys must start with a letter so `__proto__`-style names can never become object keys.
const paramMap = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/), paramType)
  .refine((map) => Object.keys(map).length <= 32, "too many parameters");

export const dropInSpecSchema = z.object({
  id: z.string().max(DROPIN_ID_PREFIX.length + MAX_DROPIN_NAME_LENGTH),
  name: z.string().max(MAX_DROPIN_NAME_LENGTH),
  description: z.string().trim().min(1).max(512),
  required: paramMap.optional(),
  optional: paramMap.optional(),
  timeoutMs: z.number().int().min(1).max(MAX_DROPIN_TIMEOUT_MS).optional(),
  requireApproval: z.boolean().optional(),
}).strict().superRefine((spec, ctx) => {
  if (!isValidDropInName(spec.name) || spec.id !== DROPIN_ID_PREFIX + spec.name) {
    ctx.addIssue({ code: "custom", message: "invalid drop-in identity" });
  }
  const optional = spec.optional ?? {};
  if (Object.keys(spec.required ?? {}).some((key) => Object.hasOwn(optional, key))) {
    ctx.addIssue({ code: "custom", message: "parameter is both required and optional" });
  }
});
export type DropInSpec = z.infer<typeof dropInSpecSchema>;
export type DropInTaskEnvelope = { kind: "shell_exec"; command: string; args: string[]; timeoutMs: number };
export type DeviceDropIns = { companyId: string; deviceId: string; botName: string; commands: DropInSpec[] };

/** True for any entry that claims the `dropin:` namespace, valid or not. */
export function isDropInEntry(value: unknown): boolean {
  return isPlainObject(value) && typeof value.id === "string" && value.id.startsWith(DROPIN_ID_PREFIX);
}

export function parseDropInSpec(value: unknown): DropInSpec | null {
  const parsed = dropInSpecSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Valid drop-in specs advertised in `detectedClis`; malformed or duplicate entries are ignored. */
export function listDropInSpecs(detectedClis: readonly unknown[] | null | undefined): DropInSpec[] {
  const seen = new Set<string>();
  const specs: DropInSpec[] = [];
  for (const entry of Array.isArray(detectedClis) ? detectedClis : []) {
    const spec = isDropInEntry(entry) ? parseDropInSpec(entry) : null;
    if (!spec || seen.has(spec.name)) continue;
    seen.add(spec.name);
    specs.push(spec);
  }
  return specs;
}

/** Checks `params` against the advertised schema: required keys, typed values, no undeclared keys. */
export function validateDropInParams(spec: DropInSpec, params: unknown): Record<string, unknown> {
  if (!isPlainObject(params)) throw unprocessable("invalid_dropin_params: params must be an object");
  const declared: Record<string, { type: ParamKind }> = { ...spec.optional, ...spec.required };
  const unknown = Object.keys(params).filter((key) => !Object.hasOwn(declared, key));
  if (unknown.length) throw unprocessable(`invalid_dropin_params: unknown keys ${unknown.join(",")}`);
  const checked: Record<string, unknown> = {};
  for (const key of Object.keys(spec.required ?? {})) {
    if (!Object.hasOwn(params, key)) throw unprocessable(`invalid_dropin_params: ${key} is required`);
  }
  for (const [key, value] of Object.entries(params)) {
    if (!PARAM_CHECKS[declared[key]!.type](value)) throw unprocessable(`invalid_dropin_params: ${key} must be ${declared[key]!.type}`);
    checked[key] = value;
  }
  if (JSON.stringify(checked).length > MAX_PARAMS_JSON_CHARS) throw unprocessable("invalid_dropin_params: params too large");
  return checked;
}

/** The spec the device currently advertises for `name`, or a typed 409 so pre-drop-in bots are never targeted. */
export function requireAdvertisedDropIn(device: { detectedClis: readonly unknown[] }, name: string): DropInSpec {
  if (!isValidDropInName(name)) throw unprocessable("invalid_dropin_name");
  const spec = listDropInSpecs(device.detectedClis).find((candidate) => candidate.name === name);
  if (!spec) throw conflict("dropin_not_advertised", { code: "dropin_not_advertised", name });
  return spec;
}

/** DB-safe `shell_exec` envelope; the command guard only treats the prefixed name as a registered drop-in. */
export function buildDropInTaskEnvelope(device: { detectedClis: readonly unknown[] }, name: string, params: unknown): DropInTaskEnvelope {
  const spec = requireAdvertisedDropIn(device, name);
  const validated = validateDropInParams(spec, params ?? {});
  return {
    kind: "shell_exec", command: DROPIN_COMMAND_PREFIX + name, args: [JSON.stringify(validated)],
    timeoutMs: spec.timeoutMs ?? DEFAULT_DROPIN_TIMEOUT_MS,
  };
}

const dropInBodySchema = z.object({ params: z.record(z.string(), z.unknown()).optional() }).strict();
export type DropInRouteDevice = { deviceId: string; online: boolean; detectedClis: readonly unknown[]; allowedFolders: ReadonlyArray<{ path: string; mode: string }> };

/**
 * Route helper: turns `POST …/dropin/:name` into a regular `shell_exec` enqueue body so the existing approval gate,
 * folder policy and audit path apply unchanged. The device must be online and currently advertise the drop-in.
 */
export function prepareDropInEnqueue(devices: readonly DropInRouteDevice[], deviceId: string, name: string, body: unknown) {
  const device = devices.find((candidate) => candidate.deviceId === deviceId && candidate.online);
  if (!device) throw notFound("Endpoint or task not found");
  const parsed = dropInBodySchema.safeParse(body ?? {});
  if (!parsed.success) throw badRequest("Validation error");
  const { command, args } = buildDropInTaskEnvelope(device, name, parsed.data.params ?? {});
  const root = device.allowedFolders.find((folder) => folder.mode === "rw");
  if (!root) throw forbidden("Endpoint folder policy denied this task");
  return { kind: "shell_exec" as const, targetPath: root.path, command, args };
}
