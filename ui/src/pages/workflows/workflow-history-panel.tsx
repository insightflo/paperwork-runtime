// ui/src/pages/workflows/workflow-history-panel.tsx
//
// [purpose] 워크플로 정의 버전 이력 패널(S7-1 U3). 선택된 정의의 리비전 목록(최신 먼저, 최대
//   100건)을 열었을 때만 불러오고, 각 행에 번호·시각·종류·변경된 필드·행위자를 보여준다. 거부는
//   details.code 로만 매핑해 문구를 고르고(문자열 파싱 금지, 규칙 9) 403 은 상태만으로, 404 는
//   코드 유무와 무관하게 대상 없음으로 안내한다. 마스킹된 비밀값의 필드 이름만 보여주고 값은
//   결코 보여주지 않는다.
// [S7-1 R2] 복원은 하나의 모달 동작이다. 확인 대화상자가 클릭부터 복원된 행이 초안에 들어올
//   때까지 열려 있고(A2 프레임이 페이지를 막는다), 실행(POST → 엄격 갱신 → 초안)은 표
//   (definitions-table)가 하나의 비동기 함수로 수행한다. 이 패널은 결과(outcome)를 대화상자
//   상태로 보여줄 뿐이다: 확인 / 진행("복원하는 중입니다", 버튼 없음, Escape·오버레이 무시) /
//   거절(코드별 문구, 닫기 또는 목록 다시 불러오기) / 갱신 실패("복원은 성공했습니다. 화면을
//   갱신하지 못했습니다" + 이유 + "다시 시도" — 갱신만 반복한다). 표의 다른 동작(저장·보관·상태
//   전환·실행·레거시 복원)이 실행 중이면(tableActionPending) 복원을 시작할 수 없다.
// [authority] 표시 전용 패널 — 복원 실행은 서버 라우트(동일한 쓰기 권한 게이트)가 판정한다.
//   서버 응답 산문은 실행 권위가 아니며, 지연 응답은 수명 가드로 폐기한다(신원 변경·언마운트).
//   셸이 key={workflowId} 로 마운트하므로 신원 변경 시 상태 전체가 초기화된다.

import { useCallback, useContext, useEffect, useRef, useState, type JSX } from "react";
import { CompanyContext } from "../../context/CompanyContext.js";
import { agentsApi } from "../../api/agents.js";
import { accessApi } from "../../api/access.js";
import { ApiError } from "../../api/client.js";
import { coreApiJson } from "./workflow-core-api.js";
import { createLifecycleGuard } from "./workflow-webhook-api.js";
import { formatDateTime } from "./workflow-page-api.js";
import { WorkflowConfirmDialogFrame } from "./workflow-restore-dialog.js";
import { buttonStyle, buttonDisabledStyle, mutedTextStyle, noticeStyle, primaryButtonStyle } from "./workflow-page-styles.js";

/** 서버 리비전 요약(라우트 직렬화 그대로). 값은 없다 — 마스킹된 스냅싯은 상세에만 있다. */
export type WorkflowDefinitionRevisionSummary = {
  id: string;
  number: number;
  source: string;
  restoredFromRevisionId: string | null;
  changedKeys: string[] | null;
  actorAgentId: string | null;
  actorUserId: string | null;
  createdAt: string;
};

/** 복원 성공 요약 — POST 답의 id·이름·상태뿐이다(값은 없다). */
export type WorkflowHistoryRestoredDefinition = {
  workflowId: string;
  name: string;
  status: string;
};

/** [R2] 패널이 표에 보내는 복원 실행 요청 — 표가 POST 를 보내고 엄격 갱신을 기다리고 초안을 채운다. */
export type WorkflowHistoryRestoreRequest = {
  workflowId: string;
  revisionId: string;
  expectedLatestRevisionId: string;
};

/** [R2] 표의 복원 동작 결과 — 패널이 대화상자 상태를 고른다. */
export type WorkflowHistoryRestoreOutcome =
  | { kind: "restored" } // 복원된 행이 초안에 들어갔다 — 대화상자를 닫는다.
  | { kind: "refused"; error: unknown } // 서버 거절 — 코드별 문구로 보여준다.
  | { kind: "refresh-failed"; message: string; restored: WorkflowHistoryRestoredDefinition } // 복원은 성공, 갱신 실패 — 다시 시도는 갱신만 반복한다.
  | { kind: "abandoned" }; // 표가 사라졌다(회사 전환 등) — 조용히 끝낸다.

