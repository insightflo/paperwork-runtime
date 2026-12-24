// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import {
  compileMissionViaRust,
  lintNodesViaRust,
  resolveKbCoreBin,
  runKbCoreSubcommand,
  scoreNodesViaRust,
} from "../services/knowledge/kb-core-client.js";
import { applyWorkflowAndAgentKbContext } from "../services/knowledge/kb-auto-compile.js";
import { upsertKbNode } from "../services/knowledge/kb-nodes.js";
import { buildMissionPlanningDescription } from "../services/missions/mission-planning-description.js";
import { buildRevisionMissionPlanningDescription } from "../services/missions/mission-revision-planning.js";
import { knowledgeBases, knowledgeNodes, missions } from "@paperwork/db";

const savedBin = process.env.PAPERCLIP_KB_CORE_BIN;
const hasRustBin = Boolean(resolveKbCoreBin());

afterEach(() => {
  if (savedBin === undefined) delete process.env.PAPERCLIP_KB_CORE_BIN;
  else process.env.PAPERCLIP_KB_CORE_BIN = savedBin;
});

describe.runIf(hasRustBin)("kb-core Rust binary parity", () => {
  it("scores Korean NFC vs NFD identically with deterministic tie-break", async () => {
    const res = await scoreNodesViaRust({
      schemaVersion: 1,
      query: "리서치 워크트리",
      limit: 5,
      nodes: [
        { id: "b", slug: "b", title: "리서치 워크트리 가이드", summary: "요약", content: "본문", tags: ["리서치"], certified: true },
        { id: "a", slug: "a", title: "리서치 워크트리 가이드", summary: "요약", content: "본문", tags: ["리서치"], certified: true },
      ],
    });
    expect(res.hits.map((h) => h.id)).toEqual(["a", "b"]);
    expect(res.hits[0]!.score).toBe(res.hits[1]!.score);
    expect(res.hits[0]!.score).toBeGreaterThan(0);
  });

  it("lints NFD vs NFC duplicate titles, broken links, orphans, and uncertified stale nodes", async () => {
    const now = 1_763_856_000_000;
    const old = now - 100 * 86_400_000;
    const res = await lintNodesViaRust({
      schemaVersion: 1,
      nowEpochMs: now,
      staleDays: 90,
      nodes: [
        { id: "n1", kbId: "kb1", parentId: null, title: "가이드", status: "active", certified: true, linkedNodeIds: ["missing"], updatedAtEpochMs: old },
        { id: "n2", kbId: "kb1", parentId: null, title: "가이드", status: "active", certified: false, linkedNodeIds: ["n3"], updatedAtEpochMs: old },
        { id: "n3", kbId: "kb1", parentId: null, title: "은퇴노드", status: "retired", certified: false, linkedNodeIds: [], updatedAtEpochMs: now },
      ],
    });
    const codes = res.findings.map((f) => `${f.nodeId}:${f.code}`);
    expect(codes).toContain("n1:broken_link_missing");
    expect(codes).toContain("n2:broken_link_retired");
    expect(codes).toContain("n2:orphan");
    expect(codes).toContain("n2:stale_uncertified");
    expect(codes).toContain("n2:duplicate_title");
    expect(codes).not.toContain("n1:duplicate_title");
    expect(res.staleRetireCandidateIds).toEqual(["n2"]);
  });

  it("compiles mission deterministically with grounded sourceRefs and top-3 wikilinks", async () => {
    const res = await compileMissionViaRust({
      schemaVersion: 1,
      missionId: "11111111-1111-4111-8111-111111111111",
      missionTitle: "KB Tree Ontology Rollout",
      completedAt: "2026-11-23T00:00:00.000Z",
      highlights: ["OpenKB tree indexing and SAG-Wiki evidence scoring"],
      existingNodes: [
        { id: "e1", title: "OpenKB Tree", tags: ["openkb", "tree"] },
        { id: "e2", title: "Ontology Graph", tags: ["ontology"] },
        { id: "e3", title: "Rollout Checklist", tags: ["rollout", "kb"] },
        { id: "e4", title: "Unrelated Topic", tags: ["other"] },
      ],
    });
    expect(res.slug).toBe("kb-tree-ontology-rollout");
    expect(res.linkedNodeIds.length).toBe(3);
    expect(res.linkedNodeIds).not.toContain("e4");
    expect(res.sourceRefs[0]).toMatchObject({ type: "mission", id: "11111111-1111-4111-8111-111111111111" });
  });

  it("fails closed when schemaVersion != 1", async () => {
    await expect(
      runKbCoreSubcommand("score-nodes", { schemaVersion: 2, query: "test", limit: 5, nodes: [] }),
    ).rejects.toThrow(/unsupported schemaVersion: 2/);
  });

  it("handles extreme staleDays without overflow and flags broken parentId", async () => {
    const res = await lintNodesViaRust({
      schemaVersion: 1,
      nowEpochMs: 1_763_856_000_000,
      staleDays: 1_000_000_000_000,
      nodes: [
        { id: "c1", kbId: "kb1", parentId: "missing-parent", title: "Child", status: "active", certified: true, linkedNodeIds: [], updatedAtEpochMs: 1_000 },
      ],
    });
    const codes = res.findings.map((f) => `${f.nodeId}:${f.code}`);
    expect(codes).toContain("c1:broken_link_missing");
    expect(codes).toContain("c1:orphan");
    expect(res.staleRetireCandidateIds).toEqual([]);
  });
});

