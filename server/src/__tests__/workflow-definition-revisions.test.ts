// server/src/__tests__/workflow-definition-revisions.test.ts
//
// [S7-1 stage B1] 워크플로 정의 개정 이력 계약 테스트. 실제 임베디드 Postgres 위에서
// create/update 기록·행위자·변경키·동시성·실패 원자성·비밀 마스킹을 검증하고, 마스킹 병합
// (복원용 순수 함수)과 스냅싯 diff 의 키 순서 무시 규칙은 순수 단위 테스트로 검증한다.
// [S7-1 stage M] 넓어진 steps 비밀 키 판정(단어 규칙)·빈 문자열 비마스킹·비밀 없는 흐름 변수
// JSON 문자열의 원문 보존, 그리고 편집 경로의 정의 행 잠금(for no key update) 대기와
// 잠금 해제 이후 상태 기준 변경키 계산 계약을 같은 파일에서 검증한다.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, workflowDefinitionRevisions, workflowDefinitions } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  createWorkflowDefinition,
  recordWorkflowScheduleClaimed,
  recordWorkflowScheduleFailure,
  updateWorkflowDefinition,
} from "../services/workflow/workflow-store.js";
import {
  WORKFLOW_DEFINITION_REVISION_MASKED_VALUE,
  computeWorkflowDefinitionSnapshotChangedKeys,
  getWorkflowDefinitionRevision,
  listWorkflowDefinitionRevisions,
  mergeMaskedWorkflowDefinitionSnapshot,
} from "../services/workflow/definition-revisions.js";

type RevisionRow = typeof workflowDefinitionRevisions.$inferSelect;

let db: ReturnType<typeof createDb>;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("wf-def-revisions-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterAll(async () => {
  if (db) await db.$client.end({ timeout: 5 }).catch(() => undefined);
  await tempDb?.cleanup();
});

async function seedCompanyId(): Promise<string> {
  const [company] = await db
    .insert(companies)
    .values({ name: `Revisions fixture`, issuePrefix: `R${randomUUID().slice(0, 7)}` })
    .returning();
  return company.id;
}

function step(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: `Step ${id}`, agentId: "", dependencies: [], ...extra };
}

async function revisionsFor(workflowDefinitionId: string): Promise<RevisionRow[]> {
  return db
    .select()
    .from(workflowDefinitionRevisions)
    .where(eq(workflowDefinitionRevisions.workflowDefinitionId, workflowDefinitionId));
}

function snapshotField(row: RevisionRow, key: string): unknown {
  return row.snapshot[key];
}

async function expectPgErrorCode(work: Promise<unknown>, expectedCode: string) {
  let caught: unknown = null;
  try {
    await work;
  } catch (error) {
    caught = error;
  }
  const e = caught as { code?: string; cause?: { code?: string } } | null;
  expect(e?.code ?? e?.cause?.code).toBe(expectedCode);
}

function reverseRecordKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseRecordKeys);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).reverse();
    return Object.fromEntries(entries.map(([key, nested]) => [key, reverseRecordKeys(nested)]));
  }
  return value;
}

const SNAPSHOT_KEYS_SORTED = [
  "create_parent_issue_policy",
  "deadline_time",
  "description",
  "dynamic_plan_bootstrap_only",
  "execution_mode",
  "goal_id",
  "label_ids",
  "legacy_metadata",
  "max_concurrent_runs",
  "max_daily_runs",
  "mission_id",
  "name",
  "project_id",
  "run_inputs",
  "schedule",
  "source",
  "source_kind",
  "status",
  "steps_json",
  "timeout_minutes",
  "timezone",
  "trigger_labels",
];

