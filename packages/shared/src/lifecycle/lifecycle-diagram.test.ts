// Portions adapted from get-bb/bb (packages/domain/test/lifecycle-diagram.test.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HEARTBEAT_RUN_STATUSES } from "../constants.js";
import {
  ENDPOINT_TASK_LIFECYCLE,
  ENDPOINT_TASK_STATUSES,
  transitionEndpointTask,
  type EndpointTaskLifecycleState,
} from "./endpoint-task-lifecycle.js";
import {
  HEARTBEAT_RUN_LIFECYCLE,
  heartbeatRunMoveTarget,
  nextHeartbeatRunStatus,
  transitionHeartbeatRun,
  type HeartbeatRunLifecycleState,
  type HeartbeatRunMove,
} from "./heartbeat-run-lifecycle.js";
import {
  PAPERWORK_LIFECYCLE_DOC_PATH,
  lifecyclePredicateNames,
  renderLifecycleMermaid,
  renderPaperworkLifecycleDoc,
} from "./lifecycle-diagram.js";

const TERMINAL = ["succeeded", "failed", "cancelled", "timed_out"] as const;
const MOVES: HeartbeatRunMove[] = [
  "claim.start", "run.succeed", "run.fail", "run.cancel", "run.timeout", "reaper.orphan_fail",
];
const docUrl = new URL(`../../../../${PAPERWORK_LIFECYCLE_DOC_PATH}`, import.meta.url);
const facts = { hasClaimLease: true, withinDeadline: true };

describe("heartbeat run lifecycle table", () => {
  it("is exhaustive over HEARTBEAT_RUN_STATUSES and every target is a known status", () => {
    expect(Object.keys(HEARTBEAT_RUN_LIFECYCLE).sort()).toEqual([...HEARTBEAT_RUN_STATUSES].sort());
    for (const row of Object.values(HEARTBEAT_RUN_LIFECYCLE)) {
      for (const target of Object.values(row)) expect(HEARTBEAT_RUN_STATUSES).toContain(target);
    }
  });

  it("absorbs terminal states: no move leaves them", () => {
    for (const status of TERMINAL) {
      expect(HEARTBEAT_RUN_LIFECYCLE[status]).toEqual({});
      for (const move of MOVES) {
        const state: HeartbeatRunLifecycleState = { status, ...facts };
        const result = transitionHeartbeatRun(state, { move });
        expect(result.refusal).toMatchObject({ code: "terminal_absorbed", status, move });
        expect(result.nextState).toBe(state);
        expect(result.effects).toEqual([]);
      }
    }
  });

  it("applies every legal move and emits a live-event effect", () => {
    for (const status of ["queued", "running"] as const) {
      for (const move of MOVES) {
        const target = nextHeartbeatRunStatus(status, move);
        const result = transitionHeartbeatRun({ status, ...facts }, { move });
        if (target === undefined) {
          expect(result.refusal?.code).toBe("illegal_move");
          continue;
        }
        expect(result.refusal).toBeNull();
        expect(result.nextState.status).toBe(target);
        expect(result.effects[0]).toEqual({ kind: "publish_live_event", status: target });
      }
    }
  });

  it("refuses illegal moves (queued cannot succeed) and failing predicates", () => {
    expect(transitionHeartbeatRun({ status: "queued", ...facts }, { move: "run.succeed" }).refusal)
      .toMatchObject({ code: "illegal_move" });
    expect(transitionHeartbeatRun({ status: "queued", ...facts, hasClaimLease: false }, { move: "claim.start" }).refusal)
      .toMatchObject({ code: "predicate_failed", predicate: "hasClaimLease" });
    expect(transitionHeartbeatRun({ status: "queued", ...facts, withinDeadline: false }, { move: "claim.start" }).refusal)
      .toMatchObject({ code: "predicate_failed", predicate: "withinDeadline" });
  });

  it("requeues a wakeup only for orphan reaping and resolves move targets", () => {
    const reaped = transitionHeartbeatRun({ status: "running", ...facts }, { move: "reaper.orphan_fail" });
    expect(reaped.effects).toContainEqual({ kind: "requeue_wakeup", reason: "orphan_reaped" });
    expect(heartbeatRunMoveTarget("run.timeout")).toBe("timed_out");
  });
});

describe("endpoint task lifecycle table", () => {
  const ok: EndpointTaskLifecycleState = {
    status: "pending", deviceNotRevoked: true, folderPolicyAllowed: true, notAcked: true,
  };

  it("is exhaustive and absorbs terminal tasks", () => {
    expect(Object.keys(ENDPOINT_TASK_LIFECYCLE).sort()).toEqual([...ENDPOINT_TASK_STATUSES].sort());
    for (const status of ["completed", "failed"] as const) {
      for (const move of ["task.complete", "task.fail", "task.cancel"] as const) {
        expect(transitionEndpointTask({ ...ok, status }, { move }).refusal)
          .toMatchObject({ code: "terminal_absorbed" });
      }
    }
  });

  it("completes or fails a pending task and checks predicates", () => {
    expect(transitionEndpointTask(ok, { move: "task.complete" }).nextState.status).toBe("completed");
    expect(transitionEndpointTask(ok, { move: "task.fail" }).nextState.status).toBe("failed");
    expect(transitionEndpointTask({ ...ok, deviceNotRevoked: false }, { move: "task.complete" }).refusal)
      .toMatchObject({ code: "predicate_failed", predicate: "deviceNotRevoked" });
  });
});

describe("renderLifecycleMermaid", () => {
  it("groups parallel edges with predicate labels", () => {
    const diagram = renderLifecycleMermaid({
      initial: "a",
      predicateNames: { go: ["ready"], halt: [], retry: [] },
      table: { a: { go: "b", retry: "b" }, b: { halt: "a", go: "b" } },
    });
    expect(diagram).toBe([
      "flowchart LR", "    __start((start))", '    a["a"]', '    b["b"]', "    __start --> a",
      '    a -->|"go ⟨ready⟩<br/>retry"| b', '    b -->|"halt"| a', '    b -->|"go ⟨ready⟩"| b', "",
    ].join("\n"));
    expect(lifecyclePredicateNames({ go: { ready: true } })).toEqual({ go: ["ready"] });
  });
});

describe("docs/lifecycle-diagrams.md drift lock", () => {
  it("equals renderPaperworkLifecycleDoc()", () => {
    if (process.env.PAPERWORK_UPDATE_LIFECYCLE_DOC === "1") {
      writeFileSync(fileURLToPath(docUrl), renderPaperworkLifecycleDoc());
    }
    expect(existsSync(docUrl)).toBe(true);
    const doc = readFileSync(docUrl, "utf8");
    expect(doc).toBe(renderPaperworkLifecycleDoc());
    expect(doc.startsWith("<!-- GENERATED FILE — do not edit by hand -->\n")).toBe(true);
    expect(doc).toContain("<!-- Portions adapted from get-bb/bb (docs/lifecycle-diagrams.md @ 34bc22724fca) under MIT");
  });
});
