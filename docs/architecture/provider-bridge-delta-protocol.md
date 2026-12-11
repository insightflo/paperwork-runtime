<!-- Portions adapted from get-bb/bb (docs/provider-bridge-protocol.md @ 34bc22724fca) under MIT — see THIRD_PARTY_LICENSES.md §5. -->

# Provider Bridge Delta Protocol

`@paperwork/adapter-utils` ships a small, dependency-free toolkit for turning
provider output into Paperwork transcript entries and for proving that two
providers behave the same. It lives in
`packages/adapter-utils/src/provider-bridge/` and
`packages/adapter-utils/src/provider-parity/` and is purely additive: no
existing adapter, server route, or UI code depends on it yet.

## Why deltas

CLI and RPC providers stream partial text, tool output, and usage in
provider-specific shapes. The bridge protocol normalizes those into a single
stream of `ThreadDelta` events. One assembler then produces the same
`TranscriptEntry[]` regardless of the provider, so UI and recovery logic never
need provider-specific parsing.

## Wire format: `thread/delta` (grammar v3)

Deltas are delivered in the `thread/delta` notification
(`THREAD_DELTA_NOTIFICATION_METHOD`). `ASSEMBLER_GRAMMAR_VERSION` is `3`; bump it
whenever the lifecycle rules below change.

| `kind`               | Required fields                         | Meaning                                              |
| -------------------- | --------------------------------------- | ---------------------------------------------------- |
| `turn.started`       | `providerTurnId`                        | Opens a turn.                                        |
| `turn.completed`     | `providerTurnId`, `status`              | Closes the turn (`completed`/`failed`/`interrupted`). |
| `item.started`       | `itemKey`, `shape`                      | Opens an item; optional `name`, `input`.             |
| `item.text_delta`    | `itemKey`, `channel`, `text`            | Incremental text.                                    |
| `item.text_snapshot` | `itemKey`, `channel`, `text`            | Cumulative text so far (not an increment).           |
| `item.output_delta`  | `itemKey`, `channel`, `text`            | Command output (`stdout`/`stderr`/`diff`).           |
| `item.completed`     | `itemKey`                               | Closes the item; optional `exitCode`, `status`, `text`. |
| `usage.reported`     | token/cost fields (all optional)        | Adds to usage totals.                                |
| `error.raised`       | `message`                               | Provider error; shown as a `stderr` entry.           |

`isThreadDelta` validates these shapes at runtime using plain TypeScript. The
package has no runtime dependencies, so there is no schema library involved.

### `DeltaItemShape`

`fileRead`, `search`, `delegation`, `planSteps`, `backgroundTask`, `command`,
`fileChange`, `extension`, `assistant`, `thinking`.

`assistant` and `thinking` items carry text only. Every other shape projects to a
`tool_call` on start and a `tool_result` on completion.

### Item keys

`itemKey` is a single string. Use `formatDeltaItemKey({ providerItemId, channel,
parentRef })` and `parseDeltaItemKey(key)` to build and read structured keys.
Parts are joined with `THREAD_DELTA_KEY_SEPARATOR` (`\u001f`), so a part may
never contain that character.

## Lifecycle grammar

`TranscriptEventGrammar` checks the legal order:

```
turn.started
  -> item.started
       -> (item.text_delta | item.text_snapshot | item.output_delta)*
  -> item.completed
turn.completed
```

Violations are **recorded, never thrown**, so a misbehaving provider cannot
crash a stream. Each `GrammarViolation` has `code`, `eventType`, and optional
`itemKey` / `turnId`.

| Code                              | Trigger                                         |
| --------------------------------- | ----------------------------------------------- |
| `turn_already_active`             | `turn.started` while a turn is open.            |
| `turn_not_active`                 | `turn.completed` with no open turn.             |
| `turn_id_mismatch`                | `turn.completed` for a different turn id.       |
| `turn_completed_with_open_items`  | Turn closed while items are still open.         |
| `event_outside_turn`              | `item.started` outside a turn.                  |
| `duplicate_item_start`            | Same `itemKey` started twice.                   |
| `delta_for_unknown_item`          | Delta for an item that never started.           |
| `delta_after_completion`          | Delta for an item that already completed.       |
| `completion_for_unknown_item`     | Completion for an item that never started.      |
| `duplicate_completion`            | Item completed twice.                           |