describe("workflow definition revision recording (real database)", () => {
  it("create records revision number 1 with source create, the snapshot and the actor", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "History workflow", description: "first", steps: [step("s1")] },
      { actor: { userId: "user-1" } },
    );

    const rows = await revisionsFor(created.id);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.number).toBe(1);
    expect(row.source).toBe("create");
    expect(row.companyId).toBe(companyId);
    expect(row.workflowDefinitionId).toBe(created.id);
    expect(row.actorUserId).toBe("user-1");
    expect(row.actorAgentId).toBeNull();
    expect(row.restoredFromRevisionId).toBeNull();
    expect(row.changedKeys).toEqual(SNAPSHOT_KEYS_SORTED);
    expect(row.snapshot).toMatchObject({
      name: "History workflow",
      description: "first",
      status: "active",
      source_kind: "workflow",
    });
  });

  it("an effective update records the next number with changed keys and the actor", async () => {
    const companyId = await seedCompanyId();
    const [agent] = await db.insert(agents).values({ companyId, name: "Actor agent" }).returning();
    const created = await createWorkflowDefinition(db, { companyId, name: "Before name", steps: [step("s1")] });

    const updated = await updateWorkflowDefinition(
      db,
      created.id,
      { name: "After name", description: "changed" },
      { actor: { agentId: agent.id } },
    );
    expect(updated?.name).toBe("After name");

    const rows = await revisionsFor(created.id);
    expect(rows).toHaveLength(2);
    const updateRow = rows.find((row) => row.source === "update")!;
    expect(updateRow.number).toBe(2);
    expect(updateRow.changedKeys).toEqual(["description", "name"]);
    expect(updateRow.actorAgentId).toBe(agent.id);
    expect(updateRow.actorUserId).toBeNull();
    expect(snapshotField(updateRow, "name")).toBe("After name");
    expect(snapshotField(updateRow, "description")).toBe("changed");
  });

  it("the first update of a definition without rows stores a baseline first with an empty actor", async () => {
    const companyId = await seedCompanyId();
    const [legacy] = await db
      .insert(workflowDefinitions)
      .values({ companyId, name: "Legacy name", stepsJson: [step("s1")], legacyMetadata: {} })
      .returning();

    await updateWorkflowDefinition(db, legacy.id, { name: "Edited name" }, { actor: { userId: "user-9" } });

    const rows = await revisionsFor(legacy.id);
    expect(rows).toHaveLength(2);
    const baseline = rows.find((row) => row.source === "baseline")!;
    expect(baseline.number).toBe(1);
    expect(baseline.actorUserId).toBeNull();
    expect(baseline.actorAgentId).toBeNull();
    expect(baseline.changedKeys).toEqual([]);
    expect(snapshotField(baseline, "name")).toBe("Legacy name");
    const updateRow = rows.find((row) => row.source === "update")!;
    expect(updateRow.number).toBe(2);
    expect(updateRow.changedKeys).toEqual(["name"]);
    expect(snapshotField(updateRow, "name")).toBe("Edited name");
  });

  it("an update that changes nothing records no revision", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, { companyId, name: "Stable", steps: [step("s1")] });

    const updated = await updateWorkflowDefinition(db, created.id, { name: "Stable" });
    expect(updated?.name).toBe("Stable");
    expect(await revisionsFor(created.id)).toHaveLength(1);
  });

  it("an update that only changes key order records no revision", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "Order", steps: [step("s1", { toolArgs: { a: 1, b: { x: 1, y: 2 } } })] },
    );
    const [raw] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, created.id));
    const reordered = reverseRecordKeys(raw.stepsJson) as never;

    await updateWorkflowDefinition(db, created.id, { steps: reordered });
    expect(await revisionsFor(created.id)).toHaveLength(1);
  });

  it("schedule bookkeeping records no revision", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "Scheduled", schedule: "0 0 * * *", steps: [step("s1")] },
    );

    await recordWorkflowScheduleClaimed(db, { workflowDefinitionId: created.id, scheduledAt: new Date() });
    await recordWorkflowScheduleFailure(db, { workflowDefinitionId: created.id, error: "boom" });

    expect(await revisionsFor(created.id)).toHaveLength(1);
  });

  it("paqo and quality definitions record no revision on create or update", async () => {
    const companyId = await seedCompanyId();
    const paqo = await createWorkflowDefinition(db, {
      companyId, name: "PAQO", steps: [step("s1")], source: "native", sourceKind: "paqo", definitionHash: "h-1",
    });
    const quality = await createWorkflowDefinition(db, {
      companyId, name: "Quality", steps: [step("s1")], source: "native", sourceKind: "quality",
    });
    expect(await revisionsFor(paqo.id)).toHaveLength(0);
    expect(await revisionsFor(quality.id)).toHaveLength(0);

    await updateWorkflowDefinition(db, paqo.id, { name: "PAQO edited" });
    await updateWorkflowDefinition(db, quality.id, { name: "Quality edited" });
    expect(await revisionsFor(paqo.id)).toHaveLength(0);
    expect(await revisionsFor(quality.id)).toHaveLength(0);
  });

  it("two concurrent updates record two rows with distinct numbers and the right state", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "Concurrent", description: "base", steps: [step("s1")] },
    );

    await Promise.all([
      updateWorkflowDefinition(db, created.id, { name: "Concurrent A" }, { actor: { userId: "user-a" } }),
      updateWorkflowDefinition(db, created.id, { description: "desc B" }, { actor: { userId: "user-b" } }),
    ]);

    const rows = await revisionsFor(created.id);
    expect(rows).toHaveLength(3);
    const updateRows = rows
      .filter((row) => row.source === "update")
      .sort((a, b) => a.number - b.number);
    expect(updateRows).toHaveLength(2);
    const [second, third] = updateRows;
    expect([second.number, third.number]).toEqual([2, 3]);
    expect(new Set(updateRows.map((row) => row.actorUserId)).size).toBe(2);
    // 마지막 상태는 두 변경이 모두 반영된다.
    expect(snapshotField(third, "name")).toBe("Concurrent A");
    expect(snapshotField(third, "description")).toBe("desc B");
    // 먼저 커밋된 행은 정확히 한쪽 변경만 반영한 중간 상태다.
    const secondName = snapshotField(second, "name");
    const secondDescription = snapshotField(second, "description");
    expect(secondName === "Concurrent A" || secondDescription === "desc B").toBe(true);
    expect(secondName === "Concurrent A" && secondDescription === "desc B").toBe(false);
  });

  it("a failure while recording rolls the update back and leaves no revision row", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, { companyId, name: "Atomic", steps: [step("s1")] });

    // 존재하지 않는 agent FK → 개정 삽입 실패 → 정의 변경까지 함께 롤백.
    await expect(
      updateWorkflowDefinition(db, created.id, { name: "Should not persist" }, { actor: { agentId: randomUUID() } }),
    ).rejects.toThrow();

    const [still] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, created.id));
    expect(still.name).toBe("Atomic");
    expect(await revisionsFor(created.id)).toHaveLength(1);
  });

  it("a failing create records neither the definition nor a revision", async () => {
    const companyId = await seedCompanyId();
    const before = await db
      .select({ id: workflowDefinitions.id })
      .from(workflowDefinitions)
      .where(eq(workflowDefinitions.companyId, companyId));

    await expect(
      createWorkflowDefinition(db, { companyId, name: "Never created", steps: [step("s1")] }, { actor: { agentId: randomUUID() } }),
    ).rejects.toThrow();

    const after = await db
      .select({ id: workflowDefinitions.id })
      .from(workflowDefinitions)
      .where(eq(workflowDefinitions.companyId, companyId));
    expect(after).toHaveLength(before.length);
  });

  it("a failed update leaves the definition and its revisions unchanged", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, { companyId, name: "Invalid patch", steps: [step("s1")] });

    const duplicateSteps = [step("dup"), step("dup")] as never;
    await expect(updateWorkflowDefinition(db, created.id, { steps: duplicateSteps })).rejects.toThrow();

    const [still] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, created.id));
    expect(still.stepsJson).toHaveLength(1);
    expect(await revisionsFor(created.id)).toHaveLength(1);
  });

  it("refuses a second row with the same number for one definition", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, { companyId, name: "Unique numbers", steps: [step("s1")] });

    await expectPgErrorCode(
      db.insert(workflowDefinitionRevisions).values({
        companyId,
        workflowDefinitionId: created.id,
        number: 1,
        source: "update",
        snapshot: {},
      }),
      "23505",
    );
  });

  it("list and get are limited to one company", async () => {
    const companyIdA = await seedCompanyId();
    const companyIdB = await seedCompanyId();
    const created = await createWorkflowDefinition(db, { companyId: companyIdA, name: "Scoped", steps: [step("s1")] });

    const rowsA = await listWorkflowDefinitionRevisions(db, { companyId: companyIdA, workflowDefinitionId: created.id });
    expect(rowsA).toHaveLength(1);
    const rowsB = await listWorkflowDefinitionRevisions(db, { companyId: companyIdB, workflowDefinitionId: created.id });
    expect(rowsB).toHaveLength(0);

    const gotA = await getWorkflowDefinitionRevision(db, {
      companyId: companyIdA, workflowDefinitionId: created.id, revisionId: rowsA[0]!.id,
    });
    expect(gotA?.id).toBe(rowsA[0]!.id);
    const gotB = await getWorkflowDefinitionRevision(db, {
      companyId: companyIdB, workflowDefinitionId: created.id, revisionId: rowsA[0]!.id,
    });
    expect(gotB).toBeNull();
  });

  it("an update waits in the for-no-key-update row lock and computes changed keys after the concurrent change", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "Lock race base", description: "base description", steps: [step("s1")] },
    );

    // 다른 연결이 정의 행을 for update 로 잡은 채 편집을 대기시키고, 대기 중에 편집이 건드리지
    // 않는 필드(description)를 바꿔 커밋한다. UPDATE 문도 대기하므로 대기 자체는 아무것도
    // 증명하지 않는다 — 편집이 for no key update SELECT 에서 대기하는 것을 pg_blocking_pids 로
    // 확인하고, 변경키가 잠금 해제 뒤(=보유자 변경이 커밋된 뒤)의 상태 기준으로 계산되는지 본다.
    const peer = createDb(tempDb!.connectionString);
    let holderPid = 0;
    let openEntered!: () => void;
    const entered = new Promise<void>((resolve) => { openEntered = resolve; });
    let openRelease!: () => void;
    const release = new Promise<void>((resolve) => { openRelease = resolve; });

    const holder = peer.transaction(async (tx) => {
      try {
        await tx.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, created.id)).for("update");
        const [backend] = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
        holderPid = Number(backend!.pid);
        openEntered();
        await release;
        await tx.update(workflowDefinitions)
          .set({ description: "changed by holder" })
          .where(eq(workflowDefinitions.id, created.id));
      } finally {
        openEntered();
      }
    });

    try {
      await entered;
      expect(holderPid).toBeGreaterThan(0);
      let editFailure: unknown = null;
      const editDone = updateWorkflowDefinition(
        db,
        created.id,
        { name: "Edited after lock" },
        { actor: { userId: "user-lock" } },
      ).then(
        () => undefined,
        (error: unknown) => { editFailure = error; },
      );

      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`SELECT pid FROM pg_stat_activity
          WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND ${holderPid} = ANY(pg_blocking_pids(pid))
          AND query ILIKE '%from "workflow_definitions"%'
          AND query ILIKE '%for no key update%'`);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 10_000 });

      openRelease();
      await holder;
      await editDone;
      expect(editFailure).toBeNull();

      const rows = await revisionsFor(created.id);
      const updateRow = rows.find((row) => row.source === "update")!;
      // 잠금 뒤 상태 기준: 편집이 바꾼 것은 name 뿐이고, 보유자가 바꾼 description 은
      // beforeRow 에 이미 반영돼 있으므로 변경키에 등장하지 않는다.
      expect(updateRow.changedKeys).toEqual(["name"]);
      expect(updateRow.actorUserId).toBe("user-lock");
      expect(snapshotField(updateRow, "name")).toBe("Edited after lock");
      expect(snapshotField(updateRow, "description")).toBe("changed by holder");

      const [after] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, created.id));
      expect(after.name).toBe("Edited after lock");
      expect(after.description).toBe("changed by holder");
    } finally {
      openRelease();
      await holder.catch(() => undefined);
      await peer.$client.end({ timeout: 5 }).catch(() => undefined);
    }
  }, 30_000);
});

