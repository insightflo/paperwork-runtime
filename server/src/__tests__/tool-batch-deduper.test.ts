import { describe, expect, it } from "vitest";
import {
  dedupToolCallBatch,
  type PendingToolCall,
} from "../services/tool-batch-deduper.js";

function pendingCall(
  callId: string,
  toolName: string,
  args: Record<string, unknown>,
  readOnly?: boolean,
): PendingToolCall {
  const call: PendingToolCall = { callId, toolName, args };
  if (readOnly !== undefined) call.readOnly = readOnly;
  return call;
}

describe("dedupToolCallBatch", () => {
  it("returns an empty result for an empty batch", () => {
    expect(dedupToolCallBatch([])).toEqual({
      execute: [],
      coalesced: [],
      savedCalls: 0,
    });
  });

  it("coalesces read-only duplicates regardless of argument key order", () => {
    const first = pendingCall(
      "read-1",
      "issues.list",
      {
        limit: 25,
        filter: {
          status: "open",
          owner: { id: "agent-1", kind: "agent" },
        },
        tags: ["a", "b"],
      },
      true,
    );
    const duplicate = pendingCall(
      "read-2",
      "issues.list",
      {
        tags: ["a", "b"],
        filter: {
          owner: { kind: "agent", id: "agent-1" },
          status: "open",
        },
        limit: 25,
      },
      true,
    );

    const result = dedupToolCallBatch([first, duplicate]);

    expect(result.execute).toEqual([first]);
    expect(result.coalesced).toEqual([
      { droppedCallId: "read-2", canonicalCallId: "read-1" },
    ]);
    expect(result.savedCalls).toBe(1);
  });

  it("does not coalesce duplicates when readOnly is false or omitted", () => {
    const implicitWrite = pendingCall("write-1", "issues.update", { id: "issue-1" });
    const explicitWrite = pendingCall("write-2", "issues.update", { id: "issue-1" }, false);

    const result = dedupToolCallBatch([implicitWrite, explicitWrite]);

    expect(result.execute).toEqual([implicitWrite, explicitWrite]);
    expect(result.coalesced).toEqual([]);
    expect(result.savedCalls).toBe(0);
  });

  it("preserves the original execution order in a mixed batch", () => {
    const readAlpha = pendingCall("read-alpha", "alpha.read", { id: 1 }, true);
    const writeGamma = pendingCall("write-gamma", "gamma.write", { id: 2 });
    const readBeta = pendingCall("read-beta", "beta.read", { id: 3 }, true);
    const duplicateAlpha = pendingCall("read-alpha-copy", "alpha.read", { id: 1 }, true);
    const writeDelta = pendingCall("write-delta", "delta.write", { id: 4 }, false);

    const result = dedupToolCallBatch([
      readAlpha,
      writeGamma,
      readBeta,
      duplicateAlpha,
      writeDelta,
    ]);

    expect(result.execute).toEqual([readAlpha, writeGamma, readBeta, writeDelta]);
    expect(result.coalesced).toEqual([
      { droppedCallId: "read-alpha-copy", canonicalCallId: "read-alpha" },
    ]);
  });

  it("counts every coalesced read-only call in savedCalls", () => {
    const firstAlpha = pendingCall("alpha-1", "alpha.read", { id: 1 }, true);
    const duplicateAlphaOne = pendingCall("alpha-2", "alpha.read", { id: 1 }, true);
    const firstBeta = pendingCall("beta-1", "beta.read", { id: 2 }, true);
    const duplicateAlphaTwo = pendingCall("alpha-3", "alpha.read", { id: 1 }, true);
    const duplicateBeta = pendingCall("beta-2", "beta.read", { id: 2 }, true);
    const writeAlpha = pendingCall("alpha-write", "alpha.read", { id: 1 }, false);

    const result = dedupToolCallBatch([
      firstAlpha,
      duplicateAlphaOne,
      firstBeta,
      duplicateAlphaTwo,
      duplicateBeta,
      writeAlpha,
    ]);

    expect(result.execute).toEqual([firstAlpha, firstBeta, writeAlpha]);
    expect(result.coalesced).toEqual([
      { droppedCallId: "alpha-2", canonicalCallId: "alpha-1" },
      { droppedCallId: "alpha-3", canonicalCallId: "alpha-1" },
      { droppedCallId: "beta-2", canonicalCallId: "beta-1" },
    ]);
    expect(result.savedCalls).toBe(3);
  });

  it("does not coalesce identical args across different tool names", () => {
    const alpha = pendingCall("alpha", "alpha.read", { id: 1 }, true);
    const beta = pendingCall("beta", "beta.read", { id: 1 }, true);

    const result = dedupToolCallBatch([alpha, beta]);

    expect(result.execute).toEqual([alpha, beta]);
    expect(result.coalesced).toEqual([]);
    expect(result.savedCalls).toBe(0);
  });
});