type RestoreDialog =
  | { phase: "confirm"; revisionId: string }
  | { phase: "working" }
  | { phase: "refused"; refusal: RestoreRefusal }
  | { phase: "refresh-failed"; message: string; restored: WorkflowHistoryRestoredDefinition };

type RestoreRefusal = {
  message: string;
  /** 409 오래된 뷰 — 목록을 다시 불러오는 버튼을 함께 보여준다. */
  outdatedView: boolean;
};

const REVISION_SOURCE_LABELS: Record<string, string> = {
  create: "생성",
  update: "수정",
  archive: "보관",
  restore: "복원",
  baseline: "기준 버전",
};

const CHANGED_KEY_LABELS: Record<string, string> = {
  name: "이름",
  description: "설명",
  status: "상태",
  steps_json: "단계",
  schedule: "일정",
  timezone: "시간대",
  deadline_time: "마감 시각",
  timeout_minutes: "제한 시간",
  max_daily_runs: "일일 실행 한도",
  max_concurrent_runs: "동시 실행 한도",
  trigger_labels: "트리거 레이블",
  label_ids: "레이블",
  project_id: "프로젝트",
  goal_id: "골",
  mission_id: "미션",
  create_parent_issue_policy: "상위 이슈 정책",
  execution_mode: "실행 모드",
  dynamic_plan_bootstrap_only: "계획 부트스트랩 전용",
  run_inputs: "실행 입력",
  source: "소스",
  source_kind: "소스 종류",
  legacy_metadata: "메타데이터",
};

const RESTORE_GENERAL_ERROR = "복원에 실패했습니다. 잠시 후 다시 시도해 주세요.";

function normalizeRevisionSummary(input: unknown): WorkflowDefinitionRevisionSummary | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id) return null;
  return {
    id: record.id,
    number: typeof record.number === "number" ? record.number : Number(record.number) || 0,
    source: typeof record.source === "string" ? record.source : "unknown",
    restoredFromRevisionId: typeof record.restoredFromRevisionId === "string" ? record.restoredFromRevisionId : null,
    changedKeys: Array.isArray(record.changedKeys) ? record.changedKeys.map(String) : null,
    actorAgentId: typeof record.actorAgentId === "string" ? record.actorAgentId : null,
    actorUserId: typeof record.actorUserId === "string" ? record.actorUserId : null,
    createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
  };
}

async function fetchWorkflowDefinitionRevisions(workflowId: string): Promise<WorkflowDefinitionRevisionSummary[]> {
  const rows = await coreApiJson<unknown>(
    `/workflows/${encodeURIComponent(workflowId)}/revisions`,
  );
  return (Array.isArray(rows) ? rows : [])
    .map(normalizeRevisionSummary)
    .filter((row): row is WorkflowDefinitionRevisionSummary => row !== null);
}

/** [R2] 복원 POST — 실행은 표(definitions-table)가 하나의 동작으로 소유한다. 표만 이 함수를 부른다. */
export async function restoreWorkflowDefinitionRevision(
  workflowId: string,
  revisionId: string,
  expectedLatestRevisionId: string,
): Promise<WorkflowHistoryRestoredDefinition> {
  const payload = await coreApiJson<Record<string, unknown>>(
    `/workflows/${encodeURIComponent(workflowId)}/revisions/${encodeURIComponent(revisionId)}/restore`,
    { method: "POST", body: JSON.stringify({ expectedLatestRevisionId }) },
  );
  return {
    workflowId: typeof payload.id === "string" && payload.id ? payload.id : workflowId,
    name: typeof payload.name === "string" ? payload.name : "",
    status: typeof payload.status === "string" ? payload.status : "active",
  };
}