describe("workflow definition revision secret masking (real database)", () => {
  const SEC_TRUE = "sec-true-value";
  const SEC_STR_TRUE = "sec-str-true-value";
  const SEC_TYPE = "sec-type-value";
  const SEC_JSON = "sec-json-value";
  const SEC_TOOLARG = "sec-toolarg-token";
  const SEC_STEP_ENV = "sec-step-env-token";
  const SECRET_REF = { type: "secret_ref", secretId: "00000000-0000-0000-0000-000000000001", version: "latest" };

  async function createSecretsFixture() {
    const companyId = await seedCompanyId();
    return createWorkflowDefinition(db, {
      companyId,
      name: "Secrets",
      steps: [
        step("s1", {
          toolArgs: {
            token: SEC_TOOLARG,
            apiKey: SECRET_REF,
            env: { token: SEC_STEP_ENV },
            author: "Jane Doe",
            authority: "reviewer",
            webhookSecretRef: SECRET_REF,
          },
          graphSecretRefs: "stored-secret-name",
        }),
      ],
      legacyMetadata: {
        graphSecretRefs: "stored-secret-ref-1",
        graphFlowEnvVariables: [
          { name: "VAR_TRUE", type: "string", value: SEC_TRUE, secret: true },
          { name: "VAR_PLAIN", type: "string", value: "plain-kept-value", secret: false },
        ],
        graphFlowEnv: [
          { name: "VAR_STR_TRUE", type: "string", value: SEC_STR_TRUE, secret: "true" },
          { name: "VAR_TYPE", type: "SECRET", value: SEC_TYPE, secret: false },
        ],
        flowEnvVariables: JSON.stringify([
          { name: "VAR_JSON", type: "string", value: SEC_JSON, secret: true },
        ]),
      },
    });
  }

  it("stores no secret value anywhere in the revision row and keeps references and ordinary fields", async () => {
    const created = await createSecretsFixture();

    const rows = await revisionsFor(created.id);
    expect(rows).toHaveLength(1);
    const serialized = JSON.stringify(rows[0]);
    for (const secret of [SEC_TRUE, SEC_STR_TRUE, SEC_TYPE, SEC_JSON, SEC_TOOLARG, SEC_STEP_ENV]) {
      expect(serialized).not.toContain(secret);
    }

    const snapshot = rows[0]!.snapshot;
    const metadata = snapshot.legacy_metadata as Record<string, unknown>;

    const graphVariables = metadata.graphFlowEnvVariables as Array<Record<string, unknown>>;
    expect(graphVariables[0]).toMatchObject({
      name: "VAR_TRUE", type: "string", secret: true, value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE,
    });
    expect(graphVariables[1]).toMatchObject({ name: "VAR_PLAIN", value: "plain-kept-value" });

    const graphFlowEnv = metadata.graphFlowEnv as Array<Record<string, unknown>>;
    expect(graphFlowEnv[0]).toMatchObject({
      name: "VAR_STR_TRUE", secret: "true", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE,
    });
    expect(graphFlowEnv[1]).toMatchObject({
      name: "VAR_TYPE", type: "SECRET", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE,
    });

    const jsonList = JSON.parse(metadata.flowEnvVariables as string) as Array<Record<string, unknown>>;
    expect(jsonList[0]).toMatchObject({ name: "VAR_JSON", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE });

    expect(metadata.graphSecretRefs).toBe("stored-secret-ref-1");

    const steps = snapshot.steps_json as Array<Record<string, unknown>>;
    const toolArgs = steps[0]!.toolArgs as Record<string, unknown>;
    expect(toolArgs.token).toBe(WORKFLOW_DEFINITION_REVISION_MASKED_VALUE);
    expect(toolArgs.apiKey).toEqual(SECRET_REF);
    expect((toolArgs.env as Record<string, unknown>).token).toBe(WORKFLOW_DEFINITION_REVISION_MASKED_VALUE);
    expect(toolArgs.author).toBe("Jane Doe");
    expect(toolArgs.authority).toBe("reviewer");
    expect(toolArgs.webhookSecretRef).toEqual(SECRET_REF);
    expect(steps[0]!.graphSecretRefs).toBe("stored-secret-name");
  });

  it("masks secret flow variable values of every type in both the array and the JSON string form", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Typed secrets",
      steps: [step("s1")],
      legacyMetadata: {
        graphFlowEnvVariables: [
          { name: "NUM", type: "string", value: 4242442, secret: true },
          { name: "OBJ", type: "string", value: { inner: "object-secret-value" }, secret: true },
          { name: "ARR", type: "string", value: ["array-secret-value"], secret: true },
          { name: "PLAIN_NUM", type: "string", value: 7, secret: false },
          { name: "NULL_SECRET", type: "string", value: null, secret: true },
          { name: "EMPTY_SECRET", type: "string", value: "", secret: true },
        ],
        flowEnvVariables: JSON.stringify([
          { name: "NUM_JSON", type: "string", value: 991199, secret: true },
          { name: "OBJ_JSON", type: "string", value: { k: "json-object-secret" }, secret: true },
          { name: "ARR_JSON", type: "string", value: ["json-array-secret"], secret: true },
        ]),
      },
    });

    const [row] = await revisionsFor(created.id);
    const serialized = JSON.stringify(row);
    for (const secret of ["4242442", "object-secret-value", "array-secret-value", "991199", "json-object-secret", "json-array-secret"]) {
      expect(serialized).not.toContain(secret);
    }

    const metadata = row.snapshot.legacy_metadata as Record<string, unknown>;
    const graphVariables = metadata.graphFlowEnvVariables as Array<Record<string, unknown>>;
    expect(graphVariables[0]).toMatchObject({ name: "NUM", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE });
    expect(graphVariables[1]).toMatchObject({ name: "OBJ", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE });
    expect(graphVariables[2]).toMatchObject({ name: "ARR", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE });
    // [rework 1 예외] 비밀이어도 null·undefined·빈 문자열 값은 그대로 둔다(값이 없으므로).
    expect(graphVariables[3]).toMatchObject({ name: "PLAIN_NUM", value: 7 });
    expect(graphVariables[4]).toMatchObject({ name: "NULL_SECRET", value: null });
    expect(graphVariables[5]).toMatchObject({ name: "EMPTY_SECRET", value: "" });

    const jsonList = JSON.parse(metadata.flowEnvVariables as string) as Array<Record<string, unknown>>;
    expect(jsonList[0]).toMatchObject({ name: "NUM_JSON", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE });
    expect(jsonList[1]).toMatchObject({ name: "OBJ_JSON", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE });
    expect(jsonList[2]).toMatchObject({ name: "ARR_JSON", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE });
  });

  it("masks a flow variable container that is neither an array nor a string nor null whole", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Object container",
      steps: [step("s1")],
      legacyMetadata: {
        graphFlowEnvVariables: { name: "X", type: "string", value: "object-container-secret" },
        graphFlowEnv: null,
        graphSecretRefs: "stored-secret-ref-2",
      },
    });

    const [row] = await revisionsFor(created.id);
    expect(JSON.stringify(row)).not.toContain("object-container-secret");
    const metadata = row.snapshot.legacy_metadata as Record<string, unknown>;
    expect(metadata.graphFlowEnvVariables).toBe(WORKFLOW_DEFINITION_REVISION_MASKED_VALUE);
    expect(metadata.graphFlowEnv).toBeNull();
    expect(metadata.graphSecretRefs).toBe("stored-secret-ref-2");
  });

  it("merge gives back the live value in its original type for masked values of every type and a masked whole container", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Merge typed",
      steps: [step("s1")],
      legacyMetadata: {
        graphFlowEnvVariables: [
          { name: "NUM", type: "string", value: 1111, secret: true },
          { name: "OBJ", type: "string", value: { inner: "old-object" }, secret: true },
          { name: "ARR", type: "string", value: ["old-array"], secret: true },
        ],
        flowEnvVariables: JSON.stringify([{ name: "JSON_NUM", type: "string", value: 111, secret: true }]),
        graphFlowEnv: { whole: "old-container" },
      },
    });

    const liveMetadata = {
      graphFlowEnvVariables: [
        { name: "NUM", type: "string", value: 2222, secret: true },
        { name: "OBJ", type: "string", value: { inner: "new-object" }, secret: true },
        { name: "ARR", type: "string", value: ["new-array"], secret: true },
      ],
      flowEnvVariables: JSON.stringify([{ name: "JSON_NUM", type: "string", value: 333, secret: true }]),
      graphFlowEnv: { whole: "new-container" },
    };
    await updateWorkflowDefinition(db, created.id, { legacyMetadata: liveMetadata });

    const rows = await revisionsFor(created.id);
    const createRow = rows.find((row) => row.source === "create")!;
    const live = { legacy_metadata: liveMetadata };

    const result = mergeMaskedWorkflowDefinitionSnapshot(createRow.snapshot, live);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const metadata = result.snapshot.legacy_metadata as Record<string, unknown>;
    const variables = metadata.graphFlowEnvVariables as Array<Record<string, unknown>>;
    expect(variables[0]).toMatchObject({ name: "NUM", value: 2222 });
    expect(variables[0]!.value).toBe(2222);
    expect(variables[1]).toMatchObject({ name: "OBJ", value: { inner: "new-object" } });
    expect(variables[2]).toMatchObject({ name: "ARR", value: ["new-array"] });
    const jsonMerged = JSON.parse(metadata.flowEnvVariables as string) as Array<Record<string, unknown>>;
    expect(jsonMerged[0]).toMatchObject({ name: "JSON_NUM", value: 333 });
    expect(jsonMerged[0]!.value).toBe(333);
    expect(metadata.graphFlowEnv).toEqual({ whole: "new-container" });
  });

  it("masks a flow variable list stored as an unparsable JSON string whole", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Unparsable",
      steps: [step("s1")],
      legacyMetadata: { flowEnvVariables: "not-json{{{unparsable-secret" },
    });

    const [row] = await revisionsFor(created.id);
    expect(JSON.stringify(row)).not.toContain("unparsable-secret");
    const metadata = row.snapshot.legacy_metadata as Record<string, unknown>;
    expect(metadata.flowEnvVariables).toBe(WORKFLOW_DEFINITION_REVISION_MASKED_VALUE);
  });

  it("masks step string values under the wider secret key names, keeps look-alike keys readable, and merges live values back", async () => {
    const companyId = await seedCompanyId();
    const maskedValues: Record<string, string> = {
      access_token: "wide-access-token",
      client_secret: "wide-client-secret",
      secretKey: "wide-secret-key",
      authToken: "wide-auth-token",
      bearer: "wide-bearer",
      pwd: "wide-pwd",
      "X-Api-Key": "wide-x-api-key",
      MY_TOKEN: "wide-my-token",
      OPENAI_API_KEY: "wide-openai-key",
      APIKey: "wide-apikey",
      "API-KEY": "wide-api-key-dash",
      APIKEY: "wide-apikey-upper",
      passPhrase: "wide-passphrase",
      // 앞뒤나 사이에 어떤 공백 문자가 있어도 비밀 이름이다(예전 trim 규칙 유지).
      "token\n": "wide-token-newline",
      "\tpassword\t": "wide-password-tab",
      "api\u00a0key": "wide-apikey-nbsp",
    };
    const liveValues: Record<string, string> = Object.fromEntries(
      Object.entries(maskedValues).map(([key, value]) => [key, `live-${value}`]),
    );
    const secretRefUnderSecretName = {
      type: "secret_ref",
      secretId: "00000000-0000-0000-0000-000000000001",
      version: "latest",
    };
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Wide step mask",
      steps: [step("s1", {
        toolArgs: {
          ...maskedValues,
          // 빈 문자열은 가리지 않는다(흐름 변수와 같은 예외).
          emptyToken: "",
          // 비밀형 키 아래 객체는 가리지 않고 순회한다.
          bearerToken: secretRefUnderSecretName,
          // 겉모습만 비슷한 이름은 그대로 읽힌다.
          tokenCount: 3,
          maxTokens: 4096,
          secretRef: "stored-secret-ref-wide",
          graphSecretRefs: "stored-graph-refs-wide",
          passwordPolicy: "min-length",
          authority: "reviewer",
          author: "Jane Doe",
          apiKeyId: "key-id-wide",
        },
      })],
    });

    const [row] = await revisionsFor(created.id);
    const serialized = JSON.stringify(row);
    for (const secret of Object.values(maskedValues)) {
      expect(serialized).not.toContain(secret);
    }

    const steps = row.snapshot.steps_json as Array<Record<string, unknown>>;
    const toolArgs = steps[0]!.toolArgs as Record<string, unknown>;
    for (const key of Object.keys(maskedValues)) {
      expect(toolArgs[key]).toBe(WORKFLOW_DEFINITION_REVISION_MASKED_VALUE);
    }
    expect(toolArgs.emptyToken).toBe("");
    expect(toolArgs.bearerToken).toEqual(secretRefUnderSecretName);
    expect(toolArgs.tokenCount).toBe(3);
    expect(toolArgs.maxTokens).toBe(4096);
    expect(toolArgs.secretRef).toBe("stored-secret-ref-wide");
    expect(toolArgs.graphSecretRefs).toBe("stored-graph-refs-wide");
    expect(toolArgs.passwordPolicy).toBe("min-length");
    expect(toolArgs.authority).toBe("reviewer");
    expect(toolArgs.author).toBe("Jane Doe");
    expect(toolArgs.apiKeyId).toBe("key-id-wide");

    // 복원: 마스킹된 자리에 같은 경로의 live 값이 있으면 그 값으로 돌아온다.
    const liveSteps = [step("s1", {
      toolArgs: {
        ...liveValues,
        emptyToken: "",
        bearerToken: secretRefUnderSecretName,
        tokenCount: 3,
        maxTokens: 4096,
        secretRef: "stored-secret-ref-wide",
        graphSecretRefs: "stored-graph-refs-wide",
        passwordPolicy: "min-length",
        authority: "reviewer",
        author: "Jane Doe",
        apiKeyId: "key-id-wide",
      },
    })];
    const result = mergeMaskedWorkflowDefinitionSnapshot(row.snapshot, { steps_json: liveSteps });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const mergedArgs =
      (result.snapshot.steps_json as Array<Record<string, unknown>>)[0]!.toolArgs as Record<string, unknown>;
    for (const [key, value] of Object.entries(liveValues)) {
      expect(mergedArgs[key]).toBe(value);
    }
    expect(mergedArgs.emptyToken).toBe("");
    expect(mergedArgs.bearerToken).toEqual(secretRefUnderSecretName);
    expect(mergedArgs.tokenCount).toBe(3);
    expect(mergedArgs.apiKeyId).toBe("key-id-wide");
  });

  it("keeps a flow variable JSON string without masked entries byte for byte, in the row and after the merge", async () => {
    const companyId = await seedCompanyId();
    const pretty = JSON.stringify(
      [
        { name: "PRETTY_A", type: "string", value: "pretty-a", secret: false },
        { name: "PRETTY_B", type: "string", value: "pretty-b", secret: false },
      ],
      null,
      2,
    );
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Pretty flow string",
      steps: [step("s1")],
      legacyMetadata: { graphFlowEnv: pretty },
    });

    const [row] = await revisionsFor(created.id);
    const metadata = row.snapshot.legacy_metadata as Record<string, unknown>;
    expect(metadata.graphFlowEnv).toBe(pretty);

    const live = {
      legacy_metadata: { graphFlowEnv: JSON.stringify([{ name: "OTHER", type: "string", value: "x", secret: false }]) },
    };
    const result = mergeMaskedWorkflowDefinitionSnapshot(row.snapshot, live);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.snapshot.legacy_metadata as Record<string, unknown>).graphFlowEnv).toBe(pretty);

    // 하나라도 가려지면 오늘처럼 컴팩트 JSON 으로 저장되고 비밀값은 어디에도 없다.
    const prettyWithSecret = JSON.stringify(
      [
        { name: "SECRET_A", type: "string", value: "pretty-secret-a", secret: true },
        { name: "PRETTY_B", type: "string", value: "pretty-b", secret: false },
      ],
      null,
      2,
    );
    const createdMasked = await createWorkflowDefinition(db, {
      companyId,
      name: "Pretty flow string masked",
      steps: [step("s1")],
      legacyMetadata: { graphFlowEnv: prettyWithSecret },
    });

    const [maskedRow] = await revisionsFor(createdMasked.id);
    expect(JSON.stringify(maskedRow)).not.toContain("pretty-secret-a");
    const maskedMetadata = maskedRow.snapshot.legacy_metadata as Record<string, unknown>;
    const compact = JSON.parse(maskedMetadata.graphFlowEnv as string) as Array<Record<string, unknown>>;
    expect(compact[0]).toMatchObject({
      name: "SECRET_A", value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE,
    });
    expect(compact[1]).toMatchObject({ name: "PRETTY_B", value: "pretty-b" });
  });
});

