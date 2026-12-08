/** Pure MSP client state primitives: UUIDv7, ItemStore, SessionFold, and minimal PendingCommandSet. */

export type ItemKind = "message" | "tool_call" | "approval" | "notice" | (string & {});
export type TurnTerminal = "settled" | "retracted" | "unqueued" | (string & {});
export type ApprovalDecision = "approved" | "approvedForSession" | "approvedPolicyAmendment" | "denied" | (string & {});

export interface SchemaInfo { version: number; fingerprint: string; compatibilityEpoch?: number | null; }
export type SchemaDriftKind = "match" | "additive" | "declaredBreaking";
export interface SessionItem { id: string; kind: ItemKind; revision: number; fields: Record<string, string>; commandId?: string; }
export interface TurnState { turnId: string; status: "running" | TurnTerminal; terminal: TurnTerminal | null; pendingUserInputs: string[]; retryHint: string | null; }
export interface ApprovalState { approvalId: string; status: "pending" | "resolved"; decision: ApprovalDecision | null; }
export interface PendingCommandEntry { commandId: string; draft: string; status: "pending" | "rejected" | "terminalUnknown"; attempts: number; }
export interface BotSessionSnapshot {
  items: SessionItem[];
  deltas: Record<string, Record<string, string>>;
  turns: Record<string, TurnState>;
  approvals: Record<string, ApprovalState>;
  pendingCommands: PendingCommandEntry[];
  ignoredStaleFrame: number;
  droppedUnknownFrame: number;
  schemaDrift: SchemaDriftKind | null;
  schemaRevision: number;
}

export type SessionFrame =
  | { type: "item/upsert"; item: SessionItem }
  | { type: "item/delta"; itemId: string; field: string; chunk: string }
  | { type: "turn/started"; turnId: string }
  | { type: "turn/userInputRequested"; turnId: string; inputId: string }
  | { type: "turn/retryHint"; turnId: string; hint: string }
  | { type: "turn/terminal"; turnId: string; terminal: TurnTerminal }
  | { type: "approval/requested"; approvalId: string }
  | { type: "approval/resolved"; approvalId: string; decision: ApprovalDecision }
  | { type: "userMessage"; commandId: string };

export const COMMAND_REJECTED_RPC_CODE = -32030;
let lastV7Ms = -1;
let lastV7Seq = 0;

