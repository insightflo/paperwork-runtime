// server/src/services/workflow/definition-revisions.ts
//
// [파일 목적] 워크플로 정의 개정 이력(S7-1 stage B1). 스냅싯 구성(설계 §4 컬럼), 흐름 변수·
//   단계 값 비밀 마스킹(결정 5), 복원용 마스킹값 병합(순수 함수), 키 순서를 무시하는 diff,
//   같은 트랜잭션 기록, 회사 스코프 list/get 을 담는다. restore 실행부는 stage C1 의
//   definition-revision-restore.ts, archive 는 workflow-definition-delete-guard.ts 가 담당한다.
// [비밀 마스킹 규칙(결정 5)] legacy_metadata 의 흐름 변수(graphFlowEnvVariables/graphFlowEnv/
//   flowEnvVariables)는 secret===true || secret==="true" || type(대소문자 무시)==="secret" 일 때
//   value 만 가린다. 값의 타입은 문자열이 아니어도 가린다(rework 1 — 숫자·불린·객체·배열).
//   예외는 null·undefined·빈 문자열뿐(값이 없으므로). 배열이든 JSON 문자열이든 같은 규칙을
//   적용하고, 세 이름 아래의 컨테이너가 배열도 문자열도 null 도 아니면(예: 객체 하나) 그
//   컨테이너 전체를 가린다(fail-closed). JSON 문자열은 가려진 항목이 하나도 없으면 원문을
//   바이트 그대로 저장하고(stage M), 하나라도 가려지면 오늘처럼 컴팩트 JSON 로 저장한다.
//   steps_json 은 리터럴 문자열 값이고 소유 키가 비밀 키 이름일 때만 가리는데(stage M 확장),
//   키를 `_`, `-`, 공백, camel 경계의 단어로 나눠 (1) 구분자 없이 합친 전체 이름이 기존 여섯
//   표기+passphrase/xapikey/accesstoken/clientsecret/secretkey 에 일치하거나 (2) 마지막 단어가
//   token/secret/password/passwd/pwd/passphrase/bearer/authorization 이거나 (3) 마지막 두 단어가
//   api key/secret key/private key/access key 면 비밀 이름이다. 빈 문자열 값은 가리지 않는다
//   (흐름 변수와 같은 예외). 저장된 비밀 참조(secret_ref 결합 객체, graphSecretRefs)와
//   author/authority, tokenCount, apiKeyId 같은 유사 이름은 그대로 둔다. 범용 sanitizeRecord 는
//   키 이름 정규식으로 흐름 변수의 value 를 내버려두고 graphSecretRefs 를 가리므로 이 표에는
//   쓰지 않는다.

import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { workflowDefinitionRevisions, workflowDefinitions } from "@paperwork/db";

/** [결정 5] 마스킹된 값의 자리표시자. 마스킹된 값 자체가 아니라 위치·이름으로 복원을 찾는다. */
export const WORKFLOW_DEFINITION_REVISION_MASKED_VALUE = "__paperwork:workflow-revision-masked__";

/** [결정 5] 흐름 변수를 읽는 UI 가 읽는 세 이름. 배열 또는 배열을 담은 JSON 문자열. */
const FLOW_ENV_VARIABLE_METADATA_KEYS = ["graphFlowEnvVariables", "graphFlowEnv", "flowEnvVariables"] as const;

/**
 * [결정 5, stage M] steps 안에서 리터럴 문자열 값의 소유 키가 비밀 이름인지 판정한다.
 * 키를 `_`, `-`, 공백, camel 경계의 단어로 나눈다(대문자 연속 뒤 대문자+소문자 시작은 새
 * 단어: OPENAI_API_KEY → openai/api/key, APIKey → api/key). 다음 중 하나면 비밀 이름이다.
 * (1) 단어를 구분자 없이 소문자로 합친 전체 이름이 아래 집합에 정확히 일치한다 — 기존에
 *     가리던 여섯 표기에 passphrase/xapikey/accesstoken/clientsecret/secretkey 를 더해
 *     apikey, API-KEY, passPhrase 같은 어떤 표기든 일치시킨다.
 * (2) 마지막 단어가 token/secret/password/passwd/pwd/passphrase/bearer/authorization.
 * (3) 마지막 두 단어가 api key/secret key/private key/access key.
 * tokenCount, maxTokens, secretRef, graphSecretRefs, passwordPolicy, authority, author,
 * apiKeyId 처럼 해당 단어를 다른 자리에만 쓰는 키는 가리지 않는다.
 */
