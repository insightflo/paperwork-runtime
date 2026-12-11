// Portions adapted from get-bb/bb (packages/provider-bridge-protocol/src/thread-event-grammar.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

import type { ThreadDelta } from "./delta-types.js";

export type GrammarViolationCode =
  | "turn_already_active"
  | "turn_not_active"
  | "turn_id_mismatch"
  | "turn_completed_with_open_items"
  | "event_outside_turn"
  | "duplicate_item_start"
  | "delta_for_unknown_item"
  | "delta_after_completion"
  | "completion_for_unknown_item"
  | "duplicate_completion";

export interface GrammarViolation {
  code: GrammarViolationCode;
  eventType: string;
  itemKey?: string;
  turnId?: string;
  message: string;
}

/**
 * Lifecycle checker for `turn.started -> item.started -> (text|output deltas)*
 * -> item.completed -> turn.completed`. Violations are recorded, never thrown,
 * so a misbehaving provider cannot crash the stream.
 */
export class TranscriptEventGrammar {
  private activeTurnId: string | null = null;
  private readonly open = new Set<string>();
  private readonly closed = new Set<string>();
  private readonly recorded: GrammarViolation[] = [];

  /** Feed one delta; returns only the violations it caused. */
  observe(delta: ThreadDelta): GrammarViolation[] {
    const before = this.recorded.length;
    switch (delta.kind) {
      case "turn.started":
        this.onTurnStarted(delta.providerTurnId);
        break;
      case "turn.completed":
        this.onTurnCompleted(delta.providerTurnId);
        break;
      case "item.started":
        this.onItemStarted(delta.itemKey);
        break;
      case "item.text_delta":
      case "item.text_snapshot":
      case "item.output_delta":
        this.onItemDelta(delta.kind, delta.itemKey);
        break;
      case "item.completed":
        this.onItemCompleted(delta.itemKey);
        break;
      case "usage.reported":
      case "error.raised":
        break;
    }
    return this.recorded.slice(before);
  }

  violations(): GrammarViolation[] {
    return [...this.recorded];
  }

  isItemOpen(itemKey: string): boolean {
    return this.open.has(itemKey);
  }

  currentTurnId(): string | null {
    return this.activeTurnId;
  }

  reset(): void {
    this.activeTurnId = null;
    this.open.clear();
    this.closed.clear();
    this.recorded.length = 0;
  }

  private record(
    code: GrammarViolationCode,
    eventType: string,
    message: string,
    extra: { itemKey?: string; turnId?: string } = {},
  ): void {
    this.recorded.push({ code, eventType, message, ...extra });
  }

  private onTurnStarted(turnId: string): void {
    if (this.activeTurnId !== null) {
      this.record("turn_already_active", "turn.started", `turn ${turnId} started while ${this.activeTurnId} is active`, { turnId });
    }
    this.activeTurnId = turnId;
    this.open.clear();
    this.closed.clear();
  }

  private onTurnCompleted(turnId: string): void {
    if (this.activeTurnId === null) {
      this.record("turn_not_active", "turn.completed", `turn ${turnId} completed with no active turn`, { turnId });
      return;
    }
    if (this.activeTurnId !== turnId) {
      this.record("turn_id_mismatch", "turn.completed", `turn ${turnId} completed but ${this.activeTurnId} is active`, { turnId });
    }
    for (const itemKey of this.open) {
      this.record("turn_completed_with_open_items", "turn.completed", `item left open at turn completion`, { itemKey, turnId });
      this.closed.add(itemKey);
    }
    this.open.clear();
    this.activeTurnId = null;
  }

  private onItemStarted(itemKey: string): void {
    if (this.activeTurnId === null) {
      this.record("event_outside_turn", "item.started", "item started outside an active turn", { itemKey });
    }
    if (this.open.has(itemKey) || this.closed.has(itemKey)) {
      this.record("duplicate_item_start", "item.started", "item started more than once", { itemKey });
      return;
    }
    this.open.add(itemKey);
  }

  private onItemDelta(eventType: string, itemKey: string): void {
    if (this.open.has(itemKey)) return;
    if (this.closed.has(itemKey)) {
      this.record("delta_after_completion", eventType, "delta received for an already completed item", { itemKey });
      return;
    }
    this.record("delta_for_unknown_item", eventType, "delta received for an item that never started", { itemKey });
  }

  private onItemCompleted(itemKey: string): void {
    if (this.open.delete(itemKey)) {
      this.closed.add(itemKey);
      return;
    }
    if (this.closed.has(itemKey)) {
      this.record("duplicate_completion", "item.completed", "item completed more than once", { itemKey });
      return;
    }
    this.record("completion_for_unknown_item", "item.completed", "completion received for an item that never started", { itemKey });
  }
}
