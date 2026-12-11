import { describe, expect, it } from "vitest";
import {
  WORKFLOW_CALL_CACHE_VERSION,
  buildStepCacheMetadataPatch,
  canonicalizeJson,
  computeWorkflowCallCacheKey,
  findReusableStepCacheEntry,
  isStepCacheEligible,
  reusableSuccessfulResult,
  type WorkflowCallCacheInput,
} from "../services/workflow/workflow-call-cache.js";

function baseInput(overrides: Partial<WorkflowCallCacheInput> = {}): WorkflowCallCacheInput {
  return {
    version: WORKFLOW_CALL_CACHE_VERSION,
    previousCacheKey: null,
    prompt: "summarize",
    selection: { providerId: "p", model: "m", reasoningLevel: "low", permissionMode: "ro" },
    outputSchema: { type: "object" },
    executionSemantics: { workerPromptVersion: "1", resultProtocolVersion: "1", maxRepairAttempts: 2 },
    adapterType: "codex_local",
    modelId: "gpt-x",
    toolSurfaceHash: "tool-a",
    sideEffectClass: "none",
    ...overrides,
  };
}

describe("canonicalizeJson", () => {
  it("sorts keys deterministically and normalizes -0", () => {
    expect(canonicalizeJson({ b: 1, a: [2, { d: 1, c: -0 }] })).toBe('{"a":[2,{"c":0,"d":1}],"b":1}');
    expect(canonicalizeJson({ a: 1, b: 2 })).toBe(canonicalizeJson({ b: 2, a: 1 }));
    expect(canonicalizeJson(Object.assign(Object.create(null), { x: 1 }))).toBe('{"x":1}');
  });

  it("rejects cycles", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalizeJson(cyclic)).toThrow(/cycle/);
  });

  it("allows shared (non-cyclic) references", () => {
    const shared = { v: 1 };
    expect(canonicalizeJson({ a: shared, b: shared })).toBe('{"a":{"v":1},"b":{"v":1}}');
  });

  it("rejects non-finite numbers", () => {
    for (const n of [NaN, Infinity, -Infinity]) {
      expect(() => canonicalizeJson({ n })).toThrow(/non-finite/);
    }
  });

  it("rejects sparse arrays and extra array properties", () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(() => canonicalizeJson([1, , 3])).toThrow(/sparse/);
    const arr = [1] as unknown[] & { extra?: number };
    arr.extra = 1;
    expect(() => canonicalizeJson(arr)).toThrow(/non-index/);
  });

  it("rejects symbols, undefined, functions and bigint", () => {
    expect(() => canonicalizeJson({ [Symbol("s")]: 1 })).toThrow(/symbol/);
    expect(() => canonicalizeJson({ a: Symbol("s") })).toThrow(/not JSON-compatible/);
    expect(() => canonicalizeJson({ a: undefined })).toThrow(/not JSON-compatible/);
    expect(() => canonicalizeJson({ a: () => 1 })).toThrow(/not JSON-compatible/);
    expect(() => canonicalizeJson({ a: 1n })).toThrow(/not JSON-compatible/);
  });

  it("rejects getters and non-enumerable properties", () => {
    const withGetter = {};
    Object.defineProperty(withGetter, "g", { get: () => 1, enumerable: true });
    expect(() => canonicalizeJson(withGetter)).toThrow(/data property/);
    const hidden = {};
    Object.defineProperty(hidden, "h", { value: 1, enumerable: false });
    expect(() => canonicalizeJson(hidden)).toThrow(/enumerable/);
  });

  it("rejects custom prototypes, class instances and Date", () => {
    class Foo { a = 1; }
    expect(() => canonicalizeJson(new Foo())).toThrow(/plain objects/);
    expect(() => canonicalizeJson(new Date())).toThrow(/plain objects/);
    expect(() => canonicalizeJson(Object.create({ inherited: 1 }))).toThrow(/plain objects/);
  });

  it("rejects __proto__, constructor and prototype keys", () => {
    expect(() => canonicalizeJson(JSON.parse('{"__proto__":{"x":1}}'))).toThrow(/forbidden key/);
    expect(() => canonicalizeJson({ constructor: 1 })).toThrow(/forbidden key/);
    expect(() => canonicalizeJson({ prototype: 1 })).toThrow(/forbidden key/);
  });
});

describe("isStepCacheEligible (strict opt-in)", () => {
  it("accepts only cacheable:true with none/idempotent", () => {
    expect(isStepCacheEligible({ cacheable: true, sideEffectClass: "none" })).toBe(true);
    expect(isStepCacheEligible({ cacheable: true, sideEffectClass: "idempotent" })).toBe(true);
  });

  it("bypasses external-write, omitted and unknown side effect classes", () => {
    expect(isStepCacheEligible({ cacheable: true, sideEffectClass: "external-write" })).toBe(false);
    expect(isStepCacheEligible({ cacheable: true })).toBe(false);
    expect(isStepCacheEligible({ cacheable: true, sideEffectClass: "whatever" })).toBe(false);
    expect(isStepCacheEligible({ cacheable: true, sideEffectClass: null })).toBe(false);
  });

  it("bypasses when cacheable is not exactly true", () => {
    expect(isStepCacheEligible({ cacheable: false, sideEffectClass: "none" })).toBe(false);
    expect(isStepCacheEligible({ sideEffectClass: "none" })).toBe(false);
    expect(isStepCacheEligible({ cacheable: "true", sideEffectClass: "none" })).toBe(false);
    expect(isStepCacheEligible({ cacheable: 1, sideEffectClass: "none" })).toBe(false);
    expect(isStepCacheEligible(null)).toBe(false);
    expect(isStepCacheEligible(undefined)).toBe(false);
  });
});