const STEP_SECRET_WHOLE_KEY_NAMES = new Set([
  "token",
  "password",
  "passwd",
  "secret",
  "apikey",
  "authorization",
  "passphrase",
  "xapikey",
  "accesstoken",
  "clientsecret",
  "secretkey",
]);

/** [stage M 규칙 (2)] 마지막 단어가 이 집합에 있으면 비밀 이름이다. */
const STEP_SECRET_LAST_WORDS = new Set([
  "token",
  "secret",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "bearer",
  "authorization",
]);

/** [stage M 규칙 (3)] 마지막 두 단어가 이 집합에 있으면 비밀 이름이다. */
const STEP_SECRET_LAST_TWO_WORDS = new Set(["api key", "secret key", "private key", "access key"]);

/** 개정을 남기지 않는 생성된 정의(불변 계약): PAQO 물화 정의와 quality 고정 정의. */
const NON_RECORDED_SOURCE_KINDS = new Set(["paqo", "quality"]);

export type WorkflowDefinitionRow = typeof workflowDefinitions.$inferSelect;
export type WorkflowDefinitionRevisionRow = typeof workflowDefinitionRevisions.$inferSelect;

/** [결정 9] 행위자는 update 패치와 별개의 선택 인자. 비어 있으면 둘 다 null. */
export type WorkflowDefinitionRevisionActor = {
  agentId?: string | null;
  userId?: string | null;
};

/** 마스킹되지 않은/된 스냅싯의 공통 모양. 키는 설계 §4 의 컬럼 이름(snake_case). */
export type WorkflowDefinitionSnapshot = Record<string, unknown>;

export function isWorkflowDefinitionRevisionRecordable(
  sourceKind: string | null | undefined,
): boolean {
  return !NON_RECORDED_SOURCE_KINDS.has(sourceKind ?? "");
}

/** 설계 §4 스냅싯 컬럼. 부기(last_scheduled_run_at 등)·감사(createdAt/updatedAt/By)·파생값은 제외. */
export function buildWorkflowDefinitionSnapshot(row: WorkflowDefinitionRow): WorkflowDefinitionSnapshot {
  return {
    name: row.name,
    description: row.description,
    status: row.status,
    steps_json: row.stepsJson,
    schedule: row.schedule,
    timezone: row.timezone,
    deadline_time: row.deadlineTime,
    timeout_minutes: row.timeoutMinutes,
    max_daily_runs: row.maxDailyRuns,
    max_concurrent_runs: row.maxConcurrentRuns,
    trigger_labels: row.triggerLabels,
    label_ids: row.labelIds,
    project_id: row.projectId,
    goal_id: row.goalId,
    mission_id: row.missionId,
    create_parent_issue_policy: row.createParentIssuePolicy,
    execution_mode: row.executionMode,
    dynamic_plan_bootstrap_only: row.dynamicPlanBootstrapOnly,
    run_inputs: row.runInputs,
    source: row.source,
    source_kind: row.sourceKind,
    legacy_metadata: row.legacyMetadata,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMaskedFlowVariable(entry: Record<string, unknown>): boolean {
  if (entry.secret === true || entry.secret === "true") return true;
  return typeof entry.type === "string" && entry.type.trim().toLowerCase() === "secret";
}

/** [rework 1] 가릴 값인가 — null·undefined·빈 문자열은 값이 없으므로 예외다. 타입은 묻지 않는다. */
function isMaskableFlowVariableValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}

/** [stage M] 키를 단어로 나눈다: `_`, `-`, 모든 공백 문자(탭·줄바꿈 포함), camel 경계. 빈 조각은 버린다. */
function splitStepKeyIntoWords(key: string): string[] {
  const isUpper = (ch: string | undefined) => ch !== undefined && ch >= "A" && ch <= "Z";
  const isLower = (ch: string | undefined) => ch !== undefined && ch >= "a" && ch <= "z";
  const words: string[] = [];
  let word = "";
  const pushWord = () => {
    if (word !== "") {
      words.push(word);
      word = "";
    }
  };
  for (let index = 0; index < key.length; index++) {
    const ch = key[index]!;
    if (ch === "_" || ch === "-" || /\s/.test(ch)) {
      pushWord();
      continue;
    }
    // 소문자→대문자 경계, 그리고 대문자 연속(약어) 뒤 대문자+소문자로 시작하는 단어 경계.
    if (
      word !== "" &&
      isUpper(ch) &&
      (isLower(key[index - 1]) || (isUpper(key[index - 1]) && isLower(key[index + 1])))
    ) {
      pushWord();
    }
    word += ch;
  }
  pushWord();
  return words;
}

function isStepSecretValueKey(key: string): boolean {
  const words = splitStepKeyIntoWords(key);
  if (words.length === 0) return false;
  if (STEP_SECRET_WHOLE_KEY_NAMES.has(words.join("").toLowerCase())) return true;
  const last = words[words.length - 1]!.toLowerCase();
  if (STEP_SECRET_LAST_WORDS.has(last)) return true;
  if (words.length >= 2 && STEP_SECRET_LAST_TWO_WORDS.has(`${words[words.length - 2]!.toLowerCase()} ${last}`)) {
    return true;
  }
  return false;
}

function maskFlowEnvVariableEntries(entries: unknown[]): { entries: unknown[]; maskedAny: boolean } {
  let maskedAny = false;
  const maskedEntries = entries.map((entry) => {
    if (isPlainRecord(entry) && isMaskedFlowVariable(entry) && isMaskableFlowVariableValue(entry.value)) {
      maskedAny = true;
      return { ...entry, value: WORKFLOW_DEFINITION_REVISION_MASKED_VALUE };
    }
    return entry;
  });
  return { entries: maskedEntries, maskedAny };
}

/**
 * 흐름 변수 컨테이너(배열, 배열을 담은 JSON 문자열)를 마스킹한다. 배열로 파싱되지 않는 문자열과
 * 배열·문자열·null 이 아닌 컨테이너(예: 객체 하나)는 값 전체를 가린다(fail-closed, rework 1).
 */
function maskFlowEnvVariableValue(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return value;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        // [stage M] 가려진 항목이 하나도 없으면 원문 문자열을 바이트 그대로 저장한다.
        const result = maskFlowEnvVariableEntries(parsed);
        return result.maskedAny ? JSON.stringify(result.entries) : value;
      }
    } catch {
      // 파싱 실패 — 아래에서 전체를 가린다.
    }
    // 배열로 파싱되지 않는 문자열(또는 파싱 불가)은 값 전체를 가린다(fail-closed).
    return WORKFLOW_DEFINITION_REVISION_MASKED_VALUE;
  }
  if (Array.isArray(value)) return maskFlowEnvVariableEntries(value).entries;
  if (value === null) return value;
  // 배열도 문자열도 null 도 아닌 컨테이너(예: 객체 하나)는 파싱 불가 문자열과 같이 전체를 가린다.
  return WORKFLOW_DEFINITION_REVISION_MASKED_VALUE;
}

