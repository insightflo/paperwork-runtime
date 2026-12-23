import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  instanceSettings,
  issues,
  missions,
  operatorDecisions,
  type Db,
} from "@paperwork/db";
import type { AdapterExecutionContext } from "../adapters/types.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// Acceptance (a): resolving a replan card must reach the real wakeup enqueue. Only the external
// adapter is replaced; admission, wake storage, queue start and finalization are production code.
const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
  runningProcesses: new Map(),
}));
const completed = { exitCode: 0, signal: null, timedOut: false, usage: null,
  provider: "test", model: "test", resultJson: null, runtimeServices: [] };

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type World = { companyId: string; ownerAgentId: string; missionId: string; ownerActionIssueId: string };

function definition() {
  return {
    options: [
      { id: "replan-mission", label: "재계획", description: null, facts: [], evidenceRefs: [] },
      { id: "retry-revised-input", label: "입력 보완 후 재시도", description: null, facts: [], evidenceRefs: [] },
    ],
    actions: [{ id: "submit", label: "선택 제출", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true }],
    selection: { min: 1, max: 1 },
    comment: { mode: "optional" as const, label: "결정 사유", placeholder: null, maxLength: 2_000 },
    approvedScope: ["operator_decision.resolve"],
    forbiddenScope: [],
    humanReview: {
      schemaVersion: "human-review-v1" as const,
      decisionSubject: "자동 복구가 막힌 미션을 재계획할지 결정",
      evidence: [{ label: "실패 근거", href: "/", location: "테스트", description: null }],
      interpretation: "자동 복구 경로가 없어 오너의 재계획이 필요합니다.",
      impact: {
        ifApproved: "오너에게 [PLAN] 이슈가 만들어집니다.",
        ifRejected: "미션이 계속 대기합니다.",
        ifWrong: "불필요한 재계획이 진행될 수 있습니다.",
      },
      unresolvedFacts: [],
      questions: ["재계획할까요?"],
      recommendedNextStep: "재계획을 선택합니다.",
      requiredReviewer: "human-operator",
    },
  };
}

describeDb("operator decision replan-mission real owner wakeup", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let root: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("replan-mission-wakeup-");
    db = createDb(database.connectionString);
    root = await mkdtemp(path.join(os.tmpdir(), "replan-mission-wakeup-"));
    vi.stubEnv("PAPERCLIP_HOME", root);
    vi.stubEnv("PAPERCLIP_STORAGE_PROVIDER", "local_disk");
    vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(root, "storage"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "33".repeat(32));
    await db.insert(instanceSettings).values({ singletonKey: "default" });
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    if (root) await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }, 60_000);
  beforeEach(() => {
    adapter.mockReset();
    adapter.mockImplementation(async (_context: AdapterExecutionContext) => completed);
  });

  async function seedWorld(ownerStatus: "active" | "paused"): Promise<World> {
    const w: World = { companyId: randomUUID(), ownerAgentId: randomUUID(), missionId: randomUUID(), ownerActionIssueId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "Replan wakeup", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.ownerAgentId, companyId: w.companyId, name: "Owner", status: ownerStatus,
      adapterType: "codex_local", adapterConfig: { cwd: root, promptTemplate: "Replan wakeup fixture" } });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId, ownerAgentId: w.ownerAgentId,
      title: "Replan me", status: "active" });
    await db.insert(issues).values({ id: w.ownerActionIssueId, companyId: w.companyId, missionId: w.missionId,
      title: "[Owner Action] blocked", status: "blocked", assigneeAgentId: w.ownerAgentId,
      originKind: "mission_main_executor_unblock" });
    return w;
  }

  async function insertCard(w: World, requestKey: string) {
    const id = randomUUID();
    await db.insert(operatorDecisions).values({
      id, companyId: w.companyId, requestKey, requestHash: randomUUID(), status: "pending", priority: "high",
      interactionType: "single_select", title: "복구 방향 결정", description: "재계획을 선택하면 [PLAN] 이 만들어져야 합니다.",
      sourceType: "mission_owner_human_input", sourceId: randomUUID(),
      sourceContext: {
        missionId: w.missionId, workflowId: null, workflowRunId: null, artifactRefs: [],
        targetSnapshot: { issueId: w.ownerActionIssueId, issueStatus: "blocked" },
      },
      issueId: w.ownerActionIssueId, definition: definition(), continuationMode: "issue_current_assignee",
    });
    return id;
  }

  function resolveCard(cardId: string) {
    return operatorDecisionWriteService(db).resolve(cardId, {
      actionId: "submit", selectedOptionIds: ["replan-mission"], comment: "파서 위주로 재계획해 주세요",
    }, "board-user");
  }

  async function planIssue(w: World) {
    const [plan] = await db.select().from(issues).where(and(eq(issues.missionId, w.missionId),
      eq(issues.originKind, "mission_main_executor_plan")));
    return plan ?? null;
  }

  function wakeRows(w: World, planningIssueId: string) {
    return db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, w.companyId),
      eq(agentWakeupRequests.agentId, w.ownerAgentId),
      eq(agentWakeupRequests.idempotencyKey, `mission-owner-replan-wakeup:${w.missionId}:${planningIssueId}`)));
  }

  it("resolving a replan card writes exactly one non-skipped wake row for the [PLAN] issue and owner", async () => {
    const w = await seedWorld("active");
    const cardId = await insertCard(w, "replan-wake");
    const resolved = await resolveCard(cardId);
    expect(resolved.applied).toBe(true);
    const plan = await planIssue(w);
    expect(plan).toMatchObject({ assigneeAgentId: w.ownerAgentId });
    // The real wake claims the issue for execution, so todo→in_progress is expected here.
    expect(["todo", "in_progress"]).toContain(plan!.status);

    const wakes = await wakeRows(w, plan!.id);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ agentId: w.ownerAgentId, issueId: plan!.id, missionId: w.missionId,
      reason: "mission_owner_planning_issue_created" });
    expect(wakes[0]!.status).not.toBe("skipped");

    await waitForHeartbeatExecutionsToDrain(db, 30_000);
    const [finished] = await wakeRows(w, plan!.id);
    expect(finished).toMatchObject({ status: "completed" });
    expect(finished!.runId).not.toBeNull();
  });

  it("resolving a replan card for a paused owner stores the wake request without failing", async () => {
    const w = await seedWorld("paused");
    const cardId = await insertCard(w, "replan-paused");
    const resolved = await resolveCard(cardId);
    expect(resolved.applied).toBe(true);
    const plan = await planIssue(w);
    expect(plan).toMatchObject({ status: "todo" });

    const wakes = await wakeRows(w, plan!.id);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ agentId: w.ownerAgentId, issueId: plan!.id,
      status: "queued", runId: null, reason: "mission_owner_planning_issue_created" });
  });
});