describe("computeWorkflowCallCacheKey", () => {
  it("is a stable SHA-256 hex digest", () => {
    const key = computeWorkflowCallCacheKey(baseInput());
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(computeWorkflowCallCacheKey(baseInput())).toBe(key);
  });

  it("changes when any keyed field changes", () => {
    const base = computeWorkflowCallCacheKey(baseInput());
    const variants: Array<Partial<WorkflowCallCacheInput>> = [
      { adapterType: "claude_local" },
      { modelId: "gpt-y" },
      { toolSurfaceHash: "tool-b" },
      { sideEffectClass: "idempotent" },
      { prompt: "different" },
      { previousCacheKey: "abc" },
      { outputSchema: { type: "string" } },
      { selection: { providerId: "p", model: "m2", reasoningLevel: "low", permissionMode: "ro" } },
      { executionSemantics: { workerPromptVersion: "2", resultProtocolVersion: "1", maxRepairAttempts: 2 } },
    ];
    const keys = new Set([base, ...variants.map((v) => computeWorkflowCallCacheKey(baseInput(v)))]);
    expect(keys.size).toBe(variants.length + 1);
  });

  it("rejects an unsupported version and non-canonical schema", () => {
    expect(() => computeWorkflowCallCacheKey(baseInput({ version: "v0" as never }))).toThrow(/version/);
    expect(() => computeWorkflowCallCacheKey(baseInput({ outputSchema: { a: NaN } }))).toThrow(/non-finite/);
  });
});

describe("reuse of cached results", () => {
  const spec = { cacheable: true, sideEffectClass: "none" } as const;
  const key = computeWorkflowCallCacheKey(baseInput());
  const output = { answer: 42 };
  const patch = buildStepCacheMetadataPatch(key, spec, output);

  it("builds a metadata patch only for eligible specs", () => {
    expect(patch?.callCache).toMatchObject({ cacheKey: key, eligible: true, sideEffectClass: "none", output });
    expect(buildStepCacheMetadataPatch(key, { cacheable: true, sideEffectClass: "external-write" }, output)).toBeNull();
    expect(buildStepCacheMetadataPatch(key, { sideEffectClass: "none" }, output)).toBeNull();
    expect(buildStepCacheMetadataPatch(key, spec, null)).toBeNull();
    expect(buildStepCacheMetadataPatch(key, spec, { n: NaN })).toBeNull();
  });

  it("reuses a completed matching entry", () => {
    const candidate = { status: "completed", callCacheKey: key, eligible: true, output };
    expect(reusableSuccessfulResult(candidate, key)).toEqual({ reusable: true, result: output });
    expect(findReusableStepCacheEntry([{ status: "completed", metadata: { ...patch } }], key, spec)).toEqual({ output });
  });

  it("refuses failed, running, cancelled and key-mismatched entries", () => {
    for (const status of ["failed", "running", "cancelled", "queued"]) {
      expect(findReusableStepCacheEntry([{ status, metadata: { ...patch } }], key, spec)).toBeNull();
    }
    expect(findReusableStepCacheEntry([{ status: "completed", metadata: { ...patch } }], "other", spec)).toBeNull();
    expect(reusableSuccessfulResult({ status: "completed", callCacheKey: key, eligible: false, output }, key).reusable).toBe(false);
    expect(reusableSuccessfulResult({ status: "completed", callCacheKey: key, eligible: true, output: null }, key).reusable).toBe(false);
    expect(reusableSuccessfulResult(null, key).reusable).toBe(false);
  });

  it("never reads cache for ineligible specs even with a matching entry", () => {
    const rows = [{ status: "completed", metadata: { ...patch } }];
    expect(findReusableStepCacheEntry(rows, key, { cacheable: true, sideEffectClass: "external-write" })).toBeNull();
    expect(findReusableStepCacheEntry(rows, key, { cacheable: false, sideEffectClass: "none" })).toBeNull();
    expect(findReusableStepCacheEntry(rows, key, {})).toBeNull();
    expect(findReusableStepCacheEntry(rows, key, undefined)).toBeNull();
  });

  it("ignores entries recorded under a different side-effect class or version", () => {
    const idem = { cacheable: true, sideEffectClass: "idempotent" } as const;
    expect(findReusableStepCacheEntry([{ status: "completed", metadata: { ...patch } }], key, idem)).toBeNull();
    const stale = { callCache: { ...patch!.callCache, version: "workflow-call-cache-v0" } };
    expect(findReusableStepCacheEntry([{ status: "completed", metadata: stale }], key, spec)).toBeNull();
    expect(findReusableStepCacheEntry([{ status: "completed", metadata: null }], key, spec)).toBeNull();
  });
});