/** steps 안의 리터럴 비밀값 마스킹 — 소유 키가 비밀 키 이름인 문자열만 가린다. 빈 문자열은 가리지 않는다. */
function maskStepValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => maskStepValue(item));
  if (isPlainRecord(value)) {
    const masked: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      masked[key] = typeof nested === "string" && nested !== "" && isStepSecretValueKey(key)
        ? WORKFLOW_DEFINITION_REVISION_MASKED_VALUE
        : maskStepValue(nested);
    }
    return masked;
  }
  return value;
}

/** 스냅싯에 비밀 마스킹(결정 5)을 적용한 사본을 만든다. 입력은 변형하지 않는다. */
export function maskWorkflowDefinitionSnapshot(
  snapshot: WorkflowDefinitionSnapshot,
): WorkflowDefinitionSnapshot {
  const masked: WorkflowDefinitionSnapshot = {};
  for (const [key, value] of Object.entries(snapshot)) {
    if (key === "legacy_metadata" && isPlainRecord(value)) {
      const maskedMetadata: Record<string, unknown> = {};
      for (const [metadataKey, metadataValue] of Object.entries(value)) {
        maskedMetadata[metadataKey] = (FLOW_ENV_VARIABLE_METADATA_KEYS as readonly string[]).includes(metadataKey)
          ? maskFlowEnvVariableValue(metadataValue)
          : metadataValue;
      }
      masked.legacy_metadata = maskedMetadata;
    } else if (key === "steps_json" && Array.isArray(value)) {
      masked.steps_json = value.map((step) => (isPlainRecord(step) ? maskStepValue(step) : step));
    } else {
      masked[key] = value;
    }
  }
  return masked;
}