## Assembler

```ts
import { createDeltaAssembler } from "@paperwork/adapter-utils";

const assembler = createDeltaAssembler({ providerId: "codex", textDeltaFlushMs: 50 });
for (const delta of deltas) assembler.push(delta); // returns events finalized by this call
assembler.flush();                                 // force-flush pending text
const { entries, usage, grammarViolations } = assembler.snapshot();
```

- **Coalescing**: adjacent text chunks for the same `(itemKey, channel)` are
  merged into one entry. A buffer flushes when `textDeltaFlushMs`
  (`TEXT_DELTA_FLUSH_MS = 50`) has elapsed since its first chunk, on any
  structural event (item/turn boundary), or on `flush()`. Inject `now` for
  deterministic tests.
- **Snapshots**: `item.text_snapshot` goes through `diffCumulativeText`. A
  monotonic extension emits only the new suffix. A non-monotonic snapshot is a
  *reset*: pending text is flushed and the full new text is emitted as an entry
  with `delta: false`.
- **Projection** to `TranscriptEntry` (type-only import from `../types.js`):
  text becomes `assistant`/`thinking` entries (`delta: true` when streamed);
  tool-like items become `tool_call` + `tool_result` (`isError` when the item
  failed or `exitCode !== 0`); `turn.completed` becomes a `result` entry with
  that turn's usage; `error.raised` becomes `stderr`.
- **Usage**: `usage.reported` events are summed into `inputTokens`,
  `outputTokens`, `cachedInputTokens`, and `costUsd`.
- `reset()` clears all state, including grammar violations.

## `scripted_echo` adapter

`createScriptedEchoAdapter(options)` returns a `ServerAdapterModule`
(`type: "scripted_echo"`) that replays a deterministic script as NDJSON through
`onLog`. It never spawns an external LLM CLI.

| Option               | Effect                                                              |
| -------------------- | ------------------------------------------------------------------- |
| `steps`              | `assistant` / `thinking` (with `chunks`) and `command` steps.       |
| `delayMs`            | Pause between emitted lines.                                        |
| `crashOnStep`        | Exit 1 (`scripted_crash`) before that step is emitted.              |
| `malformedJsonLine`  | Insert one malformed JSON line at that line index.                  |
| `missingResultEvent` | Drop the final `turn.completed` / `result` event.                   |
| `authRequired`       | Fail at once (`scripted_auth_required`); `testEnvironment` fails.   |
| `stallAfterChunks`   | Stop after N lines and report `timedOut` (`scripted_stall`).        |
| `recoveryHint`       | Returned in `errorMeta.recoveryHint` and the environment check hint. |
| `emitDeltas`         | `true` (default): `ThreadDelta` lines. `false`: plain echo events.  |

`parseScriptedEchoStdout(stdout)` turns a captured stream back into
`{ deltas, entries, malformedLineCount, sawResult, grammarViolations }`.

## Provider parity harness

`provider-parity/parity-harness.ts` replays recorded NDJSON fixtures through two
"legs" and compares the projected transcripts.

```ts
const baseline = runParityCell({ id: "claude", kind: "stdout", parseLine: claudeParser }, claudeFixture);
const candidate = runParityCell({ id: "echo", kind: "delta", parseLine: parseScriptedEchoDeltaLine }, echoLines);
const { ok, diffs, suppressed } = compareParityCells(baseline, candidate, [
  { field: "kind:thinking", reason: "provider does not stream reasoning" },
]);
```

- A `stdout` leg uses a `StdoutLineParser`; a `delta` leg feeds a fresh assembler.
- `ParityCellResult` reports `rowCount`, per-kind counts (`countParityInputs`),
  `entries`, grammar violations, and usage.
- `compareParityCells` flags any difference in `rowCount` or in a `kind:<kind>`
  count, plus a **grammar-violation increase** (fewer violations is not a
  regression).
- Allowlisted fields (`rowCount`, `kind:<kind>`, `grammarViolations`) move to
  `suppressed` with their reason, so intentional drift stays auditable.

## Constraints

- Zero runtime dependencies in `@paperwork/adapter-utils`.
- Additive only: nothing here changes `types.ts` or existing adapters.
