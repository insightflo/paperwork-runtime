// Portions adapted from get-bb/bb (packages/domain/src/lifecycle-diagram.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import {
  ENDPOINT_TASK_INITIAL_STATUS,
  ENDPOINT_TASK_LIFECYCLE,
  ENDPOINT_TASK_LIFECYCLE_PREDICATES,
} from "./endpoint-task-lifecycle.js";
import {
  HEARTBEAT_RUN_INITIAL_STATUS,
  HEARTBEAT_RUN_LIFECYCLE,
  HEARTBEAT_RUN_LIFECYCLE_PREDICATES,
} from "./heartbeat-run-lifecycle.js";

type LifecycleDiagramRow = Readonly<Partial<Record<string, string>>>;
type LifecycleDiagramTable = Readonly<Record<string, LifecycleDiagramRow>>;
type LifecycleDiagramPredicateNames = Readonly<Record<string, readonly string[]>>;

interface RenderLifecycleMermaidArgs {
  initial: string;
  predicateNames: LifecycleDiagramPredicateNames;
  table: LifecycleDiagramTable;
}

interface LifecycleDiagramTransitionGroup {
  from: string;
  labels: string[];
  to: string;
}

/** Maps each move to the ordered names of the predicates it checks. */
export function lifecyclePredicateNames(
  predicates: Readonly<Record<string, object>>,
): LifecycleDiagramPredicateNames {
  return Object.fromEntries(
    Object.entries(predicates).map(([move, flags]) => [move, Object.keys(flags)]),
  );
}

function quoteMermaidEdgeLabel(label: string): string {
  return `"${label.replaceAll('"', "#quot;")}"`;
}

function createTransitionGroups(args: RenderLifecycleMermaidArgs): LifecycleDiagramTransitionGroup[] {
  const groups: LifecycleDiagramTransitionGroup[] = [];
  for (const [from, row] of Object.entries(args.table)) {
    for (const [move, to] of Object.entries(row)) {
      if (to === undefined) continue;
      const predicates = args.predicateNames[move] ?? [];
      const label = predicates.length > 0 ? `${move} ⟨${predicates.join(", ")}⟩` : move;
      const existing = groups.find((group) => group.from === from && group.to === to);
      if (existing) existing.labels.push(label);
      else groups.push({ from, labels: [label], to });
    }
  }
  return groups;
}

/** Deterministic `flowchart LR`: parallel edges between two statuses collapse into one labelled edge. */
export function renderLifecycleMermaid(args: RenderLifecycleMermaidArgs): string {
  const lines = ["flowchart LR", "    __start((start))"];
  for (const status of Object.keys(args.table)) lines.push(`    ${status}["${status}"]`);
  lines.push(`    __start --> ${args.initial}`);
  for (const group of createTransitionGroups(args)) {
    lines.push(
      `    ${group.from} -->|${quoteMermaidEdgeLabel(group.labels.join("<br/>"))}| ${group.to}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export const PAPERWORK_LIFECYCLE_DOC_PATH = "docs/lifecycle-diagrams.md";

/** Exact content of `docs/lifecycle-diagrams.md`; the drift-lock test compares the file to this. */
export function renderPaperworkLifecycleDoc(): string {
  const heartbeat = renderLifecycleMermaid({
    initial: HEARTBEAT_RUN_INITIAL_STATUS,
    predicateNames: lifecyclePredicateNames(HEARTBEAT_RUN_LIFECYCLE_PREDICATES),
    table: HEARTBEAT_RUN_LIFECYCLE,
  });
  const endpointTask = renderLifecycleMermaid({
    initial: ENDPOINT_TASK_INITIAL_STATUS,
    predicateNames: lifecyclePredicateNames(ENDPOINT_TASK_LIFECYCLE_PREDICATES),
    table: ENDPOINT_TASK_LIFECYCLE,
  });
  return [
    "<!-- GENERATED FILE — do not edit by hand -->",
    "<!-- Portions adapted from get-bb/bb (docs/lifecycle-diagrams.md @ 34bc22724fca) under MIT — see THIRD_PARTY_LICENSES.md §5. -->",
    "<!-- Source: packages/shared/src/lifecycle/{heartbeat-run,endpoint-task}-lifecycle.ts.",
    "     Regenerate: PAPERWORK_UPDATE_LIFECYCLE_DOC=1 pnpm vitest run packages/shared/src/lifecycle/ -->",
    "",
    "# Lifecycle state machines",
    "",
    "Rendered from `HEARTBEAT_RUN_LIFECYCLE` and `ENDPOINT_TASK_LIFECYCLE`.",
    "",
    "How to read these: each edge groups all moves that transition between the same two",
    "statuses. A label is `move ⟨predicates⟩`; a failing predicate refuses the move and",
    "leaves the status where it is. An **absent** edge means the move is not available from",
    "that status. Terminal statuses have no outgoing edges (strict absorption).",
    "",
    "## Heartbeat run",
    "",
    "Status writes go only through `setHeartbeatRunStatus` (see",
    "`server/src/services/heartbeat-lifecycle-runner.ts`).",
    "",
    "```mermaid",
    heartbeat.trimEnd(),
    "```",
    "",
    "## Endpoint task",
    "",
    "Guarded in `server/src/services/endpoint-bot-pairing.ts` (`ackTaskResult`).",
    "",
    "```mermaid",
    endpointTask.trimEnd(),
    "```",
    "",
  ].join("\n");
}