/** 객체 키 순서를 무시하는 깊은 동등 비교. 배열 순서는 의미 있으므로 유지한다. */
function snapshotValuesEqualUnordered(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, index) => snapshotValuesEqualUnordered(item, b[index]));
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!snapshotValuesEqualUnordered(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

/** 마스킹되지 않은 스냅싯 사이의 변경 키(정렬). 키 순서 차이만으로는 변경으로 보지 않는다. */
export function computeWorkflowDefinitionSnapshotChangedKeys(
  before: WorkflowDefinitionSnapshot,
  after: WorkflowDefinitionSnapshot,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (!snapshotValuesEqualUnordered(before[key], after[key])) changed.push(key);
  }
  return changed.sort();
}

function readArrayLike(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** live 의 세 흐름 변수 이름 중 같은 name 을 가진 변수의 value. 세 키를 고정 순서로 찾는다. */
function findLiveFlowVariableValue(
  liveMetadata: Record<string, unknown> | null,
  name: string,
): unknown {
  if (!liveMetadata) return undefined;
  for (const key of FLOW_ENV_VARIABLE_METADATA_KEYS) {
    const raw = liveMetadata[key];
    if (raw === undefined) continue;
    for (const entry of readArrayLike(raw)) {
      if (isPlainRecord(entry) && entry.name === name) return entry.value;
    }
  }
  return undefined;
}

function findLiveStep(liveSteps: unknown[], stepId: string): Record<string, unknown> | null {
  for (const step of liveSteps) {
    if (isPlainRecord(step) && step.id === stepId) return step;
  }
  return null;
}

function flowVariableFieldName(metadataKey: string, name: string | null): string {
  return name === null
    ? `legacy_metadata.${metadataKey}`
    : `legacy_metadata.${metadataKey}[name="${name}"]`;
}

function mergeFlowEnvVariableEntries(
  metadataKey: string,
  entries: unknown[],
  liveMetadata: Record<string, unknown> | null,
  missingFields: string[],
): { entries: unknown[]; changed: boolean } {
  let changed = false;
  const merged = entries.map((entry) => {
    if (!isPlainRecord(entry) || entry.value !== WORKFLOW_DEFINITION_REVISION_MASKED_VALUE) return entry;
    const name = typeof entry.name === "string" ? entry.name : null;
    const liveValue = name === null ? undefined : findLiveFlowVariableValue(liveMetadata, name);
    if (liveValue === undefined) {
      missingFields.push(flowVariableFieldName(metadataKey, name));
      return entry;
    }
    changed = true;
    return { ...entry, value: liveValue };
  });
  return { entries: merged, changed };
}

function mergeFlowEnvVariableValue(
  metadataKey: string,
  maskedValue: unknown,
  liveMetadata: Record<string, unknown> | null,
  missingFields: string[],
): unknown {
  // 전체가 마스킹된 값(파싱 불가 문자열): 같은 metadata 키의 live 값을 통째로 취한다.
  if (maskedValue === WORKFLOW_DEFINITION_REVISION_MASKED_VALUE) {
    const liveWhole = liveMetadata?.[metadataKey];
    if (liveWhole === undefined) {
      missingFields.push(`legacy_metadata.${metadataKey}`);
      return maskedValue;
    }
    return liveWhole;
  }
  if (typeof maskedValue === "string") {
    const trimmed = maskedValue.trim();
    if (!trimmed) return maskedValue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        const result = mergeFlowEnvVariableEntries(metadataKey, parsed, liveMetadata, missingFields);
        return result.changed ? JSON.stringify(result.entries) : maskedValue;
      }
    } catch {
      // 마스킹이 만든 값이 아니면 그대로 둔다.
    }
    return maskedValue;
  }
  if (Array.isArray(maskedValue)) {
    return mergeFlowEnvVariableEntries(metadataKey, maskedValue, liveMetadata, missingFields).entries;
  }
  return maskedValue;
}

/** 마스킹된 step 값을 같은 step id 와 정확한 경로의 live 값으로 바꾼다. 없으면 필드만 이름지어 거절 목록에 넣는다. */
function mergeStepValue(
  value: unknown,
  liveValue: unknown,
  path: string,
  stepId: string,
  missingFields: string[],
): unknown {
  if (value === WORKFLOW_DEFINITION_REVISION_MASKED_VALUE) {
    if (liveValue === undefined) {
      missingFields.push(`steps_json[id="${stepId}"].${path}`);
      return value;
    }
    return liveValue;
  }
  if (Array.isArray(value)) {
    const liveArray = Array.isArray(liveValue) ? liveValue : [];
    return value.map((item, index) =>
      mergeStepValue(item, liveArray[index], `${path}[${index}]`, stepId, missingFields),
    );
  }
  if (isPlainRecord(value)) {
    const liveRecord = isPlainRecord(liveValue) ? liveValue : {};
    const merged: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      const nextPath = path ? `${path}.${key}` : key;
      merged[key] = mergeStepValue(nested, liveRecord[key], nextPath, stepId, missingFields);
    }
    return merged;
  }
  return value;
}

