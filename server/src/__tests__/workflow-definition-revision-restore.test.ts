// server/src/__tests__/workflow-definition-revision-restore.test.ts
//
// [S7-1 stage C1] 워크플로 정의 개정 복원(서비스 계층) 계약 테스트. 실제 임베디드 Postgres 위에서
//   restoreWorkflowDefinitionRevision 의 성공 경로(스냅싯 전체 키 복원·원본 steps 저장·null/값
//   양방향·no-op 미기록)와 거부 경로(오래된 뷰 409·타 회사/미상 404·paqo·quality 409·마스킹값
//   무대응 422·보관 스냅싯 409·사라진 project/goal/mission 422), 동시 복원 경합, 비밀 마스킹
//   병합, authorizeSteps 게이트, 진행 중 run 불변을 검증한다. 라우트는 stage C2 다.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  goals,
  missions,
  projects,
  workflowDefinitionRevisions,
  workflowDefinitions,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { HttpError } from "../errors.js";
import {
  createWorkflowDefinition,
  createWorkflowRun,
  updateWorkflowDefinition,
} from "../services/workflow/workflow-store.js";
import { workflowService } from "../services/workflow/engine.js";
import { buildWorkflowDefinitionSnapshot } from "../services/workflow/definition-revisions.js";
import { restoreWorkflowDefinitionRevision } from "../services/workflow/definition-revision-restore.js";
import { loadExecutionDefinition } from "../services/workflow/execution-definition.js";

type RevisionRow = typeof workflowDefinitionRevisions.$inferSelect;

let db: ReturnType<typeof createDb>;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("wf-def-rev-restore-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterAll(async () => {
  if (db) await db.$client.end({ timeout: 5 }).catch(() => undefined);
  await tempDb?.cleanup();
});

async function seedCompanyId(): Promise<string> {
  const [company] = await db
    .insert(companies)
    .values({ name: `Restore fixture`, issuePrefix: `C${randomUUID().slice(0, 7)}` })
    .returning();
  return company.id;
}

function step(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: `Step ${id}`, agentId: "", dependencies: [], ...extra };
}

async function revisionsFor(workflowDefinitionId: string): Promise<RevisionRow[]> {
  const rows = await db
    .select()
    .from(workflowDefinitionRevisions)
    .where(eq(workflowDefinitionRevisions.workflowDefinitionId, workflowDefinitionId));
  return rows.sort((a, b) => a.number - b.number);
}

async function latestRevisionId(workflowDefinitionId: string): Promise<string> {
  const rows = await revisionsFor(workflowDefinitionId);
  return rows[rows.length - 1]!.id;
}

async function definitionRow(workflowDefinitionId: string) {
  const [row] = await db
    .select()
    .from(workflowDefinitions)
    .where(eq(workflowDefinitions.id, workflowDefinitionId));
  return row;
}

function serializedDefinition(row: typeof workflowDefinitions.$inferSelect | undefined): string {
  return JSON.stringify(row);
}

async function expectRestoreError(
  work: Promise<unknown>,
  status: number,
  message: string,
): Promise<HttpError> {
  let caught: unknown = null;
  try {
    await work;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HttpError);
  const error = caught as HttpError;
  expect(error.status).toBe(status);
  expect(error.message).toBe(message);
  // [S7-1 U1] 모든 거부는 기계 판별 가능한 details.code 를 가진다 — 문구가 시작하는 고정 이름과
  // 정확히 같아야 한다. UI(U3)는 문구가 아니라 이 코드로 거부 사유를 매핑한다.
  expect((error.details as { code?: string } | undefined)?.code).toBe(
    message.split(":")[0]!.trim(),
  );
  return error;
}

const RESTORE_404_MESSAGE = "workflow_definition_restore_target_not_found";

