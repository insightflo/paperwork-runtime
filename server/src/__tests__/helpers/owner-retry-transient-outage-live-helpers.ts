// server/src/__tests__/helpers/owner-retry-transient-outage-live-helpers.ts
//
// [S2-5 live-driver 보조] provider-outage-replay-driver.ts 는 1000줄 한도에 가까워 새 도우미를
//   더할 수 없다(AGENTS §8) — 이 변경(s2-5)이 드라이버에 추가로 필요한 조각만 이 파일에 둔다.
//   기존 5개 시나리오가 쓰는 드라이버 본체는 건드리지 않는다.
//   (1) alignNewFailedRunTimestamps: 실패 run 의 DB-clock createdAt 을 fake 축에 1회 정렬 —
//       카드·마커 행은 alignLiveDbClockRows 가 fake 로 맞추므로 두 축을 섞으면 모듈의 증거 창이
//       깨진다(advisor pointer 5). 재정렬하지 않는다(실패 시각이 흘러 20분 게이트가 영원히 안 열린다).
//   (2) seedMultiStepOutageMission/invokeStepIssue: 한 미션에 독립 step N개 시드. 미시작 step 은
//       todo/pending 으로 두고 invoke 시점에 활성화한다 — in_progress+running 노출은 기존
//       stalled-step 계약이 owner action 을 mint 한다.
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  agents,
  heartbeatRuns,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperwork/db";
import { heartbeatService } from "../../services/heartbeat.js";

export async function alignNewFailedRunTimestamps(
  db: Db,
  companyId: string,
  alignedRunIds: Set<string>,
): Promise<void> {
  const now = new Date(Date.now());
  const failed = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    inArray(heartbeatRuns.status, ["failed", "timed_out"]),
  ));
  const freshIds = failed.map((row) => row.id).filter((id) => !alignedRunIds.has(id));
  if (freshIds.length === 0) return;
  await db.update(heartbeatRuns).set({ createdAt: now, updatedAt: now })
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      inArray(heartbeatRuns.id, freshIds),
    ));
  for (const id of freshIds) alignedRunIds.add(id);
}

export interface MultiStepMissionFixture {
  companyId: string;
  missionId: string;
  ownerAgentId: string;
  workerAgentIds: string[];
  issueIds: string[];
  stepRunIds: string[];
  workflowRunId: string;
}

export async function seedMultiStepOutageMission(
  db: Db,
  companyId: string,
  label: string,
  stepCount: number,
  adapterConfig: Record<string, unknown>,
  nowMs: number,
): Promise<MultiStepMissionFixture> {
  const ownerAgentId = randomUUID();
  const workerAgentIds = Array.from({ length: stepCount }, () => randomUUID());
  const missionId = randomUUID();
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  const now = new Date(nowMs);
  await db.insert(agents).values([
    {
      id: ownerAgentId, companyId, name: `${label} owner`, role: "operator", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    },
    ...workerAgentIds.map((workerAgentId, index) => ({
      id: workerAgentId, companyId, name: `${label} worker ${index}`, role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig, runtimeConfig: {}, permissions: {},
    })),
  ]);
  await db.insert(missions).values({
    id: missionId, companyId, ownerAgentId, title: `${label} mission`, status: "active",
  });
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, name: `${label} flow`,
    stepsJson: workerAgentIds.map((workerAgentId, index) => ({
      id: `execute-${index}`, name: `Execute ${index}`, type: "agent", agentId: workerAgentId, dependencies: [],
    })),
  });
  await db.insert(workflowRuns).values({
    id: workflowRunId, workflowId, companyId, missionId, status: "running", triggeredBy: "test", startedAt: now,
  });
  const issueIds: string[] = [];
  const stepRunIds: string[] = [];
  for (let index = 0; index < stepCount; index++) {
    const issueId = randomUUID();
    const stepRunId = randomUUID();
    issueIds.push(issueId);
    stepRunIds.push(stepRunId);
    await db.insert(issues).values({
      id: issueId, companyId, missionId,
      identifier: `${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}-${index}`,
      title: `${label} outage step ${index}`, status: "todo", assigneeAgentId: workerAgentIds[index]!,
      originKind: "workflow_execution", originRunId: workflowRunId,
      createdAt: now, updatedAt: now,
    });
    await db.insert(workflowStepRuns).values({
      id: stepRunId, workflowRunId, stepId: `execute-${index}`, issueId, status: "pending", iterationIndex: 0,
    });
  }
  return { companyId, missionId, ownerAgentId, workerAgentIds, issueIds, stepRunIds, workflowRunId };
}

/** [owner lease 5분] invoke 의 claim 은 현재 시각으로 이뤄진다 — 다음 tick 의 시간 점프 전에
 *   executeRun 의 ack 까지 끝나야 lease 만료로 run 이 running 인 채로 멈추지 않는다(seedPair 참조). */
export async function invokeStepIssue(db: Db, mission: MultiStepMissionFixture, index: number): Promise<string> {
  const at = new Date(Date.now());
  await db.update(issues)
    .set({ status: "in_progress", startedAt: at, updatedAt: at })
    .where(eq(issues.id, mission.issueIds[index]!));
  await db.update(workflowStepRuns)
    .set({ status: "running", startedAt: at })
    .where(eq(workflowStepRuns.id, mission.stepRunIds[index]!));
  const run = await heartbeatService(db).invoke(
    mission.workerAgentIds[index]!, "on_demand",
    { taskKey: `issue:${mission.issueIds[index]!}`, issueId: mission.issueIds[index]! },
    "manual", { actorType: "system", actorId: "test-suite" },
  );
  if (!run) throw new Error("step invoke did not create a run");
  return run.id;
}
