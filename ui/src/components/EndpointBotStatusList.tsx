import { useState } from "react";
import type { EndpointFolderGrant } from "../api/endpointBots";
import { formatCountLabel } from "../lib/bot-copy";
import { ENDPOINT_LOCAL_TASK_CARD_ID, ENDPOINT_TASK_TARGET_EVENT } from "./EndpointLocalTaskCard";
import { EndpointFolderGrantsEditor } from "./EndpointFolderGrantsEditor";
import { EndpointWakeWebhookPanel } from "./EndpointWakeWebhookPanel";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

export interface EndpointBotSummary {
  deviceId: string;
  botName: string;
  os: string;
  arch: string;
  online: boolean;
  lastSeenAt: string;
  detectedClis: string[];
  allowedFolders: EndpointFolderGrant[];
  pendingOutboxCount?: number;
}

interface EndpointBotStatusListProps {
  endpoints: EndpointBotSummary[];
  companyId?: string;
  onRevoke?: (deviceId: string) => void | Promise<void>;
  revokingId?: string | null;
  onUpdateFolders?: (deviceId: string, folders: EndpointFolderGrant[]) => void | Promise<unknown>;
  confirmRevoke?: boolean;
  showControls?: boolean;
  /** Called when "작업 실행" is clicked on an online row; the local task card is also focused. */
  onSelectForTask?: (deviceId: string) => void;
}

type StatusFilter = "all" | "online" | "offline";
const DOCTOR_COMMAND = "paperwork-bot endpoint-doctor";

function parseLastSeen(value: string) {
  const trimmed = value.trim();
  const time = Date.parse(trimmed);
  if (!trimmed || !Number.isFinite(time)) return null;
  return { dateTime: trimmed, label: new Date(time).toLocaleString("ko-KR") };
}

