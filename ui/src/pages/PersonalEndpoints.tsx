import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { endpointBotsApi, type EndpointAuditEventRecord, type EndpointBotRecord, type EndpointFolderGrant } from "../api/endpointBots";
import { useCompany } from "../context/CompanyContext";
import { EndpointAuditFeed, type EndpointAuditItem } from "../components/EndpointAuditFeed";
import { EndpointBotPairingCard } from "../components/EndpointBotPairingCard";
import { EndpointBotStatusList, type EndpointBotSummary } from "../components/EndpointBotStatusList";
import { EndpointLocalTaskCard, type EndpointLocalTaskInput } from "../components/EndpointLocalTaskCard";
import { PageSkeleton } from "../components/PageSkeleton";
import { cn } from "../lib/utils";

const DEFAULT_BOT_NAME = "my-bot";
const DEFAULT_FOLDER = "/Users/me/Projects";

const CARD_SURFACE = "tactile-card rounded-xl border border-border bg-card";
const EMBEDDED_CARD_RESET =
  "[&>section]:rounded-none [&>section]:border-0 [&>section]:bg-transparent [&>section]:p-0 [&>section]:shadow-none";
const INPUT_CLASS =
  "h-9 rounded-lg border border-border bg-background px-3 text-sm font-medium normal-case tracking-normal text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-primary/20";
const BUTTON_CLASS =
  "inline-flex h-9 items-center rounded-lg bg-primary px-3 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50";
const ALERT_CLASS =
  "rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive";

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

function isAuditKind(kind: string): kind is EndpointAuditItem["kind"] {
  return kind === "read_file" || kind === "write_file" || kind === "list_dir" || kind === "shell_exec";
}

