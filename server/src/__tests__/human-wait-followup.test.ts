// [S3-3 후속] human_wait 승인 게이트 4건 후속 검증 — 브리프 인수항목 a~e 와 1:1 대응.
// 규칙 8/9: 권위는 구조화된 operator_decisions 행뿐이고 자연어 파싱은 없다.
// a: resolve 커밋 뒤 run 상태 조회 실패가 200·경고 로그·주기 재개로 이어지는지(실제 route + db 프록시).
// b: 기존 카드(pending/resolved/sweep 취소) 정산이 콘텐츠 질의 0회로 같은 결과·재무장(5b)을 내는지.
// c: 동시 첫 평가 1회 카드. d: run 이 completed/failed 인 평가가 카드 없이 pause. e: Timeout 팩트 비정상값.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentWakeupRequests, companies, createDb, issueWorkProducts, issues,
  operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { logger } from "../middleware/logger.js";
import { operatorDecisionRoutes } from "../routes/operator-decisions.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { evaluateHumanWaitGate } from "../services/workflow/control-flow/human-wait-gate.js";
import { executeWorkflowRun, syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { buildHumanWaitDecisionInput, buildHumanWaitRequestKey, ensureHumanWaitDecisionCard } from "../services/workflow/human-wait-card.js";
import { reconcileWorkflow } from "../services/workflow/reconciler.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const gate = (id: string, dependencies: string[] = []) => ({ id, name: `Gate ${id}`, type: "human_wait", dependencies });
const APPROVE = ["approve"];
let companyId!: string;
const gateInput = (workflowRunId: string, stepKey: string) => ({
  companyId, missionId: null, issueId: null, workflowRunId, stepKey,
  stepName: "Gate 1", generation: 0, decisionTemplate: null,
});

describeDb("human_wait approval gate follow-ups (S3-3)", () => {
  let db!: Db;
  let tempDb!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("human-wait-followup-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb.cleanup();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const table of [agentWakeupRequests, workflowTransitionEvents, activityLog, operatorDecisions,
      issueWorkProducts, issues, workflowStepRuns, workflowRuns, workflowDefinitions, companies]) {
      await db.delete(table);
    }
  });

  async function seedCompany(language = "en") {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "HW Followup", defaultLanguage: language,
      issuePrefix: `HF${companyId.replace(/-/g, "").slice(0, 6)}` });
  }
  async function seedRun(steps: unknown[], status: string): Promise<string> {
    const [definition] = await db.insert(workflowDefinitions)
      .values({ companyId, name: "Followup flow", stepsJson: steps as never }).returning();
    const [run] = await db.insert(workflowRuns).values({ companyId, workflowId: definition.id,
      status, triggeredBy: "board", runDate: "2026-12-24", startedAt: status === "running" ? new Date() : null }).returning();
    return run.id;
  }
  const cardsFor = async (runId: string) => (await db.select().from(operatorDecisions)
    .where(and(eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.sourceType, "workflow_human_wait"))))
    .filter((row) => (row.sourceContext as Record<string, unknown> | null)?.workflowRunId === runId);
  const stepStatus = async (runId: string, stepId: string) =>
    (await db.select({ status: workflowStepRuns.status }).from(workflowStepRuns)
      .where(and(eq(workflowStepRuns.workflowRunId, runId), eq(workflowStepRuns.stepId, stepId))))[0]!.status;
  const runStatusOf = async (runId: string) => (await db.select({ status: workflowRuns.status })
    .from(workflowRuns).where(eq(workflowRuns.id, runId)))[0]!.status;
  const cardInput = (workflowRunId: string, stepKey: string) =>
    buildHumanWaitDecisionInput(gateInput(workflowRunId, stepKey));

  function app(dbForRoute: Db) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = { type: "board", userId: "board-user", companyIds: [], source: "local_implicit", isInstanceAdmin: true };
      next();
    });
    server.use("/api", operatorDecisionRoutes(dbForRoute));
    server.use(errorHandler);
    return server;
  }

  /** [a] resume 직전의 run 상태 select(트랜잭션 밖 단일 컬럼 조회)만 실패시킨다. */
  function failingRunStatusDb(): Db {
    return new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target as object, prop, target);
        if (prop !== "select" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args: unknown[]) => {
          const [selection] = args;
          if (args.length === 1 && selection != null && typeof selection === "object" && !Array.isArray(selection)
            && Object.keys(selection).join(",") === "status"
            && (selection as Record<string, unknown>).status === workflowRuns.status) {
            throw new Error("proxy: run-status select failed outside the transaction");
          }
          return (target.select as (...a: unknown[]) => unknown)(...args);
        };
      },
    }) as Db;
  }

  /** [b] 콘텐츠 테이블(회사/런/정의/스텝/산출물/이슈)에 대한 직접 select 수를 센다(트랜잭션 내부는 제외). */
  function countingContentDb(counter: { contentSelects: number }): Db {
    const contentTables = new Set<unknown>([
      companies, workflowRuns, workflowDefinitions, workflowStepRuns, issueWorkProducts, issues,
    ]);
    return new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target as object, prop, target);
        if (prop !== "select" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args: unknown[]) => {
          const builder = (target.select as (...a: unknown[]) => object)(...args);
          return new Proxy(builder, {
            get(innerTarget, innerProp) {
              if (innerProp === "from") {
                return (table: unknown, ...rest: unknown[]) => {
                  if (contentTables.has(table)) counter.contentSelects += 1;
                  return (innerTarget as { from: (...t: unknown[]) => unknown }).from(table, ...rest);
                };
              }
              const inner = Reflect.get(innerTarget, innerProp, innerTarget);
              return typeof inner === "function" ? inner.bind(innerTarget) : inner;
            },
          });
        };
      },
    }) as Db;
  }

  it("a) run-status lookup failure after a committed resolve: 200, warn, periodic resume finishes the run", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")], "pending");
    await executeWorkflowRun(db, runId);
    const [card] = await cardsFor(runId);
    expect(card.status).toBe("pending");
    expect(await runStatusOf(runId)).toBe("running");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const res = await request(app(failingRunStatusDb()))
      .post(`/api/operator-decisions/${card.id}/resolve`)
      .send({ actionId: "submit", selectedOptionIds: APPROVE, comment: null });
    const warnMessages = warn.mock.calls.map((call) => String(call[1] ?? ""));
    warn.mockRestore();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ applied: true, decision: { status: "resolved" } });
    expect(warnMessages.some((message) => message.includes("human_wait run resume after operator decision resolve failed"))).toBe(true);
    expect(await stepStatus(runId, "gate-1")).toBe("pending"); // the resume sync never ran
    await reconcileWorkflow(db, { timeoutMinutes: 60, orphanStepMaintenanceNow: new Date() });
    expect(await stepStatus(runId, "gate-1")).toBe("completed");
    expect(await runStatusOf(runId)).toBe("completed");
  });

  it("b1) replay of an existing pending card settles with zero content selects", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")], "running");
    const input = cardInput(runId, "gate-1");
    const creationCounter = { contentSelects: 0 };
    const created = await ensureHumanWaitDecisionCard(countingContentDb(creationCounter), input);
    expect(created.created).toBe(true);
    expect(creationCounter.contentSelects).toBeGreaterThanOrEqual(3); // counter sanity: the full path queries content
    const counter = { contentSelects: 0 };
    const replay = await ensureHumanWaitDecisionCard(countingContentDb(counter), input);
    expect(counter.contentSelects).toBe(0);
    expect(replay.created).toBe(false);
    expect(replay.card!.id).toBe(created.card!.id);
    expect(replay.card!.status).toBe("pending");
    expect(await cardsFor(runId)).toHaveLength(1);
  });

  it("b2) replay of a resolved card returns the resolved row with zero content selects", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")], "running");
    const input = cardInput(runId, "gate-1");
    const { card } = await ensureHumanWaitDecisionCard(db, input);
    const now = new Date();
    await db.update(operatorDecisions).set({ status: "resolved", resolvedByUserId: "test", resolvedAt: now, updatedAt: now,
      result: { actionId: "submit", outcome: "submit", selectedOptionIds: APPROVE, comment: null } })
      .where(eq(operatorDecisions.id, card!.id));
    const counter = { contentSelects: 0 };
    const replay = await ensureHumanWaitDecisionCard(countingContentDb(counter), input);
    expect(counter.contentSelects).toBe(0);
    expect(replay.created).toBe(false);
    expect(replay.card!.id).toBe(card!.id);
    expect(replay.card!.status).toBe("resolved");
  });

  it("b3) a sweep-cancelled card on a running-again run re-arms with zero content selects", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")], "running");
    const input = cardInput(runId, "gate-1");
    const { card } = await ensureHumanWaitDecisionCard(db, input);
    await db.update(workflowRuns).set({ status: "failed", completedAt: new Date() }).where(eq(workflowRuns.id, runId));
    const swept = await operatorDecisionWriteService(db).sweepStalePendingCards(new Date());
    expect(swept.cancelled).toBeGreaterThanOrEqual(1);
    expect((await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, card!.id)))[0]!.status).toBe("cancelled");
    await db.update(workflowRuns).set({ status: "running", completedAt: null }).where(eq(workflowRuns.id, runId));
    const counter = { contentSelects: 0 };
    const replay = await ensureHumanWaitDecisionCard(countingContentDb(counter), input);
    expect(counter.contentSelects).toBe(0);
    expect(replay.created).toBe(false);
    expect(replay.card!.id).toBe(card!.id);
    expect(replay.card!.status).toBe("pending"); // 5b re-arm, same as today
    expect(replay.card!.cancelledAt).toBeNull();
  });

  it("c) two concurrent first evaluations create exactly one card", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")], "running");
    const [first, second] = await Promise.all([
      ensureHumanWaitDecisionCard(db, cardInput(runId, "gate-1")),
      ensureHumanWaitDecisionCard(db, cardInput(runId, "gate-1")),
    ]);
    expect([first, second].filter((result) => result.created)).toHaveLength(1);
    expect(first.card!.id).toBe(second.card!.id);
    const rows = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
    expect(rows).toHaveLength(1);
  });

  it("d) gate evaluation on a completed or failed run row: no card, pause, step unchanged", async () => {
    await seedCompany();
    const runId = await seedRun([
      { id: "prep", name: "Prep", type: "agent", dependencies: [] },
      gate("gate-1", ["prep"]),
    ], "failed");
    const now = new Date();
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "prep", status: "completed", startedAt: now, completedAt: now },
      { workflowRunId: runId, stepId: "gate-1", status: "pending" },
    ]);
    const verdict = await evaluateHumanWaitGate(db, gateInput(runId, "gate-1"));
    expect(verdict).toEqual({
      action: "pause",
      reason: "awaiting_human_decision",
      decisionId: null,
      requestKey: buildHumanWaitRequestKey({ companyId, workflowRunId: runId, stepKey: "gate-1", generation: 0 }),
    });
    expect(await cardsFor(runId)).toHaveLength(0);
    await syncWorkflowRunState(db, runId, "workflow_sync");
    expect(await stepStatus(runId, "gate-1")).toBe("pending");
    expect(await runStatusOf(runId)).toBe("failed");
    expect(await cardsFor(runId)).toHaveLength(0);
    const doneRunId = await seedRun([gate("gate-1")], "completed");
    const doneVerdict = await evaluateHumanWaitGate(db, gateInput(doneRunId, "gate-1"));
    expect(doneVerdict.action).toBe("pause");
    expect(doneVerdict.decisionId).toBeNull();
    expect(await cardsFor(doneRunId)).toHaveLength(0);
  });

  it("e) timeout facts: bad values drop the sentence, '30 minutes' stays (ko and en)", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")], "running");
    const cases: ReadonlyArray<{ value: string | null; sentence: string | null }> = [
      { value: "abc", sentence: null },
      { value: "0 minutes", sentence: null },
      { value: " minutes", sentence: null }, // parses to "" (what timeoutMinutes: "" yields at runtime)
      { value: null, sentence: null },
      { value: "30 minutes", sentence: "30-minute" },
    ];
    for (const [index, testCase] of cases.entries()) {
      const input = cardInput(runId, `gate-e${index + 1}`);
      for (const option of input.definition.options) {
        option.facts = testCase.value == null ? [] : [{ label: "Timeout", value: testCase.value, status: "known" }];
      }
      const { card } = await ensureHumanWaitDecisionCard(db, input);
      const interpretation = card!.definition.humanReview!.interpretation;
      expect(interpretation.includes("NaN")).toBe(false);
      if (testCase.sentence == null) expect(interpretation.includes("timeout")).toBe(false);
      else expect(interpretation).toContain(testCase.sentence);
    }
    await seedCompany("ko");
    const koRunId = await seedRun([gate("gate-1")], "running");
    for (const [stepKey, value, hasSentence] of [
      ["gate-ko-bad", "abc", false],
      ["gate-ko-30", "30 minutes", true],
    ] as const) {
      const input = cardInput(koRunId, stepKey);
      for (const option of input.definition.options) {
        option.facts = [{ label: "Timeout", value, status: "known" }];
      }
      const { card } = await ensureHumanWaitDecisionCard(db, input);
      const interpretation = card!.definition.humanReview!.interpretation;
      expect(interpretation.includes("NaN")).toBe(false);
      if (hasSentence) expect(interpretation).toContain("30분");
      else expect(interpretation.includes("제한시간")).toBe(false);
    }
  });
});
