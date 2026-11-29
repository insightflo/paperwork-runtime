import { describe, expect, it, vi } from "vitest";
import { getDefaultCompanyGoal } from "../services/goals.js";
import { projectService } from "../services/projects.js";

function makeQueryChain(label: string, rows: unknown[], events: string[]) {
  let resolveRows!: (value: unknown[]) => void;
  const settled = new Promise<unknown[]>((resolve) => {
    resolveRows = resolve;
  });
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.groupBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.offset = vi.fn(() => chain);
  chain.then = (onFulfilled?: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) => {
    events.push(`${label}:await`);
    return settled.then(onFulfilled, onRejected);
  };
  chain.resolve = () => resolveRows(rows);
  return chain;
}

function createSelectDb(chains: any[]) {
  let index = 0;
  return {
    select: vi.fn(() => {
      const chain = chains[index];
      index += 1;
      if (!chain) throw new Error("unexpected select call");
      return chain;
    }),
  };
}

function flushMicrotasks() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

describe("perf list routes optimization", () => {
  it("uses one bounded prioritized query for the default company goal", async () => {
    const events: string[] = [];
    const goalRow = { id: "goal-1", companyId: "company-1", title: "Company goal" };
    const chain = makeQueryChain("goals", [goalRow], events);
    const db = createSelectDb([chain]);

    const resultPromise = getDefaultCompanyGoal(db as any, "company-1");
    chain.resolve();
    const result = await resultPromise;

    expect(result).toBe(goalRow);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(chain.where).toHaveBeenCalledTimes(1);
    expect(chain.orderBy).toHaveBeenCalledTimes(1);
    expect(chain.orderBy.mock.calls[0]).toHaveLength(2);
    expect(chain.limit).toHaveBeenCalledWith(1);
  });

  it("starts project goal and workspace reads together and preserves the enriched shape", async () => {
    const events: string[] = [];
    const now = new Date("2026-01-02T03:04:05.000Z");
    const companyId = "company-1";
    const projectId = "11111111-1111-4111-8111-111111111111";
    const goalId = "22222222-2222-4222-8222-222222222222";
    const workspaceId = "33333333-3333-4333-8333-333333333333";
    const projectRow = {
      id: projectId,
      companyId,
      goalId: null,
      name: "Alpha Project",
      description: null,
      status: "active",
      leadAgentId: null,
      targetDate: null,
      color: "#3366ff",
      pauseReason: null,
      pausedAt: null,
      executionWorkspacePolicy: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const secondProjectRow = {
      ...projectRow,
      id: "44444444-4444-4444-8444-444444444444",
      name: "Beta Project",
    };
    const workspaceRow = {
      id: workspaceId,
      companyId,
      projectId,
      name: "Repo",
      sourceType: "git_repo",
      cwd: null,
      repoUrl: "https://github.com/acme/repo.git",
      repoRef: "main",
      defaultRef: "main",
      visibility: "default",
      setupCommand: null,
      cleanupCommand: null,
      remoteProvider: null,
      remoteWorkspaceRef: null,
      sharedWorkspaceKey: null,
      metadata: null,
      isPrimary: true,
      createdAt: now,
      updatedAt: now,
    };
    const projectsChain = makeQueryChain("projects", [projectRow, secondProjectRow], events);
    const goalsChain = makeQueryChain("goal-links", [{ projectId, goalId, goalTitle: "Company goal" }], events);
    const workspacesChain = makeQueryChain("workspaces", [workspaceRow], events);
    const runtimeChain = makeQueryChain("runtime-services", [], events);
    const db = createSelectDb([projectsChain, goalsChain, workspacesChain, runtimeChain]);

    const resultPromise = projectService(db as any).list(companyId);
    projectsChain.resolve();
    await flushMicrotasks();

    expect(db.select).toHaveBeenCalledTimes(3);
    expect(events).toContain("goal-links:await");
    expect(events).toContain("workspaces:await");

    goalsChain.resolve();
    workspacesChain.resolve();
    await flushMicrotasks();
    expect(db.select).toHaveBeenCalledTimes(4);

    runtimeChain.resolve();
    const result = await resultPromise;

    expect(result).toHaveLength(2);
    expect(result.map((project) => project.id)).toEqual([projectId, secondProjectRow.id]);
    const project = result[0]!;
    expect(project.id).toBe(projectId);
    expect(project.goalIds).toEqual([goalId]);
    expect(project.goals).toEqual([{ id: goalId, title: "Company goal" }]);
    expect(project.workspaces).toHaveLength(1);
    expect(project.workspaces[0]).toMatchObject({ id: workspaceId, runtimeServices: [] });
    expect(project.primaryWorkspace).toMatchObject({ id: workspaceId });
    expect(project.codebase).toMatchObject({
      workspaceId,
      repoUrl: "https://github.com/acme/repo.git",
      repoName: "repo",
      defaultRef: "main",
    });
  });
});