describe("workflow definition revision restore (real database)", () => {
  it("restores the first revision: every snapshot key and the steps come back exactly, with one restore row", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      {
        companyId,
        name: "Restore target",
        description: "first state",
        schedule: "0 9 * * *",
        timezone: "Asia/Seoul",
        timeoutMinutes: 15,
        maxDailyRuns: 3,
        maxConcurrentRuns: 2,
        triggerLabels: ["morning"],
        legacyMetadata: { note: "v1" },
        steps: [step("s1"), step("s2", { dependencies: ["s1"] })],
      },
      { actor: { userId: "creator-1" } },
    );
    const createRow = (await revisionsFor(created.id)).find((row) => row.source === "create")!;

    await workflowService.updateDefinition(
      db,
      created.id,
      {
        name: "Restore target v2",
        description: "second state",
        schedule: "0 22 * * 1",
        timezone: "UTC",
        timeoutMinutes: 90,
        maxDailyRuns: 11,
        maxConcurrentRuns: 5,
        triggerLabels: ["evening"],
        legacyMetadata: { note: "v2" },
        steps: [step("s1"), step("s2"), step("s3", { dependencies: ["s2"] })],
      },
      { actor: { userId: "editor-1" } },
    );
    const updateRow = (await revisionsFor(created.id)).find((row) => row.source === "update")!;

    const result = await restoreWorkflowDefinitionRevision(db, {
      companyId,
      workflowDefinitionId: created.id,
      revisionId: createRow.id,
      expectedLatestRevisionId: updateRow.id,
      actor: { userId: "restorer-1" },
      authorizeSteps: () => {},
    });
    const restored = result.definition;

    expect(restored.name).toBe("Restore target");
    expect(restored.description).toBe("first state");
    expect(restored.schedule).toBe("0 9 * * *");
    expect(restored.timezone).toBe("Asia/Seoul");

    const afterRow = await definitionRow(created.id);
    expect(buildWorkflowDefinitionSnapshot(afterRow)).toEqual(createRow.snapshot);
    expect(afterRow.stepsJson).toEqual(createRow.snapshot.steps_json);

    const rows = await revisionsFor(created.id);
    expect(rows).toHaveLength(3);
    const restoreRow = rows.find((row) => row.source === "restore")!;
    expect(restoreRow.number).toBe(3);
    expect(restoreRow.restoredFromRevisionId).toBe(createRow.id);
    expect(restoreRow.actorUserId).toBe("restorer-1");
    expect(restoreRow.actorAgentId).toBeNull();
    expect(restoreRow.changedKeys).toEqual([
      "description",
      "legacy_metadata",
      "max_concurrent_runs",
      "max_daily_runs",
      "name",
      "schedule",
      "steps_json",
      "timeout_minutes",
      "timezone",
      "trigger_labels",
    ]);
    // [S7-1 stage C1b] 쓴 복원은 서비스가 쓴 행의 요약을 돌려준다: number=최고+1, 복원 근거 리비전
    // id 와 그 number, 변경 키(값은 없다).
    expect(result.revision).toEqual({
      id: restoreRow.id,
      number: restoreRow.number,
      restoredFromRevisionId: createRow.id,
      restoredFromRevisionNumber: createRow.number,
      changedKeys: restoreRow.changedKeys,
    });
  });

  it("restores a pre-normalization baseline verbatim while a normal steps write would re-split it", async () => {
    const companyId = await seedCompanyId();
    const rawSteps = [
      {
        id: "legacy-parent",
        title: "Legacy parent",
        agentId: "legacy-agent",
        dependsOn: [],
        instructions: "raw pre-normalization shape",
        autoSplitEligible: true,
        splitCandidates: [
          { key: "slice-a", title: "Slice A" },
          { key: "slice-b", title: "Slice B" },
        ],
      },
    ];
    const [legacy] = await db
      .insert(workflowDefinitions)
      .values({ companyId, name: "Legacy baseline", stepsJson: rawSteps, legacyMetadata: {} })
      .returning();

    // 첫 유효 편집 → 편집 전 원본 steps 가 baseline 리비전으로 남는다.
    await updateWorkflowDefinition(db, legacy.id, { name: "Legacy edited" });
    const rows = await revisionsFor(legacy.id);
    expect(rows).toHaveLength(2);
    const baseline = rows.find((row) => row.source === "baseline")!;

    // 같은 steps 를 일반 경로로 다시 쓰면 오늘의 저장 정규화(자동 분할)가 steps 를 바꾼다.
    await updateWorkflowDefinition(db, legacy.id, { steps: rawSteps as never });
    const afterSplit = await definitionRow(legacy.id);
    expect(afterSplit.stepsJson).not.toEqual(rawSteps);
    // slice 2 + synthesis 1 — 자동 분할이 실제로 steps 를 다시 바꾼다.
    expect(afterSplit.stepsJson).toHaveLength(3);

    const latest = await latestRevisionId(legacy.id);
    await restoreWorkflowDefinitionRevision(db, {
      companyId,
      workflowDefinitionId: legacy.id,
      revisionId: baseline.id,
      expectedLatestRevisionId: latest,
      authorizeSteps: () => {},
    });

    const afterRestore = await definitionRow(legacy.id);
    expect(afterRestore.stepsJson).toEqual(rawSteps);
    // 복원은 행 하나를 남기고, 그 steps 스냅싯도 원본 그대로다.
    const finalRows = await revisionsFor(legacy.id);
    const restoreRow = finalRows.find((row) => row.source === "restore")!;
    expect(finalRows).toHaveLength(4);
    expect(restoreRow.restoredFromRevisionId).toBe(baseline.id);
    expect(restoreRow.snapshot.steps_json).toEqual(rawSteps);
  });

  it("brings back null and value swaps in both directions for schedule, timezone, limits and description", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Swaps",
      description: "value-state",
      schedule: "0 5 * * *",
      timezone: "Asia/Seoul",
      timeoutMinutes: 20,
      maxDailyRuns: 4,
      maxConcurrentRuns: 1,
      steps: [step("s1")],
    });
    const createRow = (await revisionsFor(created.id))[0]!;

    await updateWorkflowDefinition(db, created.id, {
      description: null,
      schedule: null,
      timezone: null,
      timeoutMinutes: null,
      maxDailyRuns: null,
      maxConcurrentRuns: null,
    });
    const updateRow = (await revisionsFor(created.id))[1]!;

    // null → value: 첫 리비전 상태를 되돌린다.
    await restoreWorkflowDefinitionRevision(db, {
      companyId,
      workflowDefinitionId: created.id,
      revisionId: createRow.id,
      expectedLatestRevisionId: updateRow.id,
      authorizeSteps: () => {},
    });
    const withValues = await definitionRow(created.id);
    expect(withValues.description).toBe("value-state");
    expect(withValues.schedule).toBe("0 5 * * *");
    expect(withValues.timezone).toBe("Asia/Seoul");
    expect(withValues.timeoutMinutes).toBe(20);
    expect(withValues.maxDailyRuns).toBe(4);
    expect(withValues.maxConcurrentRuns).toBe(1);

    // value → null: 두 번째 리비전(전부 null)을 다시 되돌린다.
    const restoreRow = (await revisionsFor(created.id)).find((row) => row.source === "restore")!;
    await restoreWorkflowDefinitionRevision(db, {
      companyId,
      workflowDefinitionId: created.id,
      revisionId: updateRow.id,
      expectedLatestRevisionId: restoreRow.id,
      authorizeSteps: () => {},
    });
    const withNulls = await definitionRow(created.id);
    expect(withNulls.description).toBeNull();
    expect(withNulls.schedule).toBeNull();
    expect(withNulls.timezone).toBeNull();
    expect(withNulls.timeoutMinutes).toBeNull();
    expect(withNulls.maxDailyRuns).toBeNull();
    expect(withNulls.maxConcurrentRuns).toBeNull();
  });

  it("refuses an outdated expected latest revision with 409 and writes nothing", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, { companyId, name: "Outdated view", steps: [step("s1")] });
    await updateWorkflowDefinition(db, created.id, { name: "Outdated view v2" });
    const rows = await revisionsFor(created.id);
    const before = serializedDefinition(await definitionRow(created.id));

    await expectRestoreError(
      restoreWorkflowDefinitionRevision(db, {
        companyId,
        workflowDefinitionId: created.id,
        revisionId: rows[0]!.id,
        expectedLatestRevisionId: rows[0]!.id, // 최고 number 가 아니다(두 번째 리비전이 있다).
        authorizeSteps: () => {},
      }),
      409,
      "workflow_definition_restore_outdated_view: the expected latest revision is not the current highest one",
    );

    expect(serializedDefinition(await definitionRow(created.id))).toBe(before);
    expect(await revisionsFor(created.id)).toHaveLength(2);
  });

  it("refuses unknown or other-company definition/revision with the same 404 and writes nothing", async () => {
    const companyIdA = await seedCompanyId();
    const companyIdB = await seedCompanyId();
    const createdA = await createWorkflowDefinition(db, { companyId: companyIdA, name: "Scoped A", steps: [step("s1")] });
    const createdB = await createWorkflowDefinition(db, { companyId: companyIdB, name: "Scoped B", steps: [step("s1")] });
    await updateWorkflowDefinition(db, createdA.id, { name: "Scoped A v2" });
    await updateWorkflowDefinition(db, createdB.id, { name: "Scoped B v2" });
    const latestA = await latestRevisionId(createdA.id);
    const revisionB = (await revisionsFor(createdB.id))[0]!;
    const beforeA = serializedDefinition(await definitionRow(createdA.id));
    const beforeB = serializedDefinition(await definitionRow(createdB.id));

    const unknownDefinition = await expectRestoreError(
      restoreWorkflowDefinitionRevision(db, {
        companyId: companyIdA,
        workflowDefinitionId: randomUUID(),
        revisionId: latestA,
        expectedLatestRevisionId: latestA,
        authorizeSteps: () => {},
      }),
      404,
      RESTORE_404_MESSAGE,
    );

    const otherCompanyDefinition = await expectRestoreError(
      restoreWorkflowDefinitionRevision(db, {
        companyId: companyIdB,
        workflowDefinitionId: createdA.id,
        revisionId: latestA,
        expectedLatestRevisionId: latestA,
        authorizeSteps: () => {},
      }),
      404,
      RESTORE_404_MESSAGE,
    );

    const unknownRevision = await expectRestoreError(
      restoreWorkflowDefinitionRevision(db, {
        companyId: companyIdA,
        workflowDefinitionId: createdA.id,
        revisionId: randomUUID(),
        expectedLatestRevisionId: latestA,
        authorizeSteps: () => {},
      }),
      404,
      RESTORE_404_MESSAGE,
    );

    const otherCompanyRevision = await expectRestoreError(
      restoreWorkflowDefinitionRevision(db, {
        companyId: companyIdA,
        workflowDefinitionId: createdA.id,
        revisionId: revisionB.id,
        expectedLatestRevisionId: latestA,
        authorizeSteps: () => {},
      }),
      404,
      RESTORE_404_MESSAGE,
    );

    // 어느 쪽이 문제인지 알려주지 않는다: 넷 다 같은 문구.
    expect(unknownDefinition.message).toBe(otherCompanyDefinition.message);
    expect(unknownRevision.message).toBe(otherCompanyRevision.message);
    expect(unknownDefinition.message).toBe(unknownRevision.message);

    expect(serializedDefinition(await definitionRow(createdA.id))).toBe(beforeA);
    expect(serializedDefinition(await definitionRow(createdB.id))).toBe(beforeB);
    expect(await revisionsFor(createdA.id)).toHaveLength(2);
    expect(await revisionsFor(createdB.id)).toHaveLength(2);
  });

  it("refuses paqo and quality definitions with 409 and writes nothing", async () => {
    const companyId = await seedCompanyId();
    const paqo = await createWorkflowDefinition(db, {
      companyId, name: "PAQO restore", steps: [step("s1")], sourceKind: "paqo", definitionHash: "h-restore",
    });
    const quality = await createWorkflowDefinition(db, {
      companyId, name: "Quality restore", steps: [step("s1")], sourceKind: "quality",
    });
    const beforePaqo = serializedDefinition(await definitionRow(paqo.id));
    const beforeQuality = serializedDefinition(await definitionRow(quality.id));

    for (const definition of [paqo, quality]) {
      const error = await expectRestoreError(
        restoreWorkflowDefinitionRevision(db, {
          companyId,
          workflowDefinitionId: definition.id,
          revisionId: randomUUID(),
          expectedLatestRevisionId: randomUUID(),
          authorizeSteps: () => {},
        }),
        409,
        `workflow_definition_restore_source_not_allowed: ${definition.sourceKind}`,
      );
      expect(error.message).toContain(definition.sourceKind);
    }

    expect(serializedDefinition(await definitionRow(paqo.id))).toBe(beforePaqo);
    expect(serializedDefinition(await definitionRow(quality.id))).toBe(beforeQuality);
    expect(await revisionsFor(paqo.id)).toHaveLength(0);
    expect(await revisionsFor(quality.id)).toHaveLength(0);
  });

  it("refuses a masked value without a live counterpart with 422 naming the field, never the value", async () => {
    const companyId = await seedCompanyId();
    const goneSecret = "d4-gone-secret-value";
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Masked without live",
      steps: [step("s1")],
      legacyMetadata: {
        graphFlowEnvVariables: [{ name: "GONE_KEY", type: "string", value: goneSecret, secret: true }],
      },
    });
    const createRow = (await revisionsFor(created.id))[0]!;
    await updateWorkflowDefinition(db, created.id, {
      legacyMetadata: {
        graphFlowEnvVariables: [{ name: "OTHER", type: "string", value: "plain", secret: false }],
      },
    });
    const updateRow = (await revisionsFor(created.id))[1]!;
    const before = serializedDefinition(await definitionRow(created.id));

    const error = await expectRestoreError(
      restoreWorkflowDefinitionRevision(db, {
        companyId,
        workflowDefinitionId: created.id,
        revisionId: createRow.id,
        expectedLatestRevisionId: updateRow.id,
        authorizeSteps: () => {},
      }),
      422,
      "workflow_definition_restore_masked_value_missing",
    );

    expect((error.details as { fields: string[] }).fields).toEqual([
      'legacy_metadata.graphFlowEnvVariables[name="GONE_KEY"]',
    ]);
    expect(error.message).not.toContain(goneSecret);
    expect(JSON.stringify(error.details)).not.toContain(goneSecret);

    expect(serializedDefinition(await definitionRow(created.id))).toBe(before);
    expect(await revisionsFor(created.id)).toHaveLength(2);
  });

  it("refuses an archived snapshot on an active definition with 409 (archiving goes through the guard)", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, { companyId, name: "Archive guard", steps: [step("s1")] });
    await workflowService.deleteDefinition(db, created.id);
    const archiveRow = (await revisionsFor(created.id)).find((row) => row.source === "archive")!;

    // fixture: 보관 해제(상태만 active 로 되돌린 뒤 아카이브 스냅싯 복원 시도).
    await updateWorkflowDefinition(db, created.id, { status: "active" });
    const latest = await latestRevisionId(created.id);
    const before = serializedDefinition(await definitionRow(created.id));

    await expectRestoreError(
      restoreWorkflowDefinitionRevision(db, {
        companyId,
        workflowDefinitionId: created.id,
        revisionId: archiveRow.id,
        expectedLatestRevisionId: latest,
        authorizeSteps: () => {},
      }),
      409,
      "workflow_definition_restore_archived_status: archiving a definition goes through the archive guard",
    );

    expect(serializedDefinition(await definitionRow(created.id))).toBe(before);
    expect(await revisionsFor(created.id)).toHaveLength(3);
  });

  it("refuses a snapshot referencing a deleted project, goal or mission with 422 naming the fields", async () => {
    const companyId = await seedCompanyId();
    const [agent] = await db.insert(agents).values({ companyId, name: "Ref agent" }).returning();
    const [project] = await db.insert(projects).values({ companyId, name: "Ref project" }).returning();
    const [goal] = await db.insert(goals).values({ companyId, title: "Ref goal" }).returning();
    const [mission] = await db.insert(missions).values({ companyId, ownerAgentId: agent.id, title: "Ref mission" }).returning();

    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Ref holder",
      steps: [step("s1")],
      projectId: project.id,
      goalId: goal.id,
      missionId: mission.id,
    });
    const createRow = (await revisionsFor(created.id))[0]!;
    await updateWorkflowDefinition(db, created.id, { projectId: null, goalId: null, missionId: null });
    const updateRow = (await revisionsFor(created.id))[1]!;

    await db.delete(missions).where(eq(missions.id, mission.id));
    await db.delete(projects).where(eq(projects.id, project.id));
    await db.delete(goals).where(eq(goals.id, goal.id));
    const before = serializedDefinition(await definitionRow(created.id));

    const error = await expectRestoreError(
      restoreWorkflowDefinitionRevision(db, {
        companyId,
        workflowDefinitionId: created.id,
        revisionId: createRow.id,
        expectedLatestRevisionId: updateRow.id,
        authorizeSteps: () => {},
      }),
      422,
      "workflow_definition_restore_missing_reference",
    );

    expect((error.details as { fields: string[] }).fields).toEqual(["project_id", "goal_id", "mission_id"]);

    expect(serializedDefinition(await definitionRow(created.id))).toBe(before);
    expect(await revisionsFor(created.id)).toHaveLength(2);
  });

  it("one of two concurrent restores with the same expected revision wins and the other gets 409", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "Concurrent restore", description: "v1", steps: [step("s1")] },
    );
    const createRow = (await revisionsFor(created.id))[0]!;
    await updateWorkflowDefinition(db, created.id, { description: "v2" });
    const updateRow = (await revisionsFor(created.id))[1]!;

    const outcomes = await Promise.allSettled([
      restoreWorkflowDefinitionRevision(db, {
        companyId,
        workflowDefinitionId: created.id,
        revisionId: createRow.id,
        expectedLatestRevisionId: updateRow.id,
        actor: { userId: "concurrent-a" },
        authorizeSteps: () => {},
      }),
      restoreWorkflowDefinitionRevision(db, {
        companyId,
        workflowDefinitionId: created.id,
        revisionId: createRow.id,
        expectedLatestRevisionId: updateRow.id,
        actor: { userId: "concurrent-b" },
        authorizeSteps: () => {},
      }),
    ]);

    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = rejected[0]!.reason as HttpError;
    expect(reason.status).toBe(409);
    expect(reason.message).toContain("workflow_definition_restore_outdated_view");
    // [S7-1 U1] 경합 패자의 거부도 details.code 로 기계 판별 가능하다.
    expect((reason.details as { code?: string } | undefined)?.code).toBe(
      "workflow_definition_restore_outdated_view",
    );

    const rows = await revisionsFor(created.id);
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.source === "restore")).toHaveLength(1);
    expect((await definitionRow(created.id)).description).toBe("v1");
  }, 30_000);

  it("masked flow variables under all three names and a masked step value take the live value; no masked secret leaks", async () => {
    const companyId = await seedCompanyId();
    const oldSecrets = {
      a: "old-flow-secret-a",
      b: "old-flow-secret-b",
      c: "old-flow-secret-c",
      step: "old-step-secret-token",
    };
    const liveSecrets = {
      a: "live-flow-secret-a",
      b: "live-flow-secret-b",
      c: "live-flow-secret-c",
      step: "live-step-secret-token",
    };
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Secret restore",
      steps: [step("s1", { toolArgs: { token: oldSecrets.step } })],
      legacyMetadata: {
        graphFlowEnvVariables: [{ name: "VAR_A", type: "string", value: oldSecrets.a, secret: true }],
        graphFlowEnv: [{ name: "VAR_B", type: "string", value: oldSecrets.b, secret: "true" }],
        flowEnvVariables: JSON.stringify([{ name: "VAR_C", type: "SECRET", value: oldSecrets.c, secret: false }]),
      },
    });
    const createRow = (await revisionsFor(created.id))[0]!;

    await updateWorkflowDefinition(db, created.id, {
      steps: [step("s1", { toolArgs: { token: liveSecrets.step } })],
      legacyMetadata: {
        graphFlowEnvVariables: [{ name: "VAR_A", type: "string", value: liveSecrets.a, secret: true }],
        graphFlowEnv: [{ name: "VAR_B", type: "string", value: liveSecrets.b, secret: "true" }],
        flowEnvVariables: JSON.stringify([{ name: "VAR_C", type: "SECRET", value: liveSecrets.c, secret: false }]),
      },
    });
    const updateRow = (await revisionsFor(created.id))[1]!;

    const result = await restoreWorkflowDefinitionRevision(db, {
      companyId,
      workflowDefinitionId: created.id,
      revisionId: createRow.id,
      expectedLatestRevisionId: updateRow.id,
      authorizeSteps: () => {},
    });
    const restored = result.definition;
    // [C1b] 이 복원은 마스킹값이 live 값으로 병합되면 live 상태와 같아진다(두 상태의 차이가
    // 비밀값뿐이므로) — 무변경이므로 행 요약도 null 이다.
    expect(result.revision).toBeNull();

    // 마스킹된 항목은 live 값을 가져온다(세 이름 모두 + 단계 값).
    const metadata = restored.legacyMetadata as Record<string, unknown>;
    const graphVariables = metadata.graphFlowEnvVariables as Array<Record<string, unknown>>;
    expect(graphVariables[0]).toMatchObject({ name: "VAR_A", value: liveSecrets.a });
    const graphFlowEnv = metadata.graphFlowEnv as Array<Record<string, unknown>>;
    expect(graphFlowEnv[0]).toMatchObject({ name: "VAR_B", value: liveSecrets.b });
    const jsonList = JSON.parse(metadata.flowEnvVariables as string) as Array<Record<string, unknown>>;
    expect(jsonList[0]).toMatchObject({ name: "VAR_C", value: liveSecrets.c });
    const restoredStep = (restored.steps[0] as unknown as { toolArgs: Record<string, unknown> });
    expect(restoredStep.toolArgs.token).toBe(liveSecrets.step);

    // 마스킹됐던 옛 비밀값은 응답·개정 행·DB 어디에도 남지 않는다.
    const responseSerialized = JSON.stringify(result);
    const rowsSerialized = JSON.stringify(await revisionsFor(created.id));
    const rowSerialized = serializedDefinition(await definitionRow(created.id));
    for (const secret of Object.values(oldSecrets)) {
      expect(responseSerialized).not.toContain(secret);
      expect(rowsSerialized).not.toContain(secret);
      expect(rowSerialized).not.toContain(secret);
    }
    // 복원 리비전 행은 다시 마스킹되어 live 비밀값도 저장하지 않는다.
    expect(rowsSerialized).not.toContain(liveSecrets.a);
    expect(rowsSerialized).not.toContain(liveSecrets.step);
  });

  it("authorizeSteps that throws stops the restore with nothing written and sees the unmasked restored steps", async () => {
    const companyId = await seedCompanyId();
    const oldStepSecret = "g-old-step-secret";
    const liveStepSecret = "g-live-step-secret";
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Authorize guard",
      steps: [step("s1", { toolArgs: { token: oldStepSecret } })],
      legacyMetadata: {
        graphFlowEnvVariables: [{ name: "G_VAR", type: "string", value: "g-old-flow-secret", secret: true }],
      },
    });
    const createRow = (await revisionsFor(created.id))[0]!;
    await updateWorkflowDefinition(db, created.id, {
      steps: [step("s1", { toolArgs: { token: liveStepSecret } })],
      legacyMetadata: {
        graphFlowEnvVariables: [{ name: "G_VAR", type: "string", value: "g-live-flow-secret", secret: true }],
      },
    });
    const updateRow = (await revisionsFor(created.id))[1]!;
    const beforeDefinition = serializedDefinition(await definitionRow(created.id));
    const beforeRows = JSON.stringify(await revisionsFor(created.id));

    let seenLiveSteps: unknown[] | null = null;
    let seenRestoredSteps: unknown[] | null = null;
    await expect(
      restoreWorkflowDefinitionRevision(db, {
        companyId,
        workflowDefinitionId: created.id,
        revisionId: createRow.id,
        expectedLatestRevisionId: updateRow.id,
        authorizeSteps: (liveSteps, restoredSteps) => {
          seenLiveSteps = liveSteps;
          seenRestoredSteps = restoredSteps;
          throw new Error("authorizeSteps refusal");
        },
      }),
    ).rejects.toThrow("authorizeSteps refusal");

    // 콜백은 마스킹되지 않은(=live 값이 채워진) 복원 steps 를 본다.
    expect(JSON.stringify(seenRestoredSteps)).toContain(liveStepSecret);
    expect(JSON.stringify(seenRestoredSteps)).not.toContain(oldStepSecret);
    expect(JSON.stringify(seenLiveSteps)).toContain(liveStepSecret);

    expect(serializedDefinition(await definitionRow(created.id))).toBe(beforeDefinition);
    expect(JSON.stringify(await revisionsFor(created.id))).toBe(beforeRows);
  });

  it("a run started before the restore keeps its captured steps", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Run stability",
      steps: [step("s1"), step("s2", { dependencies: ["s1"] })],
    });
    const createRow = (await revisionsFor(created.id))[0]!;

    const runOne = await createWorkflowRun(db, {
      workflowId: created.id,
      companyId,
      triggeredBy: "restore-test-run-one",
    });

    await updateWorkflowDefinition(db, created.id, {
      steps: [step("s1"), step("s2b"), step("s3", { dependencies: ["s1"] })],
    });
    const updateRow = (await revisionsFor(created.id))[1]!;

    const runTwo = await createWorkflowRun(db, {
      workflowId: created.id,
      companyId,
      triggeredBy: "restore-test-run-two",
    });

    const runOneBefore = await loadExecutionDefinition(db, runOne.id, { requireHistorical: true });
    const runTwoBefore = await loadExecutionDefinition(db, runTwo.id, { requireHistorical: true });

    await restoreWorkflowDefinitionRevision(db, {
      companyId,
      workflowDefinitionId: created.id,
      revisionId: createRow.id,
      expectedLatestRevisionId: updateRow.id,
      authorizeSteps: () => {},
    });

    const runOneAfter = await loadExecutionDefinition(db, runOne.id, { requireHistorical: true });
    const runTwoAfter = await loadExecutionDefinition(db, runTwo.id, { requireHistorical: true });
    expect(runOneAfter.steps).toEqual(runOneBefore.steps);
    expect(runTwoAfter.steps).toEqual(runTwoBefore.steps);
    // 정의는 첫 상태로 돌아왔지만 run Two 의 캡처는 편집 시점 steps 를 유지한다.
    expect((await definitionRow(created.id)).stepsJson).toEqual(createRow.snapshot.steps_json);
  });

  it("a restore that changes nothing writes no row and returns the current definition", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, { companyId, name: "No-op", description: "same", steps: [step("s1")] });
    await updateWorkflowDefinition(db, created.id, { description: "changed" });
    const rows = await revisionsFor(created.id);
    expect(rows).toHaveLength(2);
    const latest = rows[1]!;

    const result = await restoreWorkflowDefinitionRevision(db, {
      companyId,
      workflowDefinitionId: created.id,
      revisionId: latest.id,
      expectedLatestRevisionId: latest.id,
      authorizeSteps: () => {},
    });

    expect(result.definition.description).toBe("changed");
    expect(result.definition.name).toBe("No-op");
    // [S7-1 stage C1b] 무변경 복원은 행을 남기지 않으므로 행 요약도 null 이다.
    expect(result.revision).toBeNull();
    expect(await revisionsFor(created.id)).toHaveLength(2);
  });
});
