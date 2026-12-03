import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, issues, missions,
  operatorDecisions, workflowTransitionEvents, type Db,
} from "@paperclipai/db";
import {
  ownerHumanStructuredOptionsSchema, type OwnerHumanStructuredOption,
} from "@paperclipai/shared/validators/owner-human-request";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { lockOwnerHumanRequestAuthority } from "../services/missions/owner-human-request-authority.js";
import { readOwnerHumanCurrent, saveOwnerHumanRequest, type OwnerHumanCurrentRecord } from "../services/missions/owner-human-request-state.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { buildMissionOwnerHumanInputDecisionCard, createMissionOwnerHumanInputDecisionCard } from "../services/missions/mission-owner-human-input-card.js";
import { buildLegacyMissionOwnerHumanInputDecisionCardVariants } from "../services/missions/mission-owner-human-input-card-precompact.js";
import { buildDefaultOwnerHumanDefinition } from "../services/missions/mission-owner-human-default-definition.js";
import { readOwnerHumanRequest } from "../services/missions/owner-human-request-read.js";
import { renewOwnerHumanRequestWithCard } from "../services/missions/owner-human-request-renew.js";
import { validateAndHashOperatorDecisionCreate } from "../services/operator-decision-result.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const richOptions: OwnerHumanStructuredOption[] = [
  {
    id: "cancel-mission", label: "미션 취소", action: "cancel_mission",
    outcomeSummary: "추가 실행을 중단하고 미션을 종결합니다.",
    description: "대상이 영구 404여서 종료합니다.", recommended: true,
    recommendationReason: "재시도 불가 404 확인",
    evidenceRefs: [{ label: "이슈", href: "/issues/src-1" }, { label: "외부", href: "https://example.com/log" }],
  },
  {
    id: "retry-revised-input", label: "입력 수정 후 재시도", action: "revise_input_retry",
    outcomeSummary: "수정된 URL로 수집을 다시 시작합니다.",
  },
];
const baseSubmission = {
  decision: "request_input" as const, reason: "수집 대상 확인 필요",
  nextAction: "아래 선택지에서 방향을 골라 주세요", evidence: "https://example.com/evidence/a1",
};

describe("P061B-A1 ownerHumanStructuredOptionsSchema", () => {
  it("validates and trims valid 2-option payloads and rejects invalid counts/fields/hrefs", () => {
    const valid = ownerHumanStructuredOptionsSchema.safeParse([
      {
        label: "  미션 취소  ", action: " cancel_mission ", outcomeSummary: " 미션 종결 ",
        description: "  설명  ", recommended: true, recommendationReason: " 권장 사유 ",
        evidenceRefs: [{ label: " 로컬 ", href: "/missions/1" }, { label: " 웹 ", href: "https://example.com/x" }],
      },
      { label: "재입력", action: "revise_input_retry", outcomeSummary: "수정 후 재시도" },
    ]);
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data[0]?.label).toBe("미션 취소");
      expect(valid.data[0]?.action).toBe("cancel_mission");
      expect(valid.data[0]?.outcomeSummary).toBe("미션 종결");
      expect(valid.data[0]?.evidenceRefs?.[0]?.href).toBe("/missions/1");
    }
    expect(ownerHumanStructuredOptionsSchema.safeParse([richOptions[0]]).success).toBe(false);
    expect(ownerHumanStructuredOptionsSchema.safeParse(Array.from({ length: 13 }, () => richOptions[1])).success).toBe(false);
    expect(ownerHumanStructuredOptionsSchema.safeParse([{ label: "x", outcomeSummary: "y" }, richOptions[1]]).success).toBe(false);
    expect(ownerHumanStructuredOptionsSchema.safeParse([{ label: "x", action: "cancel_mission", outcomeSummary: "   " }, richOptions[1]]).success).toBe(false);
    expect(ownerHumanStructuredOptionsSchema.safeParse([
      { ...richOptions[0], evidenceRefs: [{ label: "bad", href: "javascript:alert(1)" }] }, richOptions[1],
    ]).success).toBe(false);
    expect(ownerHumanStructuredOptionsSchema.safeParse([{ ...richOptions[0], extraKey: true }, richOptions[1]]).success).toBe(false);
  });
});

