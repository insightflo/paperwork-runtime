import { describe, expect, it } from "vitest";
import {
  classifySchemaDrift,
  COMMAND_REJECTED_RPC_CODE,
  createBotSessionFoldController,
  generateCommandIdV7,
  ItemStore,
  parseSessionFrame,
  PendingCommandSet,
  SessionFold,
} from "./bot-session-fold";

describe("BOT-2c MSP SessionFold / ItemStore / PendingCommandSet", () => {
  it("generates RFC 9562 UUIDv7 IDs that stay strictly monotonic within the same millisecond", () => {
    const ids = Array.from({ length: 32 }, () => generateCommandIdV7(1_796_700_000_000));
    for (let i = 0; i < ids.length; i += 1) {
      expect(ids[i]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      if (i > 0) expect(ids[i]! > ids[i - 1]!).toBe(true);
    }
  });

  it("enforces ItemStore monotonic revision upsert, non-bumping deltas, and full-replacement seed()", () => {
    const store = new ItemStore();
    expect(store.upsert({ id: "i1", kind: "message", revision: 2, fields: { text: "v2" } })).toEqual({ applied: true });
    expect(store.upsert({ id: "i1", kind: "message", revision: 2, fields: { text: "dup" } })).toEqual({ applied: false, reason: "staleRevision" });
    expect(store.upsert({ id: "i1", kind: "message", revision: 1, fields: { text: "old" } })).toEqual({ applied: false, reason: "staleRevision" });

    store.applyDelta("i1", "text", " hello");
    store.applyDelta("i1", "text", " world");
    expect(store.get("i1")?.revision).toBe(2);
    expect(store.getDelta("i1", "text")).toBe(" hello world");

    // Higher revision clears delta buffer
    expect(store.upsert({ id: "i1", kind: "message", revision: 3, fields: { text: "final" } })).toEqual({ applied: true });
    expect(store.getDelta("i1", "text")).toBe("");

    // Reconnect snapshot replaces entire store without merging stale local items
    store.seed([{ id: "i2", kind: "notice", revision: 1, fields: { body: "fresh" } }]);
    expect(store.get("i1")).toBeUndefined();
    expect(store.list().map((it) => it.id)).toEqual(["i2"]);
  });

  it("enforces first-terminal-wins immutability and pending cleanup in SessionFold", () => {
    const fold = new SessionFold();
    fold.applyFrame({ type: "turn/started", turnId: "t1" });
    fold.applyFrame({ type: "turn/userInputRequested", turnId: "t1", inputId: "inp-1" });
    fold.applyFrame({ type: "turn/retryHint", turnId: "t1", hint: "retrying in 2s" });
    fold.applyFrame({ type: "turn/terminal", turnId: "t1", terminal: "settled" });

    // Terminal clears pending inputs & retryHint
    expect(fold.snapshot().turns.t1).toEqual({
      turnId: "t1", status: "settled", terminal: "settled", pendingUserInputs: [], retryHint: null,
    });

    // Late frames AND duplicate terminal frames never resurrect or overwrite first terminal
    fold.applyFrame({ type: "turn/started", turnId: "t1" });
    fold.applyFrame({ type: "turn/userInputRequested", turnId: "t1", inputId: "inp-2" });
    fold.applyFrame({ type: "turn/retryHint", turnId: "t1", hint: "late" });
    fold.applyFrame({ type: "turn/terminal", turnId: "t1", terminal: "retracted" });
    expect(fold.snapshot().turns.t1?.terminal).toBe("settled");
    expect(fold.ignoredStaleFrame).toBe(4);

    // Same first-terminal-wins for approvals
    fold.applyFrame({ type: "approval/requested", approvalId: "ap-1" });
    fold.applyFrame({ type: "approval/resolved", approvalId: "ap-1", decision: "approvedForSession" });
    fold.applyFrame({ type: "approval/requested", approvalId: "ap-1" });
    fold.applyFrame({ type: "approval/resolved", approvalId: "ap-1", decision: "denied" });
    expect(fold.snapshot().approvals["ap-1"]).toEqual({ approvalId: "ap-1", status: "resolved", decision: "approvedForSession" });
    expect(fold.ignoredStaleFrame).toBe(6);
  });

  it("drops malformed/unknown frames without throwing and classifies SchemaInfo drift", () => {
    expect(parseSessionFrame(null)).toBeNull();
    expect(parseSessionFrame({ type: "future/unknown", payload: 123 })).toBeNull();
    expect(parseSessionFrame({ type: "item/upsert", item: { id: "x", kind: "msg", revision: "bad" } })).toBeNull();

    const fold = new SessionFold();
    expect(fold.applyRawFrame({ type: "future/unknown" })).toBe(false);
    expect(fold.droppedUnknownFrame).toBe(1);

    const pinned = { version: 1, fingerprint: "sha256:aaa", compatibilityEpoch: 1 };
    expect(classifySchemaDrift({ version: 1, fingerprint: "sha256:aaa", compatibilityEpoch: 1 }, pinned)).toBe("match");
    expect(classifySchemaDrift({ version: 1, fingerprint: "sha256:bbb", compatibilityEpoch: 1 }, pinned)).toBe("additive");
    expect(classifySchemaDrift({ version: 1, fingerprint: "sha256:bbb" }, pinned)).toBe("additive");
    expect(classifySchemaDrift({ version: 1, fingerprint: "sha256:bbb", compatibilityEpoch: 2 }, pinned)).toBe("declaredBreaking");

    expect(fold.applySchemaInfo({ version: 1, fingerprint: "sha256:aaa", compatibilityEpoch: 1 }, pinned)).toBe("match");
    const rev1 = fold.schemaRevision;
    expect(fold.applySchemaInfo({ version: 1, fingerprint: "sha256:bbb", compatibilityEpoch: 2 }, pinned)).toBe("declaredBreaking");
    expect(fold.schemaRevision).toBe(rev1 + 1);
  });

  it("handles PendingCommandSet -32030 rollback, transient retry retention, echo dedup, and dual-latch terminalUnknown", () => {
    const pending = new PendingCommandSet();
    const cmd1 = pending.enqueue("deploy prod");
    const cmd2 = pending.enqueue("run tests");
    const cmd3 = pending.enqueue("check logs");

    // Transient network error retains same commandId
    expect(pending.recordError(cmd1.commandId, -32000)).toEqual({ restoreDraft: null });
    expect(pending.get(cmd1.commandId)?.status).toBe("pending");
    expect(pending.enqueue("deploy prod", cmd1.commandId).attempts).toBe(2);

    // -32030 commandRejected restores composer draft and terminates command
    expect(pending.recordError(cmd1.commandId, COMMAND_REJECTED_RPC_CODE)).toEqual({ restoreDraft: "deploy prod" });
    expect(pending.get(cmd1.commandId)?.status).toBe("rejected");

    // Server userMessage echo deduplicates optimistic entry
    expect(pending.observeUserMessage(cmd2.commandId)).toBe(true);
    expect(pending.get(cmd2.commandId)).toBeUndefined();

    // Dual-condition terminalUnknown requires BOTH exited AND eof
    expect(pending.markEphemeralTerminated(true, false)).toBe(0);
    expect(pending.get(cmd3.commandId)?.status).toBe("pending");
    expect(pending.markEphemeralTerminated(true, true)).toBe(1);
    expect(pending.get(cmd3.commandId)?.status).toBe("terminalUnknown");
  });

  it("keeps referentially stable snapshots in controller and latches exit + EOF separately", () => {
    const ctrl = createBotSessionFoldController();
    const snapA = ctrl.getSnapshot();
    expect(ctrl.getSnapshot()).toBe(snapA);

    const cmd = ctrl.enqueueCommand("ship it");
    const snapB = ctrl.getSnapshot();
    expect(snapB).not.toBe(snapA);
    expect(ctrl.getSnapshot()).toBe(snapB);

    ctrl.markProcessExited();
    expect(ctrl.getSnapshot().pendingCommands.find((c) => c.commandId === cmd.commandId)?.status).toBe("pending");
    ctrl.markStreamEof();
    expect(ctrl.getSnapshot().pendingCommands.find((c) => c.commandId === cmd.commandId)?.status).toBe("terminalUnknown");

    ctrl.dispatchFrame({ type: "item/upsert", item: { id: "i1", kind: "message", revision: 1, fields: { text: "a" } } });
    ctrl.dispatchFrame({ type: "item/delta", itemId: "i1", field: "text", chunk: " stream" });
    expect(ctrl.getSnapshot().deltas.i1?.text).toBe(" stream");
    expect(ctrl.getDelta("i1", "text")).toBe(" stream");
    ctrl.dispatchFrame({ type: "item/upsert", item: { id: "i1", kind: "message", revision: 2, fields: { text: "a stream" } } });
    expect(ctrl.getSnapshot().deltas.i1).toBeUndefined();
  });

  it("resets rejected command on re-enqueue, bounds PendingCommandSet, and gates echo on applied message upserts", () => {
    const fold = new SessionFold();
    const cmd = fold.pending.enqueue("v1 draft");
    expect(fold.pending.recordError(cmd.commandId, COMMAND_REJECTED_RPC_CODE)).toEqual({ restoreDraft: "v1 draft" });
    expect(fold.pending.get(cmd.commandId)?.status).toBe("rejected");

    // Re-enqueue resets status to pending and updates draft for subsequent rollback
    const retried = fold.pending.enqueue("v2 draft", cmd.commandId);
    expect(retried).toMatchObject({ status: "pending", draft: "v2 draft", attempts: 2 });
    expect(fold.pending.recordError(cmd.commandId, COMMAND_REJECTED_RPC_CODE)).toEqual({ restoreDraft: "v2 draft" });
    fold.pending.enqueue("v3 draft", cmd.commandId);

    // Non-message item/upsert (e.g. tool_call) and stale revisions must NOT clear pending command
    fold.applyFrame({ type: "item/upsert", item: { id: "t1", kind: "tool_call", revision: 1, fields: {}, commandId: cmd.commandId } });
    expect(fold.pending.get(cmd.commandId)?.status).toBe("pending");
    fold.applyFrame({ type: "item/upsert", item: { id: "m1", kind: "message", revision: 2, fields: {} } });
    fold.applyFrame({ type: "item/upsert", item: { id: "m1", kind: "message", revision: 1, fields: {}, commandId: cmd.commandId } });
    expect(fold.pending.get(cmd.commandId)?.status).toBe("pending");

    // Applied message upsert clears pending command
    fold.applyFrame({ type: "item/upsert", item: { id: "m1", kind: "message", revision: 3, fields: {}, commandId: cmd.commandId } });
    expect(fold.pending.get(cmd.commandId)).toBeUndefined();

    // Bounded PendingCommandSet & MAX_ATTEMPTS transition to terminalUnknown
    const bounded = new PendingCommandSet();
    const retryCmd = bounded.enqueue("retry");
    for (let i = 1; i < PendingCommandSet.MAX_ATTEMPTS; i += 1) bounded.enqueue("retry", retryCmd.commandId);
    bounded.recordError(retryCmd.commandId, -32000);
    expect(bounded.get(retryCmd.commandId)?.status).toBe("terminalUnknown");
    for (let i = 0; i < PendingCommandSet.MAX_ENTRIES + 5; i += 1) bounded.enqueue(`m-${i}`);
    expect(bounded.list().length).toBeLessThanOrEqual(PendingCommandSet.MAX_ENTRIES);
  });
});