/** [규칙 9] 거부 매핑은 details.code(기계 필드)로만 한다 — 문구 파싱·키워드 폴백 없음. */
function mapRestoreRefusal(error: unknown): RestoreRefusal {
  if (error instanceof ApiError) {
    const body = error.body as { details?: { code?: unknown; fields?: unknown } } | null;
    const code = typeof body?.details?.code === "string" ? body.details.code : null;
    const fields = Array.isArray(body?.details?.fields) ? body.details.fields.map(String) : [];
    if (error.status === 403) {
      return { message: "이 작업은 쓰기 권한이 필요합니다.", outdatedView: false };
    }
    if (error.status === 404 || code === "workflow_definition_restore_target_not_found") {
      return { message: "워크플로 또는 버전을 찾을 수 없습니다.", outdatedView: false };
    }
    switch (code) {
      case "workflow_definition_restore_outdated_view":
        return { message: "최신 버전이 바뀌었습니다. 목록을 다시 불러와 주세요.", outdatedView: true };
      case "workflow_definition_restore_archived_status":
        return { message: "이 버전은 보관 상태입니다. 보관은 별도의 보관 절차로만 적용됩니다.", outdatedView: false };
      case "workflow_definition_restore_masked_value_missing":
        return {
          message: `되돌리려는 버전에 현재 값이 없는 비밀값이 있습니다: ${fields.join(", ")}`,
          outdatedView: false,
        };
      case "workflow_definition_restore_missing_reference":
        return { message: `이 버전이 참조하는 항목이 이미 없습니다: ${fields.join(", ")}`, outdatedView: false };
      case "workflow_definition_restore_source_not_allowed":
        return { message: "이 종류의 워크플로 정의는 되돌릴 수 없습니다.", outdatedView: false };
      default:
        return { message: RESTORE_GENERAL_ERROR, outdatedView: false };
    }
  }
  return { message: RESTORE_GENERAL_ERROR, outdatedView: false };
}

function describeRevisionKind(row: WorkflowDefinitionRevisionSummary, rows: WorkflowDefinitionRevisionSummary[]): string {
  const base = REVISION_SOURCE_LABELS[row.source] ?? row.source;
  if (row.source === "restore" && row.restoredFromRevisionId) {
    const from = rows.find((candidate) => candidate.id === row.restoredFromRevisionId);
    if (from) return `복원 (${from.number}번에서)`;
  }
  return base;
}

function describeChangedKeys(row: WorkflowDefinitionRevisionSummary): string {
  const keys = row.changedKeys ?? [];
  if (keys.length === 0) return "없음";
  return keys.map((key) => CHANGED_KEY_LABELS[key] ?? key).join(", ");
}

function describeRevisionActor(
  row: WorkflowDefinitionRevisionSummary,
  agentNames: Map<string, string> | null,
  memberNames: Map<string, string> | null,
): string {
  if (row.actorAgentId) return agentNames?.get(row.actorAgentId) ?? "에이전트";
  if (row.actorUserId) return memberNames?.get(row.actorUserId) ?? "사용자";
  return "기록 없음";
}

const panelStyle = {
  border: "1px solid var(--border, #334155)",
  borderRadius: "8px",
  padding: "12px",
  display: "grid",
  gap: "8px",
  background: "var(--background, #020617)",
} as const;

const revisionTableStyle = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: "12px",
} as const;

const revisionThStyle = {
  textAlign: "left",
  padding: "4px 6px",
  borderBottom: "1px solid var(--border, #334155)",
  color: "var(--muted-foreground, #94a3b8)",
  fontWeight: 700,
  whiteSpace: "nowrap",
} as const;

const revisionTdStyle = {
  padding: "4px 6px",
  borderBottom: "1px solid var(--border, #334155)",
  verticalAlign: "top",
  color: "var(--foreground, #e2e8f0)",
} as const;

const currentVersionBadgeStyle = {
  display: "inline-flex",
  padding: "1px 6px",
  border: "1px solid var(--border, #334155)",
  borderRadius: "999px",
  fontSize: "10px",
  fontWeight: 700,
  color: "var(--muted-foreground, #94a3b8)",
  whiteSpace: "nowrap",
} as const;

const dialogTextStyle = { ...mutedTextStyle, fontSize: "12px" } as const;
const dialogActionsStyle = { display: "flex", justifyContent: "flex-end", alignItems: "center", flexWrap: "wrap", gap: "8px" } as const;