export function EndpointBotStatusList({
  endpoints, companyId, onRevoke, revokingId, onUpdateFolders, confirmRevoke = false, showControls, onSelectForTask,
}: EndpointBotStatusListProps) {
  const [confirmingRevokeId, setConfirmingRevokeId] = useState<string | null>(null);
  const [folderEditorId, setFolderEditorId] = useState<string | null>(null);
  const [wakePanelId, setWakePanelId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [copiedDoctorId, setCopiedDoctorId] = useState<string | null>(null);
  const [copyErrorId, setCopyErrorId] = useState<string | null>(null);
  const [doctorOpenId, setDoctorOpenId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  if (endpoints.length === 0) {
    return (
      <div role="status" className="space-y-1.5 rounded-xl border border-dashed border-border bg-card/60 p-6 text-center">
        <p className="text-sm font-medium text-foreground">연결된 개인 단말 봇이 아직 없습니다</p>
        <p className="text-xs leading-5 text-muted-foreground">위 macOS · Windows · 모바일 설치 카드에서 페어링 코드를 발급하고 설치 명령을 실행하면 여기에 표시됩니다.</p>
      </div>
    );
  }

  const interactive = showControls ?? Boolean(onRevoke || onUpdateFolders);
  const onlineCount = endpoints.filter((endpoint) => endpoint.online).length;
  const visibleEndpoints = statusFilter === "all" ? endpoints : endpoints.filter((e) => (statusFilter === "online" ? e.online : !e.online));
  const copyDoctor = async (deviceId: string) => {
    setCopyErrorId(null);
    if (!navigator.clipboard?.writeText) {
      setCopiedDoctorId(null);
      setCopyErrorId(deviceId);
      return;
    }
    try {
      await navigator.clipboard.writeText(DOCTOR_COMMAND);
      setCopiedDoctorId(deviceId);
    } catch {
      setCopiedDoctorId(null);
      setCopyErrorId(deviceId);
    }
  };
  const selectForTask = (endpoint: EndpointBotSummary) => {
    onSelectForTask?.(endpoint.deviceId);
    window.dispatchEvent(new CustomEvent(ENDPOINT_TASK_TARGET_EVENT, { detail: { deviceId: endpoint.deviceId, allowedFolders: endpoint.allowedFolders } }));
    const card = document.getElementById(ENDPOINT_LOCAL_TASK_CARD_ID);
    card?.scrollIntoView?.({ block: "center" });
    card?.focus();
  };
  const filterChips: ReadonlyArray<{ id: StatusFilter; label: string; count: number }> = [
    { id: "all", label: "전체", count: endpoints.length },
    { id: "online", label: "온라인", count: onlineCount },
    { id: "offline", label: "오프라인", count: endpoints.length - onlineCount },
  ];

  return (
    <div className="space-y-3">
      {interactive && (
        <div role="group" aria-label="단말 상태 필터" className="flex flex-wrap items-center gap-1.5">
          {filterChips.map((chip) => (
            <button key={chip.id} type="button" aria-pressed={statusFilter === chip.id} onClick={() => setStatusFilter(chip.id)}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors ${statusFilter === chip.id ? "border-primary/40 bg-primary/10 text-foreground" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}>
              <span>{chip.label}</span>
              <span className="font-mono text-[11px] tabular-nums">{chip.count}</span>
            </button>
          ))}
        </div>
      )}
      {visibleEndpoints.length === 0 ? (
        <p role="status" className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
          선택한 상태의 단말 봇이 없습니다
        </p>
      ) : (
        <ul aria-label="개인 단말 봇" className="divide-y divide-border border-y border-border">
          {visibleEndpoints.map((endpoint) => {
        const revoking = revokingId === endpoint.deviceId;
        const confirmingRevoke = confirmingRevokeId === endpoint.deviceId;
        const editorOpen = folderEditorId === endpoint.deviceId;
        const editorId = `folder-editor-${encodeURIComponent(endpoint.deviceId)}`;
        const wakeOpen = wakePanelId === endpoint.deviceId;
        const wakeId = `wake-webhook-${encodeURIComponent(endpoint.deviceId)}`;
        const detailId = `endpoint-detail-${encodeURIComponent(endpoint.deviceId)}`;
        const lastSeen = parseLastSeen(endpoint.lastSeenAt);
        const doctorOpen = !endpoint.online || doctorOpenId === endpoint.deviceId;
        const detailOpen = !interactive || expandedId === endpoint.deviceId || editorOpen || wakeOpen || confirmingRevoke;
        const startRevoke = () => {
          if (!onRevoke || revoking) return;
          if (confirmRevoke) setConfirmingRevokeId(endpoint.deviceId);
          else void onRevoke(endpoint.deviceId);
        };
        const saveFolders = async (folders: EndpointFolderGrant[]) => {
          await onUpdateFolders?.(endpoint.deviceId, folders);
          setFolderEditorId(null);
        };
        return (
          <li key={endpoint.deviceId} className="py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                <Badge role="status" variant="outline" className={endpoint.online
                  ? "border-emerald-600/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "text-muted-foreground"}>
                  <span aria-hidden="true" className={`size-1.5 rounded-full bg-current ${endpoint.online ? "" : "opacity-50"}`} />
                  {endpoint.online ? "온라인" : "오프라인"}
                </Badge>
                <h3 className="min-w-0 break-words text-sm font-semibold">{endpoint.botName}</h3>
                <Badge variant="secondary">{endpoint.os} / {endpoint.arch}</Badge>
                {(endpoint.pendingOutboxCount ?? 0) > 0 && (
                  <Badge variant="outline">전송 대기 {endpoint.pendingOutboxCount}건</Badge>
                )}
                <span className="text-xs tabular-nums text-muted-foreground">{formatCountLabel(endpoint.allowedFolders.length, "폴더")}</span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  마지막 연결: {lastSeen ? <time dateTime={lastSeen.dateTime}>{lastSeen.label}</time> : "—"}
                </span>
              </div>
              {interactive && (
                <div className="flex shrink-0 flex-wrap gap-2">
                  {endpoint.online && (
                    <Button type="button" size="sm" aria-label={`${endpoint.botName} 작업 실행`} onClick={() => selectForTask(endpoint)}>작업 실행</Button>
                  )}
                  {endpoint.online && (
                    <Button type="button" variant="outline" size="sm" aria-label={`${endpoint.botName} 연결 점검`}
                      aria-pressed={doctorOpenId === endpoint.deviceId}
                      onClick={() => setDoctorOpenId(doctorOpenId === endpoint.deviceId ? null : endpoint.deviceId)}>연결 점검</Button>
                  )}
                  {companyId && (
                    <Button type="button" variant="outline" size="sm"
                      aria-label={`${endpoint.botName} 깨우기 웹훅`} aria-expanded={wakeOpen} aria-controls={wakeId}
                      onClick={() => setWakePanelId(wakeOpen ? null : endpoint.deviceId)}>깨우기 웹훅</Button>
                  )}
                  {onUpdateFolders && (
                    <Button type="button" variant="outline" size="sm"
                      aria-label={`${endpoint.botName} 폴더 편집`} aria-expanded={editorOpen} aria-controls={editorId}
                      onClick={() => setFolderEditorId(editorOpen ? null : endpoint.deviceId)}>폴더 편집</Button>
                  )}
                  {onRevoke && !confirmingRevoke && (
                    <Button type="button" variant="outline" size="sm"
                      aria-label={`${endpoint.botName} 연결 해제`} aria-busy={revoking}
                      disabled={revoking} onClick={startRevoke}>
                      {revoking ? "연결 해제 중…" : "연결 해제"}
                    </Button>
                  )}
                  <Button type="button" variant="ghost" size="sm" aria-label={`${endpoint.botName} 상세 ${detailOpen ? "접기" : "보기"}`}
                    aria-expanded={detailOpen} aria-controls={detailId}
                    onClick={() => setExpandedId(expandedId === endpoint.deviceId ? null : endpoint.deviceId)}>
                    {detailOpen ? "접기" : "상세"}
                  </Button>
                </div>
              )}
            </div>

            {confirmingRevoke && (
              <div role="group" aria-label={`${endpoint.botName} 연결 해제 확인`}
                className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3">
                <p className="text-sm">이 단말 봇의 연결을 해제할까요?</p>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" aria-label={`${endpoint.botName} 연결 해제 취소`}
                    disabled={revoking} onClick={() => setConfirmingRevokeId(null)}>취소</Button>
                  <Button type="button" variant="destructive" size="sm" aria-label={`${endpoint.botName} 연결 해제 확인`}
                    disabled={revoking} onClick={() => { setConfirmingRevokeId(null); void onRevoke?.(endpoint.deviceId); }}>해제 확인</Button>
                </div>
              </div>
            )}

            {detailOpen && (
              <div id={detailId} className="mt-3 space-y-3 border-l border-border pl-3">
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">감지된 CLI</p>
                  {endpoint.detectedClis.length > 0 ? (
                    <ul aria-label="감지된 CLI" className="flex flex-wrap gap-1.5">
                      {endpoint.detectedClis.map((cli, index) => (
                        <li key={`${cli}-${index}`}><Badge variant="secondary" className="font-mono text-[11px]">{cli}</Badge></li>
                      ))}
                    </ul>
                  ) : <p className="text-sm text-muted-foreground">감지된 CLI가 없습니다</p>}
                </div>

                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">허용된 폴더</p>
                  {endpoint.allowedFolders.length > 0 ? (
                    <ul aria-label="허용된 폴더" className="space-y-2">
                      {endpoint.allowedFolders.map((folder, index) => (
                        <li key={`${folder.path}-${index}`} className="flex flex-wrap items-center gap-2">
                          <code className="min-w-0 break-all text-xs">{folder.path}</code>
                          <Badge variant="outline">{folder.mode === "ro" ? "읽기 전용" : "읽기·쓰기"}</Badge>
                        </li>
                      ))}
                    </ul>
                  ) : <p className="text-sm text-muted-foreground">허용된 폴더가 없습니다</p>}
                </div>

                {editorOpen && onUpdateFolders && (
                  <div id={editorId}>
                    <EndpointFolderGrantsEditor botName={endpoint.botName} initialFolders={endpoint.allowedFolders}
                      onCancel={() => setFolderEditorId(null)} onSave={saveFolders} />
                  </div>
                )}
                {wakeOpen && companyId && (
                  <div id={wakeId}>
                    <EndpointWakeWebhookPanel companyId={companyId} deviceId={endpoint.deviceId} deviceName={endpoint.botName} />
                  </div>
                )}
              </div>
            )}

            {doctorOpen && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5">
                <code className="min-w-0 break-all font-mono text-[11px] text-foreground">{DOCTOR_COMMAND}</code>
                {interactive && (
                  <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs"
                    aria-label={`${endpoint.botName} 진단 명령 복사`} onClick={() => void copyDoctor(endpoint.deviceId)}>
                    {copiedDoctorId === endpoint.deviceId ? "복사됨" : "진단 복사"}
                  </Button>
                )}
              </div>
            )}
            {copyErrorId === endpoint.deviceId && (
              <p role="alert" className="mt-1 text-xs text-destructive">
                클립보드 복사에 실패했습니다. 위 명령을 직접 선택해 복사해 주세요.
              </p>
            )}
          </li>
        );
      })}
        </ul>
      )}
    </div>
  );
}