describe("masked snapshot merge (pure functions)", () => {
  const SENTINEL = WORKFLOW_DEFINITION_REVISION_MASKED_VALUE;

  it("returns the live value for a masked flow variable with the same name", () => {
    const masked = {
      legacy_metadata: {
        graphFlowEnvVariables: [
          { name: "API_KEY", type: "secret", value: SENTINEL, secret: true },
          { name: "PLAIN", type: "string", value: "plain-value", secret: false },
        ],
      },
    };
    const live = {
      legacy_metadata: {
        flowEnvVariables: [
          { name: "API_KEY", type: "secret", value: "live-token", secret: true },
        ],
      },
    };

    const result = mergeMaskedWorkflowDefinitionSnapshot(masked, live);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const metadata = result.snapshot.legacy_metadata as Record<string, unknown>;
    const variables = metadata.graphFlowEnvVariables as Array<Record<string, unknown>>;
    expect(variables[0]).toMatchObject({ name: "API_KEY", value: "live-token" });
    expect(variables[1]).toMatchObject({ name: "PLAIN", value: "plain-value" });
  });

  it("merges masked flow variables stored as a JSON string", () => {
    const masked = {
      legacy_metadata: {
        graphFlowEnv: JSON.stringify([{ name: "K", type: "secret", value: SENTINEL, secret: true }]),
      },
    };
    const live = {
      legacy_metadata: {
        graphFlowEnv: JSON.stringify([{ name: "K", type: "secret", value: "live-json", secret: true }]),
      },
    };

    const result = mergeMaskedWorkflowDefinitionSnapshot(masked, live);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const metadata = result.snapshot.legacy_metadata as Record<string, unknown>;
    const merged = JSON.parse(metadata.graphFlowEnv as string) as Array<Record<string, unknown>>;
    expect(merged[0]).toMatchObject({ name: "K", value: "live-json" });
  });

  it("takes the live list whole when the masked list is a masked whole string", () => {
    const masked = { legacy_metadata: { flowEnvVariables: SENTINEL } };
    const live = { legacy_metadata: { flowEnvVariables: [{ name: "K", value: "live" }] } };

    const result = mergeMaskedWorkflowDefinitionSnapshot(masked, live);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const metadata = result.snapshot.legacy_metadata as Record<string, unknown>;
    expect(metadata.flowEnvVariables).toEqual([{ name: "K", value: "live" }]);
  });

  it("returns the live value for a masked step value with the same step id and path", () => {
    const masked = {
      steps_json: [
        { id: "s1", toolArgs: { token: SENTINEL, env: { apiKey: SENTINEL } } },
      ],
    };
    const live = {
      steps_json: [
        { id: "s1", toolArgs: { token: "live-token", env: { apiKey: "live-key" } } },
      ],
    };

    const result = mergeMaskedWorkflowDefinitionSnapshot(masked, live);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const steps = result.snapshot.steps_json as Array<Record<string, unknown>>;
    const toolArgs = steps[0]!.toolArgs as Record<string, unknown>;
    expect(toolArgs.token).toBe("live-token");
    expect((toolArgs.env as Record<string, unknown>).apiKey).toBe("live-key");
  });

  it("refuses and names the field, without its value, when no live value exists", () => {
    const masked = {
      legacy_metadata: {
        flowEnvVariables: [{ name: "GONE_KEY", type: "secret", value: SENTINEL, secret: true }],
      },
      steps_json: [
        { id: "s1", toolArgs: { token: SENTINEL } },
        { id: "s2", toolArgs: { token: SENTINEL } },
      ],
    };
    const live = {
      legacy_metadata: {
        flowEnvVariables: [{ name: "OTHER", type: "string", value: "x", secret: false }],
      },
      steps_json: [{ id: "s1", toolArgs: { token: "live-token" } }],
    };

    const result = mergeMaskedWorkflowDefinitionSnapshot(masked, live);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missingFields).toEqual([
      'legacy_metadata.flowEnvVariables[name="GONE_KEY"]',
      'steps_json[id="s2"].toolArgs.token',
    ]);
    for (const field of result.missingFields) {
      expect(field).not.toContain(SENTINEL);
      expect(field).not.toContain("live-token");
    }
  });

  it("refuses a masked whole flow list when the live snapshot has no value for it", () => {
    const masked = { legacy_metadata: { flowEnvVariables: SENTINEL } };
    const live = { legacy_metadata: {} };

    const result = mergeMaskedWorkflowDefinitionSnapshot(masked, live);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missingFields).toEqual(["legacy_metadata.flowEnvVariables"]);
  });
});

describe("snapshot diff (pure functions)", () => {
  it("changed keys ignore key order", () => {
    const before = {
      name: "N",
      steps_json: [{ id: "s1", name: "A", dependencies: [], toolArgs: { a: 1, b: { x: 1, y: 2 } } }],
      legacy_metadata: { graphFlowEnvVariables: [{ name: "K", value: "v" }] },
    };
    const after = {
      legacy_metadata: { graphFlowEnvVariables: [{ value: "v", name: "K" }] },
      steps_json: [{ toolArgs: { b: { y: 2, x: 1 }, a: 1 }, dependencies: [], name: "A", id: "s1" }],
      name: "N",
    };
    expect(computeWorkflowDefinitionSnapshotChangedKeys(before, after)).toEqual([]);
    expect(computeWorkflowDefinitionSnapshotChangedKeys(before, { ...after, name: "N2" })).toEqual(["name"]);
    expect(
      computeWorkflowDefinitionSnapshotChangedKeys(before, {
        ...after,
        legacy_metadata: { graphFlowEnvVariables: [{ name: "K", value: "changed" }] },
      }),
    ).toEqual(["legacy_metadata"]);
  });
});
