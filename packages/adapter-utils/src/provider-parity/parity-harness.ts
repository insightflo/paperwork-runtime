// Portions adapted from get-bb/bb (packages/provider-parity/src/index.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

import type { StdoutLineParser, TranscriptEntry } from "../types.js";
import { createDeltaAssembler, type AssembledUsage } from "../provider-bridge/delta-assembler.js";
import type { ThreadDelta } from "../provider-bridge/delta-types.js";
import type { GrammarViolation } from "../provider-bridge/event-grammar.js";

/** One side of a parity comparison: either a stdout line parser or a delta parser. */
export type ParityLeg =
  | { id: string; kind: "stdout"; parseLine: StdoutLineParser }
  | { id: string; kind: "delta"; parseLine: (line: string) => ThreadDelta[] };

export interface ParityCellSpec {
  cellId: string;
  leg: ParityLeg;
  fixtureLines: string[];
}

export interface ParityCellResult {
  legId: string;
  rowCount: number;
  /** Entry kind -> number of projected rows. */
  kindCounts: Record<string, number>;
  entries: TranscriptEntry[];
  grammarViolations: GrammarViolation[];
  grammarViolationCount: number;
  usage: AssembledUsage;
}

export interface ParityDiffEntry {
  /** `rowCount`, `kind:<entryKind>`, `grammarViolations`, or `usage.<field>`. */
  field: string;
  /** Set to `"usage"` for usage drift entries (`field` is then `usage.<field>`). */
  kind?: "usage";
  baseline: number;
  candidate: number;
}

export interface ParityAllowlistEntry {
  /** Matches `ParityDiffEntry.field`, e.g. `usage.inputTokens`. */
  field: string;
  /** Optional discriminator; `"usage"` entries must use a `usage.<field>` field. */
  kind?: "usage";
  reason: string;
}

const USAGE_FIELDS = ["inputTokens", "outputTokens", "cachedInputTokens", "costUsd"] as const;
const COST_USD_TOLERANCE = 1e-9;

export interface ParityComparison {
  ok: boolean;
  /** Non-allowlisted regressions; `ok` is true only when this is empty. */
  diffs: ParityDiffEntry[];
  /** Differences hidden by the allowlist, kept for auditability. */
  suppressed: Array<ParityDiffEntry & { reason: string }>;
}

/** Fixed fake clock keeps replays deterministic and text coalescing independent of wall time. */
const FIXTURE_TS = new Date(0).toISOString();

export function countParityInputs(entries: readonly TranscriptEntry[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of entries) counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
  return counts;
}

function usageFromEntries(entries: readonly TranscriptEntry[]): AssembledUsage {
  const usage: AssembledUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 };
  for (const entry of entries) {
    if (entry.kind !== "result") continue;
    usage.inputTokens += entry.inputTokens;
    usage.outputTokens += entry.outputTokens;
    usage.cachedInputTokens += entry.cachedTokens;
    usage.costUsd += entry.costUsd;
  }
  return usage;
}

/** Replay recorded NDJSON fixture lines through one leg and summarise the projection. */
export function runParityCell(leg: ParityLeg, fixtureLines: readonly string[]): ParityCellResult {
  const lines = fixtureLines.filter((line) => line.trim().length > 0);
  let entries: TranscriptEntry[];
  let grammarViolations: GrammarViolation[] = [];
  let usage: AssembledUsage;

  if (leg.kind === "stdout") {
    entries = lines.flatMap((line) => leg.parseLine(line, FIXTURE_TS));
    usage = usageFromEntries(entries);
  } else {
    const assembler = createDeltaAssembler({ providerId: leg.id, now: () => 0 });
    for (const line of lines) for (const delta of leg.parseLine(line)) assembler.push(delta);
    assembler.flush();
    const snapshot = assembler.snapshot();
    entries = snapshot.entries;
    grammarViolations = snapshot.grammarViolations;
    usage = snapshot.usage;
  }

  return {
    legId: leg.id,
    rowCount: entries.length,
    kindCounts: countParityInputs(entries),
    entries,
    grammarViolations,
    grammarViolationCount: grammarViolations.length,
    usage,
  };
}

export function runParityCellSpec(spec: ParityCellSpec): ParityCellResult {
  return runParityCell(spec.leg, spec.fixtureLines);
}

/**
 * Compare two legs. Any row-count or entry-kind difference is flagged, as is a
 * grammar-violation increase (candidate fewer than baseline is not a regression).
 * Allowlisted fields move to `suppressed` instead of failing the comparison.
 */
export function compareParityCells(
  baseline: ParityCellResult,
  candidate: ParityCellResult,
  allowlist: readonly ParityAllowlistEntry[] = [],
): ParityComparison {
  const found: ParityDiffEntry[] = [];
  if (baseline.rowCount !== candidate.rowCount) {
    found.push({ field: "rowCount", baseline: baseline.rowCount, candidate: candidate.rowCount });
  }
  const kinds = new Set([...Object.keys(baseline.kindCounts), ...Object.keys(candidate.kindCounts)]);
  for (const kind of [...kinds].sort()) {
    const base = baseline.kindCounts[kind] ?? 0;
    const cand = candidate.kindCounts[kind] ?? 0;
    if (base !== cand) found.push({ field: `kind:${kind}`, baseline: base, candidate: cand });
  }
  if (candidate.grammarViolationCount > baseline.grammarViolationCount) {
    found.push({
      field: "grammarViolations",
      baseline: baseline.grammarViolationCount,
      candidate: candidate.grammarViolationCount,
    });
  }

  for (const name of USAGE_FIELDS) {
    const base = baseline.usage[name];
    const cand = candidate.usage[name];
    const drifted = name === "costUsd" ? Math.abs(base - cand) > COST_USD_TOLERANCE : base !== cand;
    if (drifted) found.push({ field: `usage.${name}`, kind: "usage", baseline: base, candidate: cand });
  }

  const reasons = new Map(allowlist.map((entry) => [entry.field, entry.reason]));
  const diffs: ParityDiffEntry[] = [];
  const suppressed: ParityComparison["suppressed"] = [];
  for (const diff of found) {
    const reason = reasons.get(diff.field);
    if (reason === undefined) diffs.push(diff);
    else suppressed.push({ ...diff, reason });
  }
  return { ok: diffs.length === 0, diffs, suppressed };
}
