// server/src/services/missions/mission-create-records.ts
//
// [purpose] T3 §2 정식 기록·감사 추출. mission/missionAgents 행 생성의 DB 전용 코어.
//   부작용(working.md provisioning·이벤트)이 없어 정식 생성 트랜잭션 안에서 쓸 수 있다.
//   기존 missionService.create() 는 같은 함수를 재사용한다(의미 불변 — fs 준비는 커밋 후).

import { createHash } from "node:crypto";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, missionAgents, missions, workflowTransitionEvents } from "@paperclipai/db";
import type { WorkflowDefinition } from "../workflow/types.js";
import type { MissionRevisionSourceInput } from "@paperclipai/shared/types/mission-revision";
import { resolveMissionRevisionSource } from "./mission-revision-source.js";

export type MissionWriteDb = Pick<Db, "insert" | "select">;

/** mission 행 생성. 상태·제목·설명은 호출자가 명시적으로 준다(기본 상태 없음). */
export async function createMissionRecord(
  dbOrTx: MissionWriteDb,
  input: MissionRevisionSourceInput & {
    companyId: string;
    ownerAgentId: string;
    title: string;
    description: string | null;
    projectId: string | null;
    goalId: string | null;
    status: string;
  },
): Promise<typeof missions.$inferSelect> {
  const source = await resolveMissionRevisionSource(dbOrTx, input.companyId, input);
  const [mission] = await dbOrTx
    .insert(missions)
    .values({
      ...source,
      companyId: input.companyId,
      ownerAgentId: input.ownerAgentId,
      title: input.title,
      description: input.description,
      goalId: input.goalId,
      projectId: input.projectId,
      status: input.status,
    })
    .returning();
  return mission!;
}

const ACTIVE_MISSION_IDEMPOTENCY_STATUSES = new Set(["planning", "active", "paused"]);

function missionIdempotencyKeyHash(idempotencyKey: string): string {
  return createHash("sha256").update(idempotencyKey).digest("hex");
}

function missionIdempotencyLedgerPrefix(keyHash: string): string {
  return `mission-create:${keyHash}:`;
}

function missionIdempotencySequence(idempotencyKey: string | null, ledgerPrefix: string): number {
  if (!idempotencyKey?.startsWith(ledgerPrefix)) return 0;
  const sequence = Number(idempotencyKey.slice(ledgerPrefix.length));
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : 0;
}

export async function createMissionRecordWithIdempotency(
  db: Db,
  input: Parameters<typeof createMissionRecord>[1] & { idempotencyKey?: string | null },
): Promise<{ mission: typeof missions.$inferSelect; replayed: boolean }> {
  const idempotencyKey = typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
    ? input.idempotencyKey.trim()
    : null;
  if (!idempotencyKey) {
    return { mission: await createMissionRecord(db, input), replayed: false };
  }
  const keyHash = missionIdempotencyKeyHash(idempotencyKey);
  const ledgerPrefix = missionIdempotencyLedgerPrefix(keyHash);
  return db.transaction(async (tx) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const claims = await tx.select({
        id: workflowTransitionEvents.id,
        missionId: workflowTransitionEvents.missionId,
        idempotencyKey: workflowTransitionEvents.idempotencyKey,
      })
        .from(workflowTransitionEvents)
        .where(and(
          eq(workflowTransitionEvents.companyId, input.companyId),
          eq(workflowTransitionEvents.eventType, "mission_create_idempotency"),
          sql`${workflowTransitionEvents.idempotencyKey} like ${ledgerPrefix + "%"}`,
        ))
        .for("update");
      const missionIds = claims.map((claim) => claim.missionId).filter((id): id is string => Boolean(id));
      const existingMissions = missionIds.length > 0
        ? await tx.select().from(missions).where(and(
          eq(missions.companyId, input.companyId),
          inArray(missions.id, missionIds),
        ))
        : [];
      const activeMissionIds = new Set(existingMissions
        .filter((mission) => ACTIVE_MISSION_IDEMPOTENCY_STATUSES.has(mission.status))
        .map((mission) => mission.id));
      const activeClaim = claims.find((claim) => claim.missionId && activeMissionIds.has(claim.missionId));
      if (activeClaim?.missionId) {
        const existing = existingMissions.find((mission) => mission.id === activeClaim.missionId);
        if (existing) return { mission: existing, replayed: true };
      }

      const sequence = Math.max(0, ...claims.map((claim) => missionIdempotencySequence(claim.idempotencyKey, ledgerPrefix))) + 1;
      const [claim] = await tx.insert(workflowTransitionEvents).values({
        companyId: input.companyId,
        eventType: "mission_create_idempotency",
        layer: "mission",
        reasonCode: "mission_create_idempotency_claim",
        idempotencyKey: `${ledgerPrefix}${sequence}`,
        payload: { idempotencyKeySha256: keyHash, sequence },
      }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });
      if (!claim) continue;

      const mission = await createMissionRecord(tx, input);
      await tx.update(workflowTransitionEvents)
        .set({
          missionId: mission.id,
          payload: { idempotencyKeySha256: keyHash, sequence, missionId: mission.id },
        })
        .where(eq(workflowTransitionEvents.id, claim.id));
      return { mission, replayed: false };
    }
    throw new Error("Mission idempotency claim could not be acquired");
  });
}

/** mission_agents 행 추가. role 제약(executor/reviewer/observer)은 DB 가 강제한다. */
export async function addMissionAgentRecord(
  dbOrTx: MissionWriteDb,
  input: { missionId: string; agentId: string; role: "executor" | "reviewer" | "observer"; skipDuplicate?: boolean },
): Promise<void> {
  const query = dbOrTx.insert(missionAgents).values({
    missionId: input.missionId,
    agentId: input.agentId,
    role: input.role,
  });
  if (input.skipDuplicate) {
    await query.onConflictDoNothing();
    return;
  }
  await query;
}

/**
 * workflow 실행용 mission 소유 에이전트 해석(T3 §2 추출, 의미 불변): 정의 step 의 첫 지정
 * 에이전트 → 없으면 회사의 승인/종료 제외 최창조 에이전트. 후보 없음은 기존 오류 그대로.
 */
export async function resolveWorkflowMissionOwnerAgentId(
  db: Db,
  companyId: string,
  workflow: WorkflowDefinition,
): Promise<string> {
  const stepAgentId = workflow.steps.find((step) => typeof step.agentId === "string" && step.agentId.trim())?.agentId;
  if (stepAgentId) return stepAgentId;

  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(
      eq(agents.companyId, companyId),
      ne(agents.status, "terminated"),
      ne(agents.status, "pending_approval"),
    ))
    .orderBy(asc(agents.createdAt))
    .limit(1);

  if (!agent) {
    throw new Error("Cannot create workflow mission: no agent exists for company");
  }
  return agent.id;
}
