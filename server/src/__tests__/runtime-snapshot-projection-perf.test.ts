import { describe, expect, it } from "vitest";
import { loadMissionRuntimeSnapshot } from "../services/missions/mission-runtime-snapshot.js";
import { createFakeDb, resolveAll } from "./hot-read-routes-perf-helpers.js";

describe("runtime snapshot projection performance", () => {
  it("uses explicit runtime snapshot projections and bounded rows", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = loadMissionRuntimeSnapshot(db, {
      companyId: "company-1",
      missionId: "mission-1",
    });
    const firstQueries = [...queries];
    queries.splice(0);
    const initialSelectCallCount = select.mock.calls.length;

    const workflowRunProjection = select.mock.calls[0]?.[0] as Record<string, unknown>;
    const transitionEventProjection = select.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(Object.keys(workflowRunProjection)).toEqual(expect.arrayContaining([
      "id", "companyId", "missionId", "status", "startedAt", "completedAt", "createdAt",
    ]));
    expect(Object.keys(workflowRunProjection)).toContain("metadata");
    expect(Object.keys(transitionEventProjection)).toEqual(expect.arrayContaining([
      "id", "companyId", "missionId", "workflowRunId", "workflowStepRunId", "heartbeatRunId",
      "eventType", "layer", "decision", "verdict", "reason", "reasonCode", "createdAt",
    ]));
    expect(Object.keys(transitionEventProjection)).toContain("payload");
    expect(firstQueries[0]?.limitValues).toEqual([100]);
    expect(firstQueries[1]?.limitValues).toEqual([200]);
    expect(firstQueries[2]?.limitValues).toEqual([200]);
    expect(firstQueries[4]?.limitValues).toEqual([100]);
    expect(firstQueries[5]?.limitValues).toEqual([100]);
    expect(firstQueries[6]?.limitValues).toEqual([100]);

    firstQueries[0]?.resolve([{ id: "run-1" }]);
    firstQueries[1]?.resolve([]);
    firstQueries[2]?.resolve([]);
    firstQueries[3]?.resolve([{ id: "issue-1" }]);
    for (const query of firstQueries.slice(4)) query.resolve([]);
    for (let attempt = 0; attempt < 10 && queries.length < 3; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(queries).toHaveLength(3);
    const dependentSelects = select.mock.calls.slice(initialSelectCallCount);
    expect(dependentSelects).toHaveLength(3);
    const stepRunProjection = dependentSelects[0]?.[0] as Record<string, unknown>;
    const heartbeatRunProjection = dependentSelects[1]?.[0] as Record<string, unknown>;
    expect(Object.keys(stepRunProjection)).toEqual(expect.arrayContaining([
      "id", "workflowRunId", "stepId", "issueId", "status", "retryCount", "executionGeneration",
      "lastDispatchAcceptedAt", "lastDispatchErrorAt", "lastDispatchErrorSummary", "startedAt", "completedAt",
    ]));
    expect(Object.keys(stepRunProjection)).not.toContain("metadata");
    expect(Object.keys(heartbeatRunProjection)).toEqual(expect.arrayContaining([
      "id", "companyId", "agentId", "issueId", "status", "startedAt", "finishedAt", "error",
      "exitCode", "signal", "errorCode", "logStore", "logRef", "logBytes", "createdAt", "updatedAt",
    ]));
    for (const omitted of ["usageJson", "resultJson", "stdoutExcerpt", "stderrExcerpt", "contextSnapshot"]) {
      expect(Object.keys(heartbeatRunProjection)).not.toContain(omitted);
    }
    expect(queries[0]?.limitValues).toEqual([500]);
    expect(queries[1]?.limitValues).toEqual([200]);
    expect(queries[2]?.limitValues).toEqual([50]);

    resolveAll(queries);
    await expect(pending).resolves.toMatchObject({
      missionId: "mission-1",
      comments: { controlSource: "display_only" },
    });
  });
});
