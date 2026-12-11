import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { endpointBotsApi, type EndpointAuditEventRecord, type EndpointBotRecord, type EndpointFolderGrant } from "../api/endpointBots";
import { useCompany } from "../context/CompanyContext";
import { EndpointAuditFeed, type EndpointAuditItem } from "../components/EndpointAuditFeed";
import { EndpointBotPairingCard } from "../components/EndpointBotPairingCard";
import { EndpointBotStatusList, type EndpointBotSummary } from "../components/EndpointBotStatusList";
import { normalizeEndpointFolderPath, validateEndpointFolderPath } from "../components/EndpointFolderGrantsEditor";
import { EndpointLocalTaskCard, type EndpointLocalTaskInput } from "../components/EndpointLocalTaskCard";
import { PageSkeleton } from "../components/PageSkeleton";
import { formatCountLabel, type FolderModeKey } from "../lib/bot-copy";
import { cn } from "../lib/utils";

const DEFAULT_BOT_NAME = "my-bot";
const DEFAULT_FOLDER = "~/Projects";
const CARD_SURFACE = "tactile-card rounded-xl border border-border bg-card";
const EMBEDDED_CARD_RESET = "[&>section]:rounded-none [&>section]:border-0 [&>section]:bg-transparent [&>section]:p-0 [&>section]:shadow-none";
const ALERT_CLASS = "rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive";

function toSummary(record: EndpointBotRecord): EndpointBotSummary {
  const parsed = Date.parse(record.lastSeenAt);
  return {
    deviceId: record.deviceId, botName: record.botName, os: record.os, arch: record.arch, online: record.online,
    lastSeenAt: Number.isFinite(parsed) ? new Date(parsed).toISOString() : "",
    detectedClis: record.detectedClis.map((cli) => (typeof cli === "string" ? cli : cli.id)),
    allowedFolders: record.allowedFolders.map((grant) => ({ path: grant.path, mode: grant.mode })),
    pendingOutboxCount: record.pendingOutboxCount,
  };
}

const isAuditKind = (kind: string): kind is EndpointAuditItem["kind"] =>
  kind === "read_file" || kind === "write_file" || kind === "list_dir" || kind === "shell_exec";

const toAuditItems = (records: EndpointAuditEventRecord[]): EndpointAuditItem[] =>
  records.flatMap((r) => isAuditKind(r.kind) ? [{
    id: r.id, botName: r.botName, kind: r.kind, targetPath: r.targetPath,
    outcome: r.outcome, summary: r.summary, createdAt: new Date(r.createdAtMs).toISOString(),
  }] : []);

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface PersonalEndpointsProps {
  /** Optional company id override; defaults to the board-selected company. */
  companyId?: string;
  /** Render without the standalone page heading when embedded in another shell. */
  embedded?: boolean;
}