export type WorkflowDefinitionSnapshotMergeResult =
  | { ok: true; snapshot: WorkflowDefinitionSnapshot }
  | { ok: false; missingFields: string[] };

/**
 * [결정 5, 복원용 순수 함수] 마스킹 스냅싯의 가려진 값을 live 스냅싯의 값으로 바꾼다.
 * 흐름 변수는 같은 name, 단계 값은 같은 step id 와 정확한 경로로 찾는다. live 에 값이 없으면
 * 거절하고 필드(이름/경로)만 이름지어 돌려준다 — 값은 절대 포함하지 않는다.
 */
export function mergeMaskedWorkflowDefinitionSnapshot(
  masked: WorkflowDefinitionSnapshot,
  live: WorkflowDefinitionSnapshot,
): WorkflowDefinitionSnapshotMergeResult {
  const missingFields: string[] = [];
  const merged: WorkflowDefinitionSnapshot = { ...masked };

  const maskedMetadata = isPlainRecord(masked.legacy_metadata) ? masked.legacy_metadata : null;
  if (maskedMetadata) {
    const liveMetadata = isPlainRecord(live.legacy_metadata) ? live.legacy_metadata : null;
    const mergedMetadata: Record<string, unknown> = { ...maskedMetadata };
    for (const metadataKey of FLOW_ENV_VARIABLE_METADATA_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(mergedMetadata, metadataKey)) continue;
      mergedMetadata[metadataKey] = mergeFlowEnvVariableValue(
        metadataKey,
        mergedMetadata[metadataKey],
        liveMetadata,
        missingFields,
      );
    }
    merged.legacy_metadata = mergedMetadata;
  }

  if (Array.isArray(masked.steps_json)) {
    const liveSteps = Array.isArray(live.steps_json) ? live.steps_json : [];
    merged.steps_json = masked.steps_json.map((step) => {
      if (!isPlainRecord(step)) return step;
      const stepId = typeof step.id === "string" ? step.id : "";
      const liveStep = stepId ? findLiveStep(liveSteps, stepId) : null;
      return mergeStepValue(step, liveStep, "", stepId, missingFields);
    });
  }

  return missingFields.length === 0
    ? { ok: true, snapshot: merged }
    : { ok: false, missingFields };
}

async function selectHighestRevisionNumber(db: Db, workflowDefinitionId: string): Promise<number> {
  const [row] = await db
    .select({ highest: sql<number>`coalesce(max(${workflowDefinitionRevisions.number}), 0)::int` })
    .from(workflowDefinitionRevisions)
    .where(eq(workflowDefinitionRevisions.workflowDefinitionId, workflowDefinitionId));
  return row?.highest ?? 0;
}

/**
 * [결정 1·2·7] 정의 변경과 같은 트랜잭션에서(호출자가 행 잠금을 쥔 상태) 개정을 기록한다.
 * 변경 키는 마스킹되지 않은 값으로 계산하고, 스냅싯은 마스킹해 저장한다. 첫 유효 편집이고
 * 개정이 없으면 편집 전 상태를 빈 행위자의 baseline 으로 먼저 남긴다. number 는 최고값+1.
 * "baseline" source 는 이 함수 내부에서만 만들어진다.
 */