function toAuditItems(records: EndpointAuditEventRecord[]): EndpointAuditItem[] {
  return records.flatMap((r) => isAuditKind(r.kind) ? [{
    id: r.id, botName: r.botName, kind: r.kind, targetPath: r.targetPath,
    outcome: r.outcome, summary: r.summary, createdAt: new Date(r.createdAtMs).toISOString(),
  }] : []);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
  const [folderMode, setFolderMode] = useState<"ro" | "rw">("ro");
  const queryClient = useQueryClient();

  const pairingMutation = useMutation({
    mutationFn: () =>
      endpointBotsApi.issuePairingCode(companyId!, {
        botName: botName.trim() || DEFAULT_BOT_NAME,
        requestedFolders: [{ path: folderPath.trim() || DEFAULT_FOLDER, mode: folderMode }],
      }),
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

  const invalidateEndpoints = () => {
    void queryClient.invalidateQueries({ queryKey: ["endpoint-bots", companyId] });
  };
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

  /** Dispatch a local task to the chosen endpoint bot; the card renders the returned task id. */
  const dispatchLocalTask = (deviceId: string, input: EndpointLocalTaskInput) => {
    if (!companyId) return Promise.reject(new Error("먼저 회사를 선택하세요."));
    return endpointBotsApi.enqueueTask(companyId, deviceId, input).finally(() => {
      void queryClient.invalidateQueries({ queryKey: auditQueryKey });
    });
  };

  const endpointCount = endpointsQuery.data?.length ?? 0;
  const onlineCount = endpointsQuery.data?.filter((record) => record.online).length ?? 0;
  const auditCount = auditQuery.data?.stats?.total ?? 0;
  const isPollingPairing = Boolean(pairingMutation.data && pairingMutation.data.expiresAtMs > Date.now());

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 px-4 py-6 tabular-nums sm:px-6">
      <div className={cn("cockpit-strip h-8 w-full gap-0 overflow-hidden px-0", CARD_SURFACE)} role="group" aria-label="개인 단말 봇 요약">
        <span className="cockpit-cell min-w-0 flex-1 justify-center text-[11px] text-muted-foreground">
          <span className="truncate uppercase tracking-wide">Endpoint cockpit</span>
        </span>
        <span className="cockpit-cell min-w-0 flex-1 justify-center text-[11px] text-muted-foreground">
          Connected <b className="ml-1 font-mono text-foreground">{endpointCount}</b>
        </span>
        <span className="cockpit-cell min-w-0 flex-1 justify-center text-[11px] text-muted-foreground">
          Online <b className="ml-1 font-mono text-foreground">{onlineCount}</b>
        </span>
        <span className="cockpit-cell min-w-0 flex-1 justify-center text-[11px] text-muted-foreground">
          Audit <b className="ml-1 font-mono text-foreground">{auditCount}</b>
        </span>
      </div>

      {embedded ? (
        <div className="mb-3">
          <h2 className="text-base font-semibold text-foreground">개인 단말 봇 · 로컬 실행기</h2>
          <p className="mt-1 text-sm text-muted-foreground">내 컴퓨터에서 직접 도는 개인 단말 봇을 연결 상태와 함께 관리하세요.</p>
        </div>
      ) : (
        <header className="space-y-1 px-1">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Local execution</p>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">개인 단말 봇 · 로컬 실행기</h1>
          <p className="max-w-2xl text-sm leading-6 text-muted-foreground">내 컴퓨터에서 직접 도는 개인 단말 봇을 설치하고, 페어링 코드를 발급받아 연결 상태를 확인하세요.</p>
        </header>
      )}

      <div className={cn(CARD_SURFACE, EMBEDDED_CARD_RESET, "p-4 sm:p-5")}>
        <EndpointBotPairingCard
          botName={botName}
          onBotNameChange={setBotName}
          folderPath={folderPath}
          onFolderPathChange={setFolderPath}
          folderMode={folderMode}
          pairingCode={pairingMutation.data?.code ?? null}
          pairingExpiresAtMs={pairingMutation.data?.expiresAtMs ?? null}
          isIssuingCode={pairingMutation.isPending}
          onIssuePairingCode={companyId ? () => pairingMutation.mutate() : undefined}
        />
      </div>

      <section aria-label="페어링 코드 발급" className={cn(CARD_SURFACE, "space-y-4 p-4 text-foreground sm:p-5")}>
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Pairing</p>
          <h2 className="mt-1 text-base font-semibold">페어링 코드 발급</h2>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">설치한 봇이 서버에 등록할 때 쓰는 일회용 코드입니다.</p>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
            봇 이름
            <input aria-label="페어링 봇 이름" value={botName} onChange={(event) => setBotName(event.target.value)} className={INPUT_CLASS} />
          </label>
          <label className="grid gap-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
            허용 폴더
            <input aria-label="페어링 허용 폴더" value={folderPath} onChange={(event) => setFolderPath(event.target.value)} className={INPUT_CLASS} />
          </label>
          <label className="grid gap-1.5 text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
            폴더 권한
            <select aria-label="페어링 폴더 권한" value={folderMode} onChange={(event) => setFolderMode(event.target.value === "rw" ? "rw" : "ro")} className={INPUT_CLASS}>
              <option value="ro">읽기 전용</option>
              <option value="rw">읽기·쓰기</option>
            </select>
          </label>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">허용 폴더는 `~` 또는 `..` 없이 절대 경로로 입력하세요.</p>

        <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
          <button type="button" onClick={() => pairingMutation.mutate()} disabled={pairingMutation.isPending} className={BUTTON_CLASS}>
            {pairingMutation.isPending ? "발급 중…" : "6자리 페어링 코드 발급"}
          </button>
          <div aria-live="polite" aria-atomic="true">
            {pairingMutation.data && (
              <div data-pairing-code className="flex flex-wrap items-baseline gap-2 tabular-nums">
                <code className="text-2xl font-bold tracking-[0.3em] text-foreground">{pairingMutation.data.code}</code>
                <span className="text-xs text-muted-foreground">
                  <time dateTime={new Date(pairingMutation.data.expiresAtMs).toISOString()}>
                    {new Date(pairingMutation.data.expiresAtMs).toLocaleString("ko-KR")}
                  </time>{" "}
                  까지 사용 가능
                </span>
              </div>
            )}
          </div>
        </div>

        {pairingMutation.error && (
          <p role="alert" className={ALERT_CLASS}>페어링 코드 발급에 실패했습니다: {errorMessage(pairingMutation.error)}</p>
        )}
      </section>

      <section aria-label="연결된 단말 봇" className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2 px-1">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Endpoint health</p>
            <h2 className="mt-1 text-base font-semibold text-foreground">연결 상태</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isPollingPairing && (
              <span role="status" className="rounded-full border border-emerald-600/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                5초 자동 갱신 중
              </span>
            )}
            <span className="text-xs tabular-nums text-muted-foreground">
              <b className="font-mono text-foreground">{onlineCount}</b>/{endpointCount} online
            </span>
            <button type="button" onClick={() => void endpointsQuery.refetch()} disabled={endpointsQuery.isFetching}
              className="inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50">
              {endpointsQuery.isFetching ? "갱신 중…" : "새로고침"}
            </button>
          </div>
        </div>
        {endpointsQuery.isLoading && <div role="status" aria-live="polite" aria-label="단말 봇 불러오는 중"><PageSkeleton /></div>}
        {endpointsQuery.error && <p role="alert" className={ALERT_CLASS}>단말 봇 목록을 불러오지 못했습니다: {errorMessage(endpointsQuery.error)}</p>}
        {managementError && <p role="alert" className={ALERT_CLASS}>단말 봇 관리 작업에 실패했습니다: {errorMessage(managementError)}</p>}
        {endpointsQuery.data && (
          <EndpointBotStatusList
            endpoints={endpointsQuery.data.map(toSummary)}
            companyId={companyId ?? undefined}
            onRevoke={(deviceId) => revokeMutation.mutate(deviceId)}
            revokingId={revokeMutation.isPending ? (revokeMutation.variables ?? null) : null}
            onUpdateFolders={(deviceId, allowedFolders) => updateFoldersMutation.mutateAsync({ deviceId, allowedFolders })}
            confirmRevoke
          />
        )}
        {endpointsQuery.data && (
          <div className={cn(CARD_SURFACE, EMBEDDED_CARD_RESET, "p-4 sm:p-5")}>
            <EndpointLocalTaskCard
              endpoints={endpointsQuery.data.map((record) => ({
                deviceId: record.deviceId,
                botName: record.botName,
                online: record.online,
              }))}
              onDispatch={dispatchLocalTask}
            />
          </div>
        )}
      </section>

      <section aria-label="최근 로컬 작업 기록" className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2 px-1">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Local execution audit</p>
            <h2 className="mt-1 text-base font-semibold text-foreground">최근 로컬 작업 기록</h2>
          </div>
          <span className="text-xs tabular-nums text-muted-foreground">
            <b className="font-mono text-foreground">{auditCount}</b> events
          </span>
        </div>
        {auditQuery.isLoading && <p role="status" aria-live="polite" className="text-sm text-muted-foreground">기록을 불러오는 중…</p>}
        {auditQuery.error && <p role="alert" className={ALERT_CLASS}>로컬 작업 기록을 불러오지 못했습니다: {errorMessage(auditQuery.error)}</p>}
        {auditQuery.data && <EndpointAuditFeed items={toAuditItems(auditQuery.data.items)} className={cn(CARD_SURFACE, "overflow-hidden tabular-nums")} />}
      </section>
    </div>
  );
}