describe("kb-core Rust SSOT fail-closed & heartbeat TOC attachment", () => {
  it("fails closed without TS fallback when PAPERCLIP_KB_CORE_BIN points to a missing binary", async () => {
    process.env.PAPERCLIP_KB_CORE_BIN = "/nonexistent/paperclip-kb-core";
    expect(resolveKbCoreBin()).toBe("/nonexistent/paperclip-kb-core");

    await expect(
      scoreNodesViaRust({
        schemaVersion: 1,
        query: "worktrees",
        limit: 5,
        nodes: [{ id: "1", slug: "worktrees", title: "Worktrees Policy", summary: "Git worktrees", content: "Use worktrees" }],
      }),
    ).rejects.toThrow();

    await expect(
      lintNodesViaRust({
        schemaVersion: 1,
        nowEpochMs: 1_763_856_000_000,
        staleDays: 90,
        nodes: [{ id: "u1", kbId: "k1", parentId: null, title: "Old", status: "active", certified: false, linkedNodeIds: [], updatedAtEpochMs: 1_000 }],
      }),
    ).rejects.toThrow();

    await expect(
      compileMissionViaRust({
        schemaVersion: 1,
        missionId: "22222222-2222-4222-8222-222222222222",
        missionTitle: "Fallback Compile Test",
        completedAt: "2026-11-23T00:00:00.000Z",
        highlights: ["Verified fail-closed"],
      }),
    ).rejects.toThrow();
  });

  it("attaches paperclipAgentKbToc when workflowStepKnowledgeContext is null and fails open on error", async () => {
    const ctx: Record<string, unknown> = {};
    const sample = { kbCount: 1, nodeCount: 2, tokenCount: 80, content: "## Knowledge Base Index (L0 TOC)" };
    const fakeDb = {} as never;
    await applyWorkflowAndAgentKbContext(ctx, null, fakeDb, "c1", "a1", async () => sample);
    expect(ctx.paperclipAgentKbToc).toEqual(sample);
    expect(ctx.paperclipWorkflowStepKnowledgeContext).toBeUndefined();

    // Sets workflowStepKnowledgeContext and clears stale TOC when present
    await applyWorkflowAndAgentKbContext(ctx, { entries: [] }, fakeDb, "c1", "a1", async () => sample);
    expect(ctx.paperclipWorkflowStepKnowledgeContext).toEqual({ entries: [] });
    expect(ctx.paperclipAgentKbToc).toBeUndefined();

    // Fails open and clears stale TOC if resolver throws
    ctx.paperclipAgentKbToc = sample;
    await applyWorkflowAndAgentKbContext(ctx, null, fakeDb, "c1", "a1", async () => { throw new Error("db unavailable"); });
    expect(ctx.paperclipAgentKbToc).toBeUndefined();
  });

  it("appends KB L0 TOC to non-empty promptTemplate idempotently and preserves adapter defaults when absent/blank/non-string", async () => {
    const sample = { kbCount: 1, nodeCount: 1, tokenCount: 40, content: "## Knowledge Base Index (L0 TOC)\n- ★ [n1] Rules" };
    const fakeDb = {} as never;

    const rc: Record<string, unknown> = { promptTemplate: "Base task prompt" };
    await applyWorkflowAndAgentKbContext({}, null, fakeDb, "c1", "a1", async () => sample, rc);
    expect(rc.promptTemplate).toBe("Base task prompt\n\n## Knowledge Base Index (L0 TOC)\n- ★ [n1] Rules");
    // Idempotent on second call
    await applyWorkflowAndAgentKbContext({}, null, fakeDb, "c1", "a1", async () => sample, rc);
    expect((rc.promptTemplate as string).match(/## Knowledge Base Index \(L0 TOC\)/g)?.length).toBe(1);

    // Preserves adapter default prompt when absent, whitespace-only, or non-string
    for (const rcCase of [{}, { promptTemplate: "   \n\t " }, { promptTemplate: 123 }] as Array<Record<string, unknown>>) {
      const before = rcCase.promptTemplate;
      await applyWorkflowAndAgentKbContext({}, null, fakeDb, "c1", "a1", async () => sample, rcCase);
      expect(rcCase.promptTemplate).toBe(before);
    }
  });

  it("renders company KB L0 TOC in mission planning description and fails open in revision funnel", async () => {
    const toc = "## Knowledge Base Index (L0 TOC)\n- ★ [n1] Standards";
    const withToc = buildMissionPlanningDescription({
      missionId: "m1", title: "Ad-hoc mission", description: "Plan this", runnableRosterLines: [], kbTocContent: toc,
    });
    expect(withToc).toContain("## Company domain knowledge (KB L0 TOC)");
    expect(withToc).toContain(toc);

    const withoutToc = buildMissionPlanningDescription({
      missionId: "m1", title: "Ad-hoc mission", description: "Plan this", runnableRosterLines: [], kbTocContent: "   ",
    });
    expect(withoutToc).not.toContain("## Company domain knowledge (KB L0 TOC)");

    // Revision planning funnel passes explicit TOC and fails open when KB lookup throws.
    // [prior-run section] 가짜 DB는 테이블로 판별한다: KB 조회(knowledgeBases/knowledgeNodes)에서만
    // 오류를 던지고, 새로 추가된 이전 실행 조회(missions/workflowRuns/workflowStepRuns/heartbeatRuns)
    // 는 실행 없음([])을 돌려줘야 KB fail-open 경로와 이전 실행 조회가 서로를 덮지 않는다.
    // (검증 주장은 그대로 두었다 — 통과/페일오픈 결과도 변하지 않는다.)
    const makeRevisionDb = (throwOnKb: boolean) => {
      let currentTable: unknown = null;
      const resolveRows = async (): Promise<unknown[]> => {
        if (currentTable === knowledgeBases || currentTable === knowledgeNodes) {
          if (throwOnKb) throw new Error("kb db unavailable");
          return [];
        }
        if (currentTable === missions) return [{ id: "m1", sourceMissionId: null, sourceWorkflowRunId: null }];
        return [];
      };
      const settle = (onFulfilled?: unknown, onRejected?: unknown) =>
        resolveRows().then(onFulfilled as never, onRejected as never);
      const chain: Record<string, unknown> = {
        from: (table: unknown) => { currentTable = table; return chain; },
        innerJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: () => ({ then: settle }),
        then: settle,
      };
      return { select: () => { currentTable = null; return chain; } } as never;
    };
    const passthrough = await buildRevisionMissionPlanningDescription(makeRevisionDb(false), {
      companyId: "c1", missionId: "m1", title: "T", description: null, runnableRosterLines: [], kbTocContent: toc,
    });
    expect(passthrough).toContain(toc);
    const failedOpen = await buildRevisionMissionPlanningDescription(makeRevisionDb(true), {
      companyId: "c1", missionId: "m1", title: "T", description: null, runnableRosterLines: [],
    });
    expect(failedOpen).not.toContain("## Company domain knowledge (KB L0 TOC)");
  });
});

describe("upsertKbNode certified-preservation & conflict/delete concurrency", () => {
  function makeUpsertDb(opts: {
    insertReturns: Array<Array<Record<string, unknown>>>;
    forUpdateReturns: Array<Array<Record<string, unknown>>>;
    updateReturns?: Array<Array<Record<string, unknown>>>;
  }) {
    let insertIdx = 0;
    let forUpdateIdx = 0;
    let updateIdx = 0;
    let updateCalls = 0;
    let activityCalls = 0;
    const setPayloads: Array<Record<string, unknown>> = [];

    const tx = {
      select: () => {
        let locked = false;
        const chain = {
          from: () => chain,
          where: () => chain,
          for: () => { locked = true; return chain; },
          limit: async () => (locked ? (opts.forUpdateReturns[forUpdateIdx++] ?? []) : [{ id: "kb-1" }]),
        };
        return chain;
      },
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: async () => opts.insertReturns[insertIdx++] ?? [],
          }),
          then: (resolve: (v: unknown) => void) => { activityCalls += 1; resolve(undefined); },
        }),
      }),
      update: () => ({
        set: (payload: Record<string, unknown>) => {
          updateCalls += 1;
          setPayloads.push(payload);
          return {
            where: () => ({
              returning: async () => opts.updateReturns?.[updateIdx++] ?? [],
            }),
          };
        },
      }),
    };
    const db = { transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx) } as never;
    return { db, getStats: () => ({ updateCalls, activityCalls, setPayloads }) };
  }

  it("skips update atomically when insert conflicts with an existing certified=true node under preserveCertified", async () => {
    const certifiedNode = { id: "n1", companyId: "c1", kbId: "kb-1", slug: "canon-r1", title: "Certified", certified: true };
    const { db, getStats } = makeUpsertDb({ insertReturns: [[]], forUpdateReturns: [[certifiedNode]] });
    const res = await upsertKbNode(db, {
      companyId: "c1", kbId: "kb-1", slug: "canon-r1", title: "Overwrite attempt", certified: false, preserveCertified: true, actorId: "sys",
    });
    expect(res).toEqual({ node: certifiedNode, created: false, skippedCertified: true });
    expect(getStats().updateCalls).toBe(0);
    expect(getStats().activityCalls).toBe(0);
  });

  it("preserves existing certified=true when input.certified is omitted", async () => {
    const existing = { id: "n1", companyId: "c1", kbId: "kb-1", slug: "s1", title: "Old", certified: true };
    const updated = { ...existing, title: "New" };
    const { db, getStats } = makeUpsertDb({ insertReturns: [[]], forUpdateReturns: [[existing]], updateReturns: [[updated]] });
    const res = await upsertKbNode(db, { companyId: "c1", kbId: "kb-1", slug: "s1", title: "New", actorId: "u1" });
    expect(res).toEqual({ node: updated, created: false, skippedCertified: false });
    expect(getStats().setPayloads[0]?.certified).toBe(true);
  });

  it("retries once on concurrent delete after conflict and throws 409 conflict if retries exhaust", async () => {
    const created = { id: "n2", companyId: "c1", kbId: "kb-1", slug: "s2", title: "Recovered", certified: false };
    const recovered = makeUpsertDb({ insertReturns: [[], [created]], forUpdateReturns: [[]] });
    const ok = await upsertKbNode(recovered.db, { companyId: "c1", kbId: "kb-1", slug: "s2", title: "Recovered", actorId: "u1" });
    expect(ok).toEqual({ node: created, created: true, skippedCertified: false });

    const exhausted = makeUpsertDb({ insertReturns: [[], []], forUpdateReturns: [[], []] });
    await expect(
      upsertKbNode(exhausted.db, { companyId: "c1", kbId: "kb-1", slug: "s2", title: "Lost", actorId: "u1" }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Concurrent knowledge node deletion/) });
  });
});
