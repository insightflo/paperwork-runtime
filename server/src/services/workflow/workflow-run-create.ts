import { eq } from "drizzle-orm";
import { workflowDefinitions, workflowRuns, type Db } from "@paperclipai/db";
import {
  captureExecutionDefinition,
  EXECUTION_DEFINITION_CREATION_MARKER_VERSION,
} from "./execution-definition.js";
import type { CreateWorkflowRunInput } from "./types.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { checkMissionRevisionSteps } from "../missions/mission-revision-guard.js";

export const WORKFLOW_RUN_INPUT_CONTRACT_METADATA_KEY = "workflowRunInputContract";
export const LEGACY_WORKFLOW_RUN_INPUT_CONTRACT_METADATA_KEY = "inputContract";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** New runs use the server-owned key; legacy runs only had the colliding injected key. */
export function workflowRunInputContractMetadata(metadata: unknown): unknown {
  return workflowRunInputContractMetadataProvenance(metadata).value;
}

export type WorkflowRunInputContractProvenance = "server_owned" | "legacy_injected" | "unproven" | "absent";

/**
 * Distinguishes a launch-time server injection from user-controlled metadata. New runs use
 * workflowRunInputContract; pre-repair runs prove the legacy colliding key through the
 * server-owned executionDefinitionVersion creation marker. Anything else is display data only.
 */
export function workflowRunInputContractMetadataProvenance(metadata: unknown): {
  value: unknown; provenance: WorkflowRunInputContractProvenance;
} {
  if (!isRecord(metadata)) return { value: undefined, provenance: "absent" };
  if (Object.prototype.hasOwnProperty.call(metadata, WORKFLOW_RUN_INPUT_CONTRACT_METADATA_KEY)) {
    return { value: metadata[WORKFLOW_RUN_INPUT_CONTRACT_METADATA_KEY], provenance: "server_owned" };
  }
  if (Object.prototype.hasOwnProperty.call(metadata, LEGACY_WORKFLOW_RUN_INPUT_CONTRACT_METADATA_KEY)) {
    return {
      value: metadata[LEGACY_WORKFLOW_RUN_INPUT_CONTRACT_METADATA_KEY],
      provenance: metadata.executionDefinitionVersion === EXECUTION_DEFINITION_CREATION_MARKER_VERSION
        ? "legacy_injected" : "unproven",
    };
  }
  return { value: undefined, provenance: "absent" };
}


function freezeWorkflowRunInputContract(runInputs: unknown): unknown[] {
  if (!Array.isArray(runInputs)) return [];
  return runInputs.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const { placeholder: _placeholder, ...frozen } = entry as Record<string, unknown>;
    return frozen;
  });
}

/**
 * [파일 목적] Task5a1 원자적 workflow run 생성. run INSERT 와 실행정의 스냅샷 캡처를
 *   하나의 트랜잭션으로 묶는다. 캡처 실패 시 두 row 모두 롤백된다 — snapshot 없는 새 run 은
 *   존재할 수 없다. 기존 store.createWorkflowRun 의 insert 필드/기본값을 그대로 복사한다.
 * [수정시 주의] metadata.executionDefinitionVersion 은 예약 마커다. caller metadata 를
 *   spread 한 뒤 마지막에 설정하므로 caller 가 덮어쓸 수 없다.
 */

export async function createWorkflowRunWithDefinition(
  db: Db,
  input: CreateWorkflowRunInput,
  reservedId?: string,
): Promise<typeof workflowRuns.$inferSelect> {
  const id = reservedId ?? crypto.randomUUID();
  const now = new Date();
  return await db.transaction(async (tx) => {
    const [definition] = await tx.select({ runInputs: workflowDefinitions.runInputs }).from(workflowDefinitions)
      .where(eq(workflowDefinitions.id, input.workflowId)).limit(1);
    const [row] = await tx.insert(workflowRuns).values({
      id,
      workflowId: input.workflowId,
      companyId: input.companyId,
      missionId: input.missionId ?? null,
      status: "pending",
      triggeredBy: input.triggeredBy,
      triggerSource: input.triggerSource ?? null,
      runDate: input.runDate ?? null,
      runNumber: input.runNumber ?? null,
      runLabel: input.runLabel ?? null,
      parentIssueId: input.parentIssueId ?? null,
      parentRunId: input.parentRunId ?? null,
      parentStepRunId: input.parentStepRunId ?? null,
      rootRunId: input.rootRunId ?? null,
      scheduledSlotId: input.scheduledSlotId ?? null,
      metadata: {
        ...(input.metadata ?? {}),
        [WORKFLOW_RUN_INPUT_CONTRACT_METADATA_KEY]: freezeWorkflowRunInputContract(definition?.runInputs),
        executionDefinitionVersion: EXECUTION_DEFINITION_CREATION_MARKER_VERSION,
      },
      createdAt: now,
    }).returning();
    if (!row) throw new Error("Workflow run insert returned no row");
    await captureExecutionDefinition(tx, row.id);
    if (input.missionId) {
      const definition = await loadExecutionDefinition(tx, row.id, { requireHistorical: true });
      await checkMissionRevisionSteps(tx as unknown as Db, { ...input, steps: definition.steps });
    }
    return row;
  });
}