export function WorkflowHistoryPanel({
  workflowId,
  reloadToken = 0,
  tableActionPending = false,
  onRestoreRun,
  onRetryRefresh,
}: {
  workflowId: string;
  /** 정상 저장 후 표가 올리는 토큰 — 열려 있는 목록을 다시 불러온다. */
  reloadToken?: number;
  /** [S7-1 R2] 표의 다른 동작(저장·보관·상태 전환·실행·레거시 복원)이 실행 중이면 복원을
   *   시작할 수 없다 — 행 복원 버튼과 확인 버튼이 막힌다. */
  tableActionPending?: boolean;
  /** [R2] 복원 실행 — 표가 POST → 엄격 갱신 → 초안을 하나의 동작으로 수행하고 결과를 돌려준다. */
  onRestoreRun?: (request: WorkflowHistoryRestoreRequest) => Promise<WorkflowHistoryRestoreOutcome>;
  /** [R2] 갱신만 다시 시도한다(POST 를 반복하지 않는다). */
  onRetryRefresh?: (restored: WorkflowHistoryRestoredDefinition) => Promise<WorkflowHistoryRestoreOutcome>;
}): JSX.Element {
  const companyCtx = useContext(CompanyContext);
  const canWrite = companyCtx?.canWrite ?? false;
  const companyId = companyCtx?.selectedCompanyId ?? "";
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<WorkflowDefinitionRevisionSummary[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [agentNames, setAgentNames] = useState<Map<string, string> | null>(null);
  const [memberNames, setMemberNames] = useState<Map<string, string> | null>(null);
  // [R2] 복원은 하나의 모달 동작이다 — 대화상자 상태로 확인/진행/거절/갱신 실패를 구분한다.
  const [dialog, setDialog] = useState<RestoreDialog | null>(null);
  // [B1과 같은 이유] 수명 토큰 — 신원 변경/언마운트 뒤 도착하는 지연 완료와 콜백을 폐기한다.
  const guardRef = useRef(createLifecycleGuard());
  const lastReloadTokenRef = useRef(reloadToken);

  const refresh = useCallback(async (guard = guardRef.current): Promise<void> => {
    if (!workflowId.trim() || !guard.alive) return;
    setLoading(true);
    setError(null);
    const settled = await guard.run(async () => {
      try {
        return { rows: await fetchWorkflowDefinitionRevisions(workflowId), error: null as string | null };
      } catch (err) {
        return { rows: null, error: err instanceof Error ? err.message : String(err) };
      }
    });
    if (settled === null) return; // 수명 종료 — 폐기된 완료는 적용하지 않는다.
    setLoading(false);
    setRows(settled.rows);
    setError(settled.error);
  }, [workflowId]);

  useEffect(() => {
    // 신원 변경 시 수명을 끊고 상태를 초기화한다(key 리마운트가 없는 사용에도 안전).
    guardRef.current.end();
    guardRef.current = createLifecycleGuard();
    setOpen(false);
    setRows(null);
    setLoading(false);
    setError(null);
    setAgentNames(null);
    setMemberNames(null);
    setDialog(null);
    lastReloadTokenRef.current = reloadToken;
    return () => { guardRef.current.end(); };
  }, [workflowId]);

  useEffect(() => {
    if (!open) return;
    void refresh();
  }, [open, refresh]);

  useEffect(() => {
    if (lastReloadTokenRef.current === reloadToken) return;
    lastReloadTokenRef.current = reloadToken;
    if (open) void refresh();
  }, [reloadToken, open, refresh]);

  useEffect(() => {
    if (!open || !companyId.trim()) return;
    // [S7-1 R1 커밓 B] 회사가 바뀌면 옛 회사의 행위자 이름을 먼저 지운다 — 새 이름이 도착할
    //   때까지 행 폴백(에이전트/사용자)이 보인다. 옛 이름이 새 회사의 이력에 남지 않는다.
    setAgentNames(null);
    setMemberNames(null);
    let cancelled = false;
    void (async () => {
      // 행위자 이름 해석 — 실패하면 행 폴백(에이전트/사용자)으로 계속 동작한다.
      const [agentsResult, membersResult] = await Promise.allSettled([
        agentsApi.list(companyId),
        accessApi.listMembers(companyId),
      ]);
      if (cancelled) return;
      setAgentNames(agentsResult.status === "fulfilled"
        ? new Map(agentsResult.value.map((agent) => [agent.id, agent.name]))
        : null);
      setMemberNames(membersResult.status === "fulfilled"
        ? new Map(membersResult.value
          .filter((member) => member.user?.id && member.user?.name)
          .map((member) => [member.user!.id!, member.user!.name!]))
        : null);
    })();
    return () => { cancelled = true; };
  }, [open, companyId]);

  function applyOutcome(outcome: WorkflowHistoryRestoreOutcome): void {
    if (outcome.kind === "restored") {
      // 초안이 이미 채워진 뒤다 — 대화상자를 닫고 목록을 다시 불러온다.
      setDialog(null);
      void refresh();
      return;
    }
    if (outcome.kind === "refused") {
      setDialog({ phase: "refused", refusal: mapRestoreRefusal(outcome.error) });
      return;
    }
    if (outcome.kind === "refresh-failed") {
      setDialog({ phase: "refresh-failed", message: outcome.message, restored: outcome.restored });
      return;
    }
    // abandoned — 표가 사라진 경우다. 실제 트리에서는 이 패널도 이미 언마운트돼 있으므로
    // 여기에 도달하는 것은 표시용 대화상자를 조용히 닫는 것뿐이다.
    setDialog(null);
  }

  async function submitRestore(): Promise<void> {
    if (!dialog || dialog.phase !== "confirm" || tableActionPending) return;
    const revisionId = dialog.revisionId;
    const currentRows = rows;
    if (!currentRows || currentRows.length === 0) return;
    const run = onRestoreRun;
    if (!run) return;
    const opGuard = guardRef.current;
    // 요청은 목록에 표시된 최신 리비전 id 를 기대값으로 담는다 — 표가 POST 로 보낸다.
    const request: WorkflowHistoryRestoreRequest = {
      workflowId,
      revisionId,
      expectedLatestRevisionId: currentRows[0]!.id,
    };
    setDialog({ phase: "working" });
    let outcome: WorkflowHistoryRestoreOutcome;
    try {
      outcome = await run(request);
    } catch (error) {
      // 표는 거절을 outcome 으로 돌려주지만, 미처리 거절이 남지 않게 방어한다.
      outcome = { kind: "refused", error };
    }
    if (!opGuard.alive) return; // 늦은 답은 패널 상태를 바꾸지 않는다.
    applyOutcome(outcome);
  }

  async function retryRefresh(): Promise<void> {
    if (!dialog || dialog.phase !== "refresh-failed") return;
    const retry = onRetryRefresh;
    if (!retry) return;
    const restored = dialog.restored;
    const opGuard = guardRef.current;
    setDialog({ phase: "working" });
    let outcome: WorkflowHistoryRestoreOutcome;
    try {
      outcome = await retry(restored);
    } catch (error) {
      outcome = { kind: "refused", error };
    }
    if (!opGuard.alive) return;
    applyOutcome(outcome);
  }

  function closeDialog(): void {
    if (!dialog) return;
    // 진행·갱신 실패 상태는 닫을 수 없다 — 복원된 행이 초안에 들어오거나 사용자가 페이지를
    // 떠나는 것 외에 출구가 없다(페이지 재로딩은 어차피 새 데이터를 불러온다).
    if (dialog.phase === "working" || dialog.phase === "refresh-failed") return;
    setDialog(null);
  }

  // [R2] 대화상자가 열려 있거나(모달 — 두 번째 복원 금지) 표 동작이 실행 중이면 복원 행동이 막힌다.
  const restoreActionsDisabled = dialog !== null || tableActionPending;

  const confirmRevision = dialog?.phase === "confirm"
    ? (rows ?? []).find((row) => row.id === dialog.revisionId) ?? null
    : null;
  // [타입 좁히기] 각 단계를 미리 변수로 잡는다 — 확인 단계는 리비전을 찾은 경우에만 렌더링한다.
  const confirmPhase = confirmRevision;
  const workingPhase = dialog?.phase === "working" ? dialog : null;
  const refusedPhase = dialog?.phase === "refused" ? dialog : null;
  const refreshFailedPhase = dialog?.phase === "refresh-failed" ? dialog : null;
  const currentRowBadge = (isCurrent: boolean): JSX.Element | null =>
    isCurrent ? <span style={currentVersionBadgeStyle}>현재 버전</span> : null;

  return (
    <section style={panelStyle} aria-label="워크플로 정의 버전 이력">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
        <span style={{ fontSize: "12px", fontWeight: 700, color: "var(--muted-foreground, #94a3b8)" }}>
          버전 이력
        </span>
        <button
          type="button"
          style={buttonStyle}
          onClick={() => { setOpen((previous) => !previous); }}
        >
          {open ? "접기" : "펼치기"}
        </button>
      </div>
      {open ? (
        loading ? (
          <p style={{ ...mutedTextStyle, margin: 0, fontSize: "12px" }}>이력을 불러오는 중...</p>
        ) : error !== null ? (
          <div style={{ display: "grid", gap: "6px" }}>
            <p style={{ ...noticeStyle("error"), margin: 0, fontSize: "12px" }}>이력 로드 실패: {error}</p>
            <div>
              <button type="button" style={buttonStyle} onClick={() => { void refresh(); }}>다시 시도</button>
            </div>
          </div>
        ) : rows === null || rows.length === 0 ? (
          <p style={{ ...mutedTextStyle, margin: 0, fontSize: "12px" }}>기록된 버전이 없습니다.</p>
        ) : (
          <table style={revisionTableStyle}>
            <thead>
              <tr>
                <th style={revisionThStyle}>번호</th>
                <th style={revisionThStyle}>시각</th>
                <th style={revisionThStyle}>종류</th>
                <th style={revisionThStyle}>변경된 필드</th>
                <th style={revisionThStyle}>행위자</th>
                <th style={revisionThStyle} aria-label="복원" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => {
                const isCurrent = index === 0;
                return (
                  <tr key={row.id}>
                    <td style={revisionTdStyle}>
                      {row.number} {currentRowBadge(isCurrent)}
                    </td>
                    <td style={revisionTdStyle}>{formatDateTime(row.createdAt)}</td>
                    <td style={revisionTdStyle}>{describeRevisionKind(row, rows)}</td>
                    <td style={revisionTdStyle}>{describeChangedKeys(row)}</td>
                    <td style={revisionTdStyle}>{describeRevisionActor(row, agentNames, memberNames)}</td>
                    <td style={revisionTdStyle}>
                      {!isCurrent && canWrite ? (
                        <button
                          type="button"
                          aria-label={`리비전 ${row.number} 복원`}
                          style={restoreActionsDisabled ? { ...buttonStyle, ...buttonDisabledStyle } : buttonStyle}
                          disabled={restoreActionsDisabled}
                          onClick={() => { if (restoreActionsDisabled) return; setDialog({ phase: "confirm", revisionId: row.id }); }}
                        >
                          복원
                        </button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )
      ) : null}
      {dialog && (dialog.phase !== "confirm" || confirmRevision) ? (
        <WorkflowConfirmDialogFrame
          title="이전 버전으로 되돌리기"
          cancelDisabled={dialog.phase === "working" || dialog.phase === "refresh-failed"}
          onCancel={closeDialog}
        >
          {confirmPhase ? (
            <>
              <div style={{ display: "grid", gap: "6px" }}>
                <span style={dialogTextStyle}>{confirmRevision.number}번 버전으로 되돌립니다.</span>
                <span style={dialogTextStyle}>이름, 단계, 일정, 실행 한도, 상태가 이 버전의 값으로 복원됩니다.</span>
                <span style={dialogTextStyle}>저장하지 않은 편집 내용은 사라집니다.</span>
                <span style={dialogTextStyle}>이미 실행 중인 작업은 영향을 받지 않습니다.</span>
              </div>
              <div style={dialogActionsStyle}>
                <button type="button" style={buttonStyle} onClick={closeDialog}>취소</button>
                <button
                  type="button"
                  style={tableActionPending ? { ...primaryButtonStyle, ...buttonDisabledStyle } : primaryButtonStyle}
                  disabled={tableActionPending}
                  onClick={() => { void submitRestore(); }}
                >
                  복원
                </button>
              </div>
            </>
          ) : workingPhase ? (
            // 진행 상태 — 버튼이 없고 Escape·오버레이로 닫히지 않는다.
            <span style={dialogTextStyle}>복원하는 중입니다</span>
          ) : refusedPhase ? (
            <div style={{ display: "grid", gap: "6px" }}>
              <p style={{ ...noticeStyle("error"), margin: 0, fontSize: "12px" }}>{refusedPhase.refusal.message}</p>
              <div style={dialogActionsStyle}>
                <button type="button" style={buttonStyle} onClick={closeDialog}>닫기</button>
                {refusedPhase.refusal.outdatedView ? (
                  <button
                    type="button"
                    style={buttonStyle}
                    onClick={() => { setDialog(null); void refresh(); }}
                  >
                    목록 다시 불러오기
                  </button>
                ) : null}
              </div>
            </div>
          ) : refreshFailedPhase ? (
            // 갱신 실패 — 복원은 성공했다. 닫는 방법은 갱신 다시 시도뿐이다(POST 를 반복하지 않는다).
            <div style={{ display: "grid", gap: "6px" }}>
              <span style={dialogTextStyle}>복원은 성공했습니다. 화면을 갱신하지 못했습니다 ({refreshFailedPhase.message})</span>
              <div style={dialogActionsStyle}>
                <button type="button" style={primaryButtonStyle} onClick={() => { void retryRefresh(); }}>다시 시도</button>
              </div>
            </div>
          ) : null}
        </WorkflowConfirmDialogFrame>
      ) : null}
    </section>
  );
}