export async function recordWorkflowDefinitionRevision(
  db: Db,
  input: {
    source: "create" | "update" | "archive" | "restore";
    beforeRow: WorkflowDefinitionRow | null;
    afterRow: WorkflowDefinitionRow;
    actor?: WorkflowDefinitionRevisionActor;
    /** [S7-1 stage C1] source=restore 행의 복원 근거 리비전 id. restore 경로 외에는 설정하지 않는다. */
    restoredFromRevisionId?: string;
  },
): Promise<void> {
  const { source, beforeRow, afterRow, actor } = input;
  if (!isWorkflowDefinitionRevisionRecordable(afterRow.sourceKind)) return;

  const afterSnapshot = buildWorkflowDefinitionSnapshot(afterRow);
  let changedKeys: string[];
  let beforeSnapshot: WorkflowDefinitionSnapshot | null = null;
  if (beforeRow) {
    beforeSnapshot = buildWorkflowDefinitionSnapshot(beforeRow);
    changedKeys = computeWorkflowDefinitionSnapshotChangedKeys(beforeSnapshot, afterSnapshot);
    if (changedKeys.length === 0) return;
  } else {
    // 생성: 모든 스냅싯 키가 새로 생겼다.
    changedKeys = Object.keys(afterSnapshot).sort();
  }

  const highest = await selectHighestRevisionNumber(db, afterRow.id);
  const needsBaseline = beforeRow !== null && highest === 0;
  if (needsBaseline && beforeSnapshot) {
    await db.insert(workflowDefinitionRevisions).values({
      companyId: afterRow.companyId,
      workflowDefinitionId: afterRow.id,
      number: highest + 1,
      source: "baseline",
      changedKeys: [],
      snapshot: maskWorkflowDefinitionSnapshot(beforeSnapshot),
      actorAgentId: null,
      actorUserId: null,
    });
  }

  await db.insert(workflowDefinitionRevisions).values({
    companyId: afterRow.companyId,
    workflowDefinitionId: afterRow.id,
    number: highest + (needsBaseline ? 2 : 1),
    source,
    restoredFromRevisionId: input.restoredFromRevisionId ?? null,
    changedKeys,
    snapshot: maskWorkflowDefinitionSnapshot(afterSnapshot),
    actorAgentId: actor?.agentId ?? null,
    actorUserId: actor?.userId ?? null,
  });
}

/**
 * [S7-1b] 한 회사의 정의별 최신(number 최고) 개정 id 를 회사 스코프 **한 번의 쿼리**로 읽는다.
 * 리비전이 하나도 없는 정의는 맵에 없다 — 호출자는 null 로 해석한다. 이 조회는 정의 목록보다
 * 반드시 먼저(await 로) 실행돼야 한다: 두 읽기 사이에 쓰기가 끼어들면 개요가 주는 id 가
 * 오래된 것이 되어 그 뒤의 저장은 409 로 거부될 뿐(불필요한 거부), 조용한 덮어쓰기는 생기지
 * 않는다(계획 5번). Promise.all 에 나눠 넣으면 순서가 보장되지 않으므로 단독 await 다.
 */
export async function mapLatestRevisionIdsForCompany(
  db: Db,
  companyId: string,
): Promise<Map<string, string>> {
  const rows = await db
    .select({
      workflowDefinitionId: workflowDefinitionRevisions.workflowDefinitionId,
      id: workflowDefinitionRevisions.id,
      number: workflowDefinitionRevisions.number,
    })
    .from(workflowDefinitionRevisions)
    .where(eq(workflowDefinitionRevisions.companyId, companyId));
  const latest = new Map<string, { id: string; number: number }>();
  for (const row of rows) {
    const current = latest.get(row.workflowDefinitionId);
    if (!current || row.number > current.number) {
      latest.set(row.workflowDefinitionId, { id: row.id, number: row.number });
    }
  }
  const latestIds = new Map<string, string>();
  for (const [workflowDefinitionId, { id }] of latest) {
    latestIds.set(workflowDefinitionId, id);
  }
  return latestIds;
}

/** 한 회사 스코프로 정의의 개정을 최신(number)부터 나열한다. */
export async function listWorkflowDefinitionRevisions(
  db: Db,
  input: { companyId: string; workflowDefinitionId: string },
): Promise<WorkflowDefinitionRevisionRow[]> {
  return db
    .select()
    .from(workflowDefinitionRevisions)
    .where(
      and(
        eq(workflowDefinitionRevisions.companyId, input.companyId),
        eq(workflowDefinitionRevisions.workflowDefinitionId, input.workflowDefinitionId),
      ),
    )
    .orderBy(desc(workflowDefinitionRevisions.number));
}

/** 한 회사 스코프로 개정 하나를 가져온다. 없으면 null. */
export async function getWorkflowDefinitionRevision(
  db: Db,
  input: { companyId: string; workflowDefinitionId: string; revisionId: string },
): Promise<WorkflowDefinitionRevisionRow | null> {
  const [row] = await db
    .select()
    .from(workflowDefinitionRevisions)
    .where(
      and(
        eq(workflowDefinitionRevisions.companyId, input.companyId),
        eq(workflowDefinitionRevisions.workflowDefinitionId, input.workflowDefinitionId),
        eq(workflowDefinitionRevisions.id, input.revisionId),
      ),
    )
    .limit(1);
  return row ?? null;
}