export function PersonalEndpoints({ companyId: companyIdProp, embedded = false }: PersonalEndpointsProps) {
  const { selectedCompanyId } = useCompany();
  const companyId = companyIdProp ?? selectedCompanyId;
  const [botName, setBotName] = useState(DEFAULT_BOT_NAME);
  const [folderPath, setFolderPath] = useState(DEFAULT_FOLDER);
  const [folderMode, setFolderMode] = useState<FolderModeKey>("ro");
  const [newDeviceNotice, setNewDeviceNotice] = useState<{ deviceId: string; botName: string } | null>(null);
  const seenDeviceIdsRef = useRef<Set<string> | null>(null);
  const noticeRef = useRef<HTMLDivElement | null>(null);
  const queryClient = useQueryClient();

  const normalizedFolder = normalizeEndpointFolderPath(folderPath);
  const folderPathError = validateEndpointFolderPath(normalizedFolder);

  const pairingMutation = useMutation({
    mutationFn: (payload: { botName: string; requestedFolders: EndpointFolderGrant[] }) =>
      endpointBotsApi.issuePairingCode(companyId!, payload),
  });
  const endpointsQuery = useQuery({
    queryKey: ["endpoint-bots", companyId],
    queryFn: () => endpointBotsApi.list(companyId!),
    enabled: !!companyId,
    refetchInterval: () => (pairingMutation.data && pairingMutation.data.expiresAtMs > Date.now() ? 5_000 : false),
  });
  const auditQueryKey = ["endpoint-bot-audit", companyId] as const;
  const auditQuery = useQuery({
    queryKey: [...auditQueryKey, { limit: 20 }],
    queryFn: () => endpointBotsApi.listAudit(companyId!, { limit: 20 }),
    enabled: !!companyId,
  });

  useEffect(() => { seenDeviceIdsRef.current = null; setNewDeviceNotice(null); }, [companyId]);
  useEffect(() => {
    if (!endpointsQuery.data) return;
    const currentIds = new Set(endpointsQuery.data.map((r) => r.deviceId));
    const prevIds = seenDeviceIdsRef.current;
    if (prevIds && endpointsQuery.data.length > prevIds.size) {
      const added = endpointsQuery.data.find((r) => !prevIds.has(r.deviceId));
      if (added) setNewDeviceNotice({ deviceId: added.deviceId, botName: added.botName });
    }
    seenDeviceIdsRef.current = currentIds;
  }, [endpointsQuery.data]);
  useEffect(() => { if (newDeviceNotice) noticeRef.current?.focus(); }, [newDeviceNotice]);

  const invalidateEndpoints = () => { void queryClient.invalidateQueries({ queryKey: ["endpoint-bots", companyId] }); };
  const revokeMutation = useMutation({
    mutationFn: (deviceId: string) => endpointBotsApi.revoke(companyId!, deviceId),
    onSuccess: invalidateEndpoints,
  });
  const updateFoldersMutation = useMutation({
    mutationFn: ({ deviceId, allowedFolders }: { deviceId: string; allowedFolders: EndpointFolderGrant[] }) =>
      endpointBotsApi.updateFolders(companyId!, deviceId, allowedFolders),
    onSuccess: invalidateEndpoints,
  });
  const managementError = revokeMutation.error ?? updateFoldersMutation.error;

  const dispatchLocalTask = (deviceId: string, input: EndpointLocalTaskInput) => {
    if (!companyId) return Promise.reject(new Error("먼저 회사를 선택하세요."));
    return endpointBotsApi.enqueueTask(companyId, deviceId, input).finally(() => {
      void queryClient.invalidateQueries({ queryKey: auditQueryKey });
    });
  };
  const handleIssuePairingCode = () => {
    if (!companyId || folderPathError) return;
    pairingMutation.mutate({
      botName: botName.trim() || DEFAULT_BOT_NAME,
      requestedFolders: [{ path: normalizedFolder, mode: folderMode }],
    });
  };

  const endpointCount = endpointsQuery.data?.length ?? 0;
  const onlineCount = endpointsQuery.data?.filter((record) => record.online).length ?? 0;
  const auditCount = auditQuery.data?.stats?.total ?? 0;
  const isPollingPairing = Boolean(pairingMutation.data && pairingMutation.data.expiresAtMs > Date.now());

  return (
    <div className={cn("mx-auto w-full max-w-4xl space-y-4 px-4 tabular-nums sm:px-6", embedded ? "py-2" : "py-6")}>
      {!embedded && (
        <div className={cn("cockpit-strip h-8 w-full gap-0 overflow-hidden px-0", CARD_SURFACE)} role="group" aria-label="개인 단말 봇 요약">
          <span className="cockpit-cell min-w-0 flex-1 justify-center text-[11px] font-medium text-muted-foreground">개인 단말 현황</span>
          <span className="cockpit-cell min-w-0 flex-1 justify-center text-[11px] text-muted-foreground">연결 <b className="ml-1 font-mono text-foreground">{endpointCount}</b></span>
          <span className="cockpit-cell min-w-0 flex-1 justify-center text-[11px] text-muted-foreground">온라인 <b className="ml-1 font-mono text-foreground">{onlineCount}</b></span>
          <span className="cockpit-cell min-w-0 flex-1 justify-center text-[11px] text-muted-foreground">작업 기록 <b className="ml-1 font-mono text-foreground">{auditCount}</b></span>
        </div>
      )}

      {embedded ? (
        <div className="mb-2">
          <h2 className="text-base font-semibold text-balance text-foreground">개인 단말 봇 · 로컬 실행기</h2>
          <p className="mt-0.5 text-sm text-pretty text-muted-foreground">내 컴퓨터에서 직접 도는 개인 단말 봇을 연결 상태와 함께 관리하세요.</p>
        </div>
      ) : (
        <header className="space-y-1 px-1">
          <h1 className="text-2xl font-semibold text-balance text-foreground">개인 단말 봇 · 로컬 실행기</h1>
          <p className="max-w-2xl text-sm leading-6 text-pretty text-muted-foreground">내 컴퓨터에서 직접 도는 개인 단말 봇을 설치하고, 페어링 코드를 발급받아 연결 상태를 확인하세요.</p>
        </header>
      )}

      <div className={cn(CARD_SURFACE, EMBEDDED_CARD_RESET, "p-4 sm:p-5")} data-pairing-code={pairingMutation.data?.code ?? undefined}>
        <EndpointBotPairingCard
          botName={botName} onBotNameChange={setBotName}
          folderPath={folderPath} onFolderPathChange={setFolderPath}
          folderMode={folderMode} onFolderModeChange={setFolderMode}
          folderPathError={folderPathError}
          pairingCode={pairingMutation.data?.code ?? null}
          pairingExpiresAtMs={pairingMutation.data?.expiresAtMs ?? null}
          pairingError={pairingMutation.error ? errorMessage(pairingMutation.error) : null}
          isIssuingCode={pairingMutation.isPending}
          onIssuePairingCode={companyId ? handleIssuePairingCode : undefined}
        />
      </div>

      <section aria-label="연결된 단말 봇" className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2 px-1">
          <h2 className="text-base font-semibold text-balance text-foreground">연결 상태</h2>
          <div className="flex flex-wrap items-center gap-2">
            {isPollingPairing && (
              <span role="status" className="inline-flex items-center gap-1.5 rounded-full border border-[var(--pw-lime)]/35 bg-[var(--pw-lime-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--pw-lime)]">
                <span aria-hidden="true" className="pw-live-dot" />새 기기 연결 대기 중…
              </span>
            )}
            <span className="text-xs tabular-nums text-muted-foreground">온라인 <b className="font-mono text-foreground">{onlineCount}</b>/{endpointCount}</span>
            <button type="button" onClick={() => void endpointsQuery.refetch()} disabled={endpointsQuery.isFetching}
              className="inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50">
              {endpointsQuery.isFetching ? "갱신 중…" : "새로고침"}
            </button>
          </div>
        </div>
        {newDeviceNotice && (
          <div ref={noticeRef} tabIndex={-1} role="status" aria-live="polite" data-testid="new-device-connected-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--pw-lime)]/35 bg-[var(--pw-lime-soft)] px-3.5 py-2.5 text-sm text-[var(--pw-lime)] outline-none">
            <span>새 기기가 연결되었습니다 · <strong className="font-semibold text-foreground">{newDeviceNotice.botName}</strong></span>
            <button type="button" aria-label="연결 알림 닫기" onClick={() => setNewDeviceNotice(null)}
              className="rounded-md px-2 py-0.5 text-xs font-medium text-foreground hover:bg-card">닫기</button>
          </div>
        )}
        {endpointsQuery.isLoading && <div role="status" aria-live="polite" aria-label="단말 봇 불러오는 중"><PageSkeleton /></div>}
        {endpointsQuery.error && <p role="alert" className={ALERT_CLASS}>단말 봇 목록을 불러오지 못했습니다: {errorMessage(endpointsQuery.error)}</p>}
        {managementError && <p role="alert" className={ALERT_CLASS}>단말 봇 관리 작업에 실패했습니다: {errorMessage(managementError)}</p>}
        {endpointsQuery.data && (
          <EndpointBotStatusList
            endpoints={endpointsQuery.data.map(toSummary)} companyId={companyId ?? undefined}
            onRevoke={(deviceId) => revokeMutation.mutate(deviceId)}
            revokingId={revokeMutation.isPending ? (revokeMutation.variables ?? null) : null}
            onUpdateFolders={(deviceId, allowedFolders) => updateFoldersMutation.mutateAsync({ deviceId, allowedFolders })}
            confirmRevoke
          />
        )}
        {endpointsQuery.data && (
          <div className={cn(CARD_SURFACE, EMBEDDED_CARD_RESET, "p-4 sm:p-5")}>
            <EndpointLocalTaskCard
              endpoints={endpointsQuery.data.map((r) => ({
                deviceId: r.deviceId, botName: r.botName, online: r.online, allowedFolders: r.allowedFolders,
              }))}
              onDispatch={dispatchLocalTask}
            />
          </div>
        )}
      </section>

      <section aria-label="최근 로컬 작업 기록" className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2 px-1">
          <h2 className="text-base font-semibold text-balance text-foreground">최근 로컬 작업 기록</h2>
          <span className="text-xs tabular-nums text-muted-foreground">{formatCountLabel(auditCount, "기록")}</span>
        </div>
        {auditQuery.isLoading && <p role="status" aria-live="polite" className="text-sm text-muted-foreground">기록을 불러오는 중…</p>}
        {auditQuery.error && <p role="alert" className={ALERT_CLASS}>로컬 작업 기록을 불러오지 못했습니다: {errorMessage(auditQuery.error)}</p>}
        {auditQuery.data && <EndpointAuditFeed items={toAuditItems(auditQuery.data.items)} className={cn(CARD_SURFACE, "overflow-hidden tabular-nums")} />}
      </section>
    </div>
  );
}
