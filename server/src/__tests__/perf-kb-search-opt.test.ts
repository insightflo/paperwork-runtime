import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  agentKbGrants,
  heartbeatRuns,
  issues,
  missions,
  workflowRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperclipai/db";
import { assertEvidenceExists } from "../services/knowledge-pattern-read.js";
import { knowledgeService } from "../services/knowledge/base.js";

function evidenceTypeForProjection(projection: Record<string, unknown>): string {
  if (projection.id === missions.id) return "mission";
  if (projection.id === workflowRuns.id) return "workflow_run";
  if (projection.id === issues.id) return "issue";
  if (projection.id === workflowTransitionEvents.id) return "transition_event";
  if (projection.id === heartbeatRuns.id) return "heartbeat_run";
  throw new Error("unexpected evidence projection");
}

function makeEvidenceDb(rowsByType: Record<string, string[]>) {
  const queries: string[] = [];
  const db = {
    select(projection: Record<string, unknown>) {
      const type = evidenceTypeForProjection(projection);
      return {
        from: () => ({
          where: () => {
            queries.push(type);
            return Promise.resolve((rowsByType[type] ?? []).map((id) => ({ id })));
          },
        }),
      };
    },
  } as unknown as Db;
  return { db, queries };
}

describe("knowledge pattern evidence validation batching", () => {
  it("batches same-type evidence ids into one query per type", async () => {
    const companyId = randomUUID();
    const missionIds = [randomUUID(), randomUUID()];
    const issueId = randomUUID();
    const { db, queries } = makeEvidenceDb({
      mission: missionIds,
      issue: [issueId],
    });

    await expect(assertEvidenceExists(db, [
      { type: "mission", id: missionIds[0] },
      { type: "mission", id: missionIds[1] },
      { type: "pr", id: "owner/repo#123" },
      { type: "issue", id: issueId },
    ], companyId)).resolves.toBeUndefined();

    expect([...queries].sort()).toEqual(["issue", "mission"]);
  });

  it("preserves the original first-error ordering after batching", async () => {
    const companyId = randomUUID();
    const missingMissionId = randomUUID();
    const { db } = makeEvidenceDb({});

    await expect(assertEvidenceExists(db, [
      { type: "mission", id: missingMissionId },
      { type: "issue", id: "not-a-uuid" },
    ], companyId)).rejects.toThrow(`knowledge pattern evidence mission ${missingMissionId} does not exist`);

    await expect(assertEvidenceExists(db, [
      { type: "issue", id: "not-a-uuid" },
      { type: "mission", id: missingMissionId },
    ], companyId)).rejects.toThrow(/knowledge pattern evidence issue id must be a uuid/);
  });
});

type MockQueryChain = {
  innerJoin: ReturnType<typeof vi.fn>;
  where: ReturnType<typeof vi.fn>;
  orderBy: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
};

function makeQueryChain(rows: unknown[]): MockQueryChain {
  const chain = {} as MockQueryChain;
  chain.innerJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => {
    throw new Error("wide accessible-KB list query should not be used for retrieval access checks");
  });
  chain.limit = vi.fn(async () => rows);
  return chain;
}

describe("knowledge retrieval access check", () => {
  it("uses one narrow grant lookup instead of listing every accessible KB config", async () => {
    const now = new Date();
    const kbRow = {
      id: randomUUID(),
      companyId: randomUUID(),
      name: "Policies",
      type: "static",
      description: "",
      maxTokenBudget: 4096,
      configJson: { content: "Use isolated worktrees." },
      createdAt: now,
      updatedAt: now,
    };
    const kbChain = makeQueryChain([kbRow]);
    const grantChain = makeQueryChain([{ id: randomUUID() }]);
    const projections: unknown[] = [];
    const db = {
      select: vi.fn((projection?: Record<string, unknown>) => {
        projections.push(projection);
        return {
          from: vi.fn(() => (
            projection?.id === agentKbGrants.id ? grantChain : kbChain
          )),
        };
      }),
    } as unknown as Db;

    const result = await knowledgeService.retrieve(db, {
      kbId: kbRow.id,
      query: "worktrees",
      agentId: randomUUID(),
    });

    expect(result.error).toBeUndefined();
    expect(result.content).toBe("Use isolated worktrees.");
    expect(grantChain.limit).toHaveBeenCalledTimes(1);
    const grantProjection = projections[1] as Record<string, unknown>;
    expect(Object.keys(grantProjection)).toEqual(["id"]);
    expect(grantProjection.id).toBe(agentKbGrants.id);
  });
});