describeDb("P061B-A2..A5 C08 structuredOptions persistence, tamper guard & legacy precompact", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("p061b-c08-options-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function seedWorld() {
    const companyId = randomUUID(), missionId = randomUUID(), agentId = randomUUID();
    const sourceId = randomUUID(), anchorId = randomUUID(), nextAnchorId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "P061B", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "P061B", status: "active" });
    await db.insert(issues).values([
      { id: sourceId, companyId, missionId, title: "Source", status: "blocked" },
      { id: anchorId, companyId, missionId, title: "Anchor 1", status: "in_progress",
        assigneeAgentId: agentId, originKind: "mission_main_executor_unblock", originId: sourceId },
      { id: nextAnchorId, companyId, missionId, title: "Anchor 2", status: "todo",
        assigneeAgentId: agentId, originKind: "mission_main_executor_unblock", originId: sourceId },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId: anchorId, status: "running" });
    return { companyId, missionId, agentId, sourceId, anchorId, nextAnchorId, runId };
  }

  async function submitToState(
    w: Awaited<ReturnType<typeof seedWorld>>,
    key: string,
    submission: typeof baseSubmission & { structuredOptions?: OwnerHumanStructuredOption[] },
    expected: string | null = null,
    overrideEventId?: string,
  ): Promise<OwnerHumanCurrentRecord> {
    return db.transaction(async (tx) => {
      const auth = await lockOwnerHumanRequestAuthority(tx, {
        companyId: w.companyId, missionId: w.missionId,
        ownerActionIssueId: w.anchorId, agentId: w.agentId, heartbeatRunId: w.runId,
      });
      const eventId = overrideEventId ?? (await recordMissionOwnerDecision({
        db: tx, issue: { id: w.anchorId, companyId: w.companyId, missionId: w.missionId },
        submission, sourceIssueId: w.sourceId, heartbeatRunId: w.runId,
        humanRequest: { schemaVersion: 1, requestKey: key, expectedCurrentLifetimeId: expected },
      })).eventId;
      return saveOwnerHumanRequest(auth, {
        schemaVersion: 1, requestKey: key, expectedCurrentLifetimeId: expected,
        identityMode: "keyed", decisionEventId: eventId, submission,
      });
    });
  }

  const readCurrentState = (w: Awaited<ReturnType<typeof seedWorld>>) =>
    db.transaction(async (tx) => readOwnerHumanCurrent(await lockOwnerHumanRequestAuthority(tx, {
      companyId: w.companyId, missionId: w.missionId, ownerActionIssueId: w.anchorId, agentId: w.agentId, heartbeatRunId: w.runId,
    })));

  it("P061B-A2: persists keyed moi2 lifetime with structuredOptions, replays identically, and rejects modified structuredOptions", async () => {
    const w = await seedWorld();
    const submission = { ...baseSubmission, structuredOptions: richOptions };
    const first = await submitToState(w, "key-rich-1", submission);
    const replay = await submitToState(w, "key-rich-1", submission);
    expect(replay.lifetime.lifetimeId).toBe(first.lifetime.lifetimeId);
    expect(replay.lifetime.decisionEventId).toBe(first.lifetime.decisionEventId);
    expect(replay.lifetime.cardInput.structuredOptions).toEqual(first.lifetime.submission.structuredOptions);

    const modified = {
      ...baseSubmission,
      structuredOptions: [
        { ...richOptions[0]!, outcomeSummary: "다른 결과 요약" },
        richOptions[1]!,
      ],
    };
    await expect(submitToState(w, "key-rich-1", modified, first.lifetime.lifetimeId))
      .rejects.toMatchObject({ status: 409, details: { reason: "owner_human_request_key_conflict" } });
    await expect(submitToState(w, "key-rich-1", modified, first.lifetime.lifetimeId, first.lifetime.decisionEventId))
      .rejects.toMatchObject({ status: 409, details: { reason: "owner_human_request_key_conflict" } });
  });

  it("P061B-A3: fails closed on cardInput or decision payload structuredOptions tampering", async () => {
    const w1 = await seedWorld();
    const s1 = await submitToState(w1, "tamper-cardInput", { ...baseSubmission, structuredOptions: richOptions });
    const [ltRow] = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.id, s1.lifetime.lifetimeId));
    const badLt = {
      ...(ltRow!.payload as Record<string, unknown>),
      cardInput: { ...s1.lifetime.cardInput, structuredOptions: [{ ...richOptions[0]!, label: "변조" }, richOptions[1]!] },
    };
    await db.update(workflowTransitionEvents).set({ payload: badLt }).where(eq(workflowTransitionEvents.id, s1.lifetime.lifetimeId));
    await expect(readCurrentState(w1)).rejects.toMatchObject({ status: 409, details: { reason: "owner_human_request_corrupt" } });

    const w2 = await seedWorld();
    const s2 = await submitToState(w2, "tamper-decision", { ...baseSubmission, structuredOptions: richOptions });
    const [decRow] = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.id, s2.lifetime.decisionEventId));
    const badDec = {
      ...(decRow!.payload as Record<string, unknown>),
      structuredOptions: [{ ...richOptions[0]!, outcomeSummary: "변조된 요약" }, richOptions[1]!],
    };
    await db.update(workflowTransitionEvents).set({ payload: badDec }).where(eq(workflowTransitionEvents.id, s2.lifetime.decisionEventId));
    await expect(readCurrentState(w2)).rejects.toMatchObject({ status: 409, details: { reason: "owner_human_request_authority_mismatch" } });
  });

  it("P061B-A4: materializes moi2 card, skips legacy precompact variants cleanly, reads resubmit, renews, and guards card tamper", async () => {
    const w = await seedWorld();
    const saved = await submitToState(w, "card-rich-1", { ...baseSubmission, structuredOptions: richOptions });
    const spec = { ...saved.lifetime.cardInput, lifetimeId: saved.lifetime.lifetimeId };
    expect(buildLegacyMissionOwnerHumanInputDecisionCardVariants(spec)).toEqual([]);

    const created = await createMissionOwnerHumanInputDecisionCard(db, spec);
    expect(created.decision.requestKey).toBe(`moi2:${saved.lifetime.lifetimeId}`);
    const cancelOpt = created.decision.definition.options.find((o) => o.id === "cancel-mission");
    expect(cancelOpt?.facts?.some((f) => f.label === "선택 시 결과" && f.value.includes("종결"))).toBe(true);

    const currentView = await readOwnerHumanRequest({
      db, companyId: w.companyId, issueId: w.anchorId,
      actor: { actorType: "agent", agentId: w.agentId, runId: w.runId },
    });
    expect(currentView.card?.id).toBe(created.decision.id);
    expect(currentView.resubmit?.structuredOptions).toHaveLength(2);

    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, w.anchorId));
    const renewed = await db.transaction((tx) => renewOwnerHumanRequestWithCard(tx, {
      companyId: w.companyId, previousLifetimeId: saved.lifetime.lifetimeId,
      anchorIssueId: w.nextAnchorId, requestKey: "card-rich-2",
    }));
    expect(renewed.cardCreated).toBe(true);
    expect(renewed.current.lifetime.cardInput.structuredOptions).toEqual(saved.lifetime.cardInput.structuredOptions);
    expect(renewed.card.requestKey).toBe(`moi2:${renewed.current.lifetime.lifetimeId}`);

    await db.update(operatorDecisions).set({ title: "변조된 카드 제목" }).where(eq(operatorDecisions.id, renewed.card.id));
    await expect(createMissionOwnerHumanInputDecisionCard(db, {
      ...renewed.current.lifetime.cardInput, lifetimeId: renewed.current.lifetime.lifetimeId,
    })).rejects.toMatchObject({ status: 409, details: { reason: "owner_human_request_card_mismatch" } });
  });

  it("P061B-A5: preserves legacy moi2 hash and precompact variants when structuredOptions is omitted", async () => {
    const w = await seedWorld();
    const saved = await submitToState(w, "legacy-no-opts", baseSubmission);
    expect(Object.hasOwn(saved.lifetime.cardInput, "structuredOptions")).toBe(false);
    const spec = { ...saved.lifetime.cardInput, lifetimeId: saved.lifetime.lifetimeId };
    const built = buildMissionOwnerHumanInputDecisionCard(spec);
    const expectedDef = buildDefaultOwnerHumanDefinition([
      { label: "오너 결정 요청(owner-action 이슈)", href: `/issues/${w.anchorId}` },
      { label: "원천(source) 이슈", href: `/issues/${w.sourceId}` },
      { label: "오너 제출 근거 링크", href: "https://example.com/evidence/a1" },
    ], null);
    expect(built.definition.options).toEqual(expectedDef.options);
    expect(built.definition.approvalPolicy).toEqual(expectedDef.approvalPolicy);
    expect(built.definition.recommendedChoice).toBe(expectedDef.recommendedChoice);
    const expectedHash = validateAndHashOperatorDecisionCreate(built).requestHash;
    const created = await createMissionOwnerHumanInputDecisionCard(db, spec);
    const [row] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, created.decision.id));
    expect(row?.requestHash).toBe(expectedHash);
    expect(buildLegacyMissionOwnerHumanInputDecisionCardVariants(spec).length).toBeGreaterThanOrEqual(5);
  });
});