function randomBytes(count: number): Uint8Array {
  const bytes = new Uint8Array(count);
  if (typeof globalThis.crypto?.getRandomValues === "function") globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < count; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

/** RFC 9562 UUIDv7 with 12-bit sub-millisecond monotonic sequence counter. */
export function generateCommandIdV7(nowMs = Date.now()): string {
  let ms = Math.max(0, Math.floor(nowMs));
  const rand = randomBytes(10);
  if (ms > lastV7Ms) {
    lastV7Ms = ms;
    lastV7Seq = ((rand[0]! & 0x0f) << 8) | rand[1]!;
  } else {
    lastV7Seq += 1;
    if (lastV7Seq > 0x0fff) { lastV7Ms += 1; lastV7Seq = 0; }
    ms = lastV7Ms;
  }
  const bytes = new Uint8Array(16);
  const hi = Math.floor(ms / 0x10000);
  bytes[0] = (hi >>> 24) & 0xff;
  bytes[1] = (hi >>> 16) & 0xff;
  bytes[2] = (hi >>> 8) & 0xff;
  bytes[3] = hi & 0xff;
  bytes[4] = (ms >>> 8) & 0xff;
  bytes[5] = ms & 0xff;
  bytes[6] = 0x70 | ((lastV7Seq >>> 8) & 0x0f);
  bytes[7] = lastV7Seq & 0xff;
  bytes[8] = 0x80 | (rand[2]! & 0x3f);
  for (let i = 0; i < 7; i += 1) bytes[9 + i] = rand[3 + i]!;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function classifySchemaDrift(served: SchemaInfo, pinned: SchemaInfo): SchemaDriftKind {
  if (served.fingerprint === pinned.fingerprint) return "match";
  if (served.compatibilityEpoch === null || served.compatibilityEpoch === undefined
    || pinned.compatibilityEpoch === null || pinned.compatibilityEpoch === undefined) return "additive";
  return served.compatibilityEpoch === pinned.compatibilityEpoch ? "additive" : "declaredBreaking";
}

function assertNever(value: never): never { throw new Error(`Unhandled session frame: ${String(value)}`); }
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Drop-don't-throw runtime frame parser keeping stream pumps alive on unknown/malformed frames. */
export function parseSessionFrame(raw: unknown): SessionFrame | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const f = raw as Record<string, unknown>;
  switch (f.type) {
    case "item/upsert": {
      const it = f.item as Record<string, unknown> | undefined;
      if (!it || typeof it !== "object" || !nonEmpty(it.id) || !nonEmpty(it.kind) || typeof it.revision !== "number" || !Number.isFinite(it.revision)) return null;
      const fields = it.fields && typeof it.fields === "object" && !Array.isArray(it.fields)
        ? Object.fromEntries(Object.entries(it.fields as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [string, string][])
        : {};
      return { type: "item/upsert", item: { id: it.id, kind: it.kind, revision: it.revision, fields, ...(nonEmpty(it.commandId) ? { commandId: it.commandId } : {}) } };
    }
    case "item/delta": return nonEmpty(f.itemId) && nonEmpty(f.field) && typeof f.chunk === "string" ? { type: "item/delta", itemId: f.itemId, field: f.field, chunk: f.chunk } : null;
    case "turn/started": return nonEmpty(f.turnId) ? { type: "turn/started", turnId: f.turnId } : null;
    case "turn/userInputRequested": return nonEmpty(f.turnId) && nonEmpty(f.inputId) ? { type: "turn/userInputRequested", turnId: f.turnId, inputId: f.inputId } : null;
    case "turn/retryHint": return nonEmpty(f.turnId) && typeof f.hint === "string" ? { type: "turn/retryHint", turnId: f.turnId, hint: f.hint } : null;
    case "turn/terminal": return nonEmpty(f.turnId) && nonEmpty(f.terminal) ? { type: "turn/terminal", turnId: f.turnId, terminal: f.terminal } : null;
    case "approval/requested": return nonEmpty(f.approvalId) ? { type: "approval/requested", approvalId: f.approvalId } : null;
    case "approval/resolved": return nonEmpty(f.approvalId) && nonEmpty(f.decision) ? { type: "approval/resolved", approvalId: f.approvalId, decision: f.decision } : null;
    case "userMessage": return nonEmpty(f.commandId) ? { type: "userMessage", commandId: f.commandId } : null;
    default: return null;
  }
}

export class ItemStore {
  private items = new Map<string, SessionItem>();
  private deltas = new Map<string, string>();
  upsert(item: SessionItem): { applied: true } | { applied: false; reason: "staleRevision" } {
    const held = this.items.get(item.id);
    if (held && item.revision <= held.revision) return { applied: false, reason: "staleRevision" };
    this.items.set(item.id, { ...item, fields: { ...item.fields } });
    for (const key of this.deltas.keys()) if (key.startsWith(`${item.id}\0`)) this.deltas.delete(key);
    return { applied: true };
  }
  applyDelta(itemId: string, field: string, chunk: string): void {
    const key = `${itemId}\0${field}`;
    this.deltas.set(key, `${this.deltas.get(key) ?? ""}${chunk}`);
  }
  seed(items: SessionItem[]): void {
    this.items.clear();
    this.deltas.clear();
    for (const item of items) this.items.set(item.id, { ...item, fields: { ...item.fields } });
  }
  get(itemId: string): SessionItem | undefined { return this.items.get(itemId); }
  getDelta(itemId: string, field: string): string { return this.deltas.get(`${itemId}\0${field}`) ?? ""; }
  snapshotDeltas(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {};
    for (const [key, value] of this.deltas.entries()) {
      const sep = key.indexOf("\0");
      if (sep <= 0) continue;
      const itemId = key.slice(0, sep), field = key.slice(sep + 1);
      (out[itemId] ??= {})[field] = value;
    }
    return out;
  }
  list(): SessionItem[] { return Array.from(this.items.values()); }
}

export class PendingCommandSet {
  static readonly MAX_ENTRIES = 256;
  static readonly MAX_ATTEMPTS = 5;
  private entries = new Map<string, PendingCommandEntry>();
  enqueue(draft: string, commandId = generateCommandIdV7()): PendingCommandEntry {
    const existing = this.entries.get(commandId);
    if (existing) { existing.draft = draft; existing.status = "pending"; existing.attempts += 1; return existing; }
    if (this.entries.size >= PendingCommandSet.MAX_ENTRIES) {
      let evictKey: string | undefined;
      for (const [k, v] of this.entries) { if (v.status !== "pending") { evictKey = k; break; } }
      this.entries.delete(evictKey ?? this.entries.keys().next().value!);
    }
    const entry: PendingCommandEntry = { commandId, draft, status: "pending", attempts: 1 };
    this.entries.set(commandId, entry);
    return entry;
  }
  recordError(commandId: string, rpcCode: number): { restoreDraft: string | null } {
    const entry = this.entries.get(commandId);
    if (!entry || entry.status !== "pending") return { restoreDraft: null };
    if (rpcCode === COMMAND_REJECTED_RPC_CODE) { entry.status = "rejected"; return { restoreDraft: entry.draft }; }
    if (entry.attempts >= PendingCommandSet.MAX_ATTEMPTS) entry.status = "terminalUnknown";
    return { restoreDraft: null };
  }
  observeUserMessage(commandId: string): boolean { return this.entries.delete(commandId); }
  markEphemeralTerminated(exited: boolean, eof: boolean): number {
    if (!exited || !eof) return 0;
    let marked = 0;
    for (const entry of this.entries.values()) {
      if (entry.status === "pending") { entry.status = "terminalUnknown"; marked += 1; }
    }
    return marked;
  }
  get(commandId: string): PendingCommandEntry | undefined { return this.entries.get(commandId); }
  list(): PendingCommandEntry[] { return Array.from(this.entries.values()); }
  clear(): void { this.entries.clear(); }
}

export class SessionFold {
  readonly items = new ItemStore();
  readonly pending = new PendingCommandSet();
  private turns = new Map<string, TurnState>();
  private approvals = new Map<string, ApprovalState>();
  ignoredStaleFrame = 0;
  droppedUnknownFrame = 0;
  schemaDrift: SchemaDriftKind | null = null;
  schemaRevision = 0;
  private lastServedFingerprint: string | null = null;

  private ensureMutableTurn(turnId: string): TurnState | null {
    const cur = this.turns.get(turnId);
    if (cur?.terminal) { this.ignoredStaleFrame += 1; return null; }
    if (cur) return cur;
    const fresh: TurnState = { turnId, status: "running", terminal: null, pendingUserInputs: [], retryHint: null };
    this.turns.set(turnId, fresh);
    return fresh;
  }

  applyFrame(frame: SessionFrame): void {
    switch (frame.type) {
      case "item/upsert":
        if (!this.items.upsert(frame.item).applied) { this.ignoredStaleFrame += 1; return; }
        if (frame.item.kind === "message" && frame.item.commandId) this.pending.observeUserMessage(frame.item.commandId);
        return;
      case "item/delta": this.items.applyDelta(frame.itemId, frame.field, frame.chunk); return;
      case "turn/started": this.ensureMutableTurn(frame.turnId); return;
      case "turn/userInputRequested": {
        const turn = this.ensureMutableTurn(frame.turnId);
        if (turn && !turn.pendingUserInputs.includes(frame.inputId)) turn.pendingUserInputs.push(frame.inputId);
        return;
      }
      case "turn/retryHint": {
        const turn = this.ensureMutableTurn(frame.turnId);
        if (turn) turn.retryHint = frame.hint;
        return;
      }
      case "turn/terminal": {
        if (this.turns.get(frame.turnId)?.terminal) { this.ignoredStaleFrame += 1; return; }
        this.turns.set(frame.turnId, { turnId: frame.turnId, status: frame.terminal, terminal: frame.terminal, pendingUserInputs: [], retryHint: null });
        return;
      }
      case "approval/requested": {
        const cur = this.approvals.get(frame.approvalId);
        if (cur?.status === "resolved") { this.ignoredStaleFrame += 1; return; }
        if (!cur) this.approvals.set(frame.approvalId, { approvalId: frame.approvalId, status: "pending", decision: null });
        return;
      }
      case "approval/resolved": {
        if (this.approvals.get(frame.approvalId)?.status === "resolved") { this.ignoredStaleFrame += 1; return; }
        this.approvals.set(frame.approvalId, { approvalId: frame.approvalId, status: "resolved", decision: frame.decision });
        return;
      }
      case "userMessage": this.pending.observeUserMessage(frame.commandId); return;
      default: assertNever(frame);
    }
  }

  applyRawFrame(raw: unknown): boolean {
    const parsed = parseSessionFrame(raw);
    if (!parsed) { this.droppedUnknownFrame += 1; return false; }
    this.applyFrame(parsed);
    return true;
  }

  applySchemaInfo(served: SchemaInfo, pinned: SchemaInfo): SchemaDriftKind {
    const drift = classifySchemaDrift(served, pinned);
    this.schemaDrift = drift;
    if (this.lastServedFingerprint !== served.fingerprint) {
      this.lastServedFingerprint = served.fingerprint;
      this.schemaRevision += 1;
    }
    return drift;
  }

  snapshot(): BotSessionSnapshot {
    return {
      items: this.items.list(),
      deltas: this.items.snapshotDeltas(),
      turns: Object.fromEntries(Array.from(this.turns.entries(), ([k, v]) => [k, { ...v, pendingUserInputs: [...v.pendingUserInputs] }])),
      approvals: Object.fromEntries(Array.from(this.approvals.entries(), ([k, v]) => [k, { ...v }])),
      pendingCommands: this.pending.list().map((e) => ({ ...e })),
      ignoredStaleFrame: this.ignoredStaleFrame,
      droppedUnknownFrame: this.droppedUnknownFrame,
      schemaDrift: this.schemaDrift,
      schemaRevision: this.schemaRevision,
    };
  }
}

export function createBotSessionFoldController() {
  let fold = new SessionFold();
  let exited = false, eof = false;
  let cached: BotSessionSnapshot = fold.snapshot();
  const listeners = new Set<() => void>();
  const commit = () => { cached = fold.snapshot(); for (const l of listeners) l(); };
  return {
    getSnapshot: () => cached,
    getDelta: (itemId: string, field: string) => fold.items.getDelta(itemId, field),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispatchFrame: (frame: SessionFrame) => { fold.applyFrame(frame); commit(); },
    dispatchRawFrame: (raw: unknown) => { const ok = fold.applyRawFrame(raw); commit(); return ok; },
    seedItems: (items: SessionItem[]) => { fold.items.seed(items); commit(); },
    applySchemaInfo: (served: SchemaInfo, pinned: SchemaInfo) => { const d = fold.applySchemaInfo(served, pinned); commit(); return d; },
    enqueueCommand: (draft: string, commandId?: string) => { const e = fold.pending.enqueue(draft, commandId); commit(); return e; },
    recordCommandError: (commandId: string, rpcCode: number) => { const r = fold.pending.recordError(commandId, rpcCode); commit(); return r; },
    observeUserMessage: (commandId: string) => { const d = fold.pending.observeUserMessage(commandId); commit(); return d; },
    markProcessExited: () => { exited = true; fold.pending.markEphemeralTerminated(exited, eof); commit(); },
    markStreamEof: () => { eof = true; fold.pending.markEphemeralTerminated(exited, eof); commit(); },
    reset: () => { fold = new SessionFold(); exited = false; eof = false; commit(); },
  };
}
