import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, ChevronDown, MessageSquare, Save } from "lucide-react";
import { channelApi, type ChannelConfig } from "../api/channel";
import { secretsApi } from "../api/secrets";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { BOT_CTA, BOT_KIND_LABELS } from "../lib/bot-copy";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { PageSkeleton } from "../components/PageSkeleton";
import { EmptyState } from "../components/EmptyState";
import { TelegramConnectionActions } from "../components/TelegramConnectionActions";
import { ChannelDebugSandbox, type ChannelConnectionStatus } from "../components/ChannelDebugSandbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";

const DEFAULT_SECRET_NAME = "telegram-bot-token";
const CARD = "tactile-card border-border bg-card text-card-foreground";
const FIELD =
  "h-8 border-border bg-background text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20";
const CTA = "bg-primary text-primary-foreground hover:bg-primary/90";
const LABEL = "text-xs font-medium text-muted-foreground";
const HELP = "text-xs text-muted-foreground";
const SUCCESS_TEXT = "text-emerald-700 dark:text-emerald-300";
const SUCCESS_BADGE = "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
const MUTED_BADGE = "border-border bg-muted text-muted-foreground";
const STATUS_DOT: Record<ChannelConnectionStatus, string> = {
  unknown: "bg-muted-foreground/60",
  checking: "bg-amber-500 dark:bg-amber-400",
  connected: "bg-emerald-500 dark:bg-emerald-400",
  error: "bg-destructive",
};
const STATUS_LABEL: Record<ChannelConnectionStatus, string> = {
  unknown: "미검증",
  checking: "확인 중",
  connected: "연결됨",
  error: "실패",
};

interface TelegramSectionProps {
  companyId: string;
  config: ChannelConfig | null;
  canWrite: boolean;
  onStatusChange?: (status: ChannelConnectionStatus, botUsername?: string) => void;
}

export function TelegramSection({ companyId, config, canWrite, onStatusChange }: TelegramSectionProps) {
  const queryClient = useQueryClient();
  const [botToken, setBotToken] = useState("");
  const [botUsername, setBotUsername] = useState(config?.botUsername ?? "");
  const [secretName, setSecretName] = useState(DEFAULT_SECRET_NAME);
  const [formError, setFormError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  const { data: secrets } = useQuery({
    queryKey: queryKeys.secrets.list(companyId),
    queryFn: () => secretsApi.list(companyId),
    enabled: !!companyId,
  });

  const createSecretMutation = useMutation({
    mutationFn: ({ name, value }: { name: string; value: string }) =>
      secretsApi.create(companyId, { name, value, description: "Telegram bot token" }),
  });

  const updateConfigMutation = useMutation({
    mutationFn: (data: { botUsername: string; botTokenSecretId: string }) => channelApi.updateConfig(companyId, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.channel.config(companyId) });
      setBotToken("");
      setSaveSuccess(true);
      setFormError(null);
      setTimeout(() => setSaveSuccess(false), 3000);
    },
    onError: (err) =>
      setFormError(
        `${err instanceof Error ? err.message : "설정을 저장하지 못했습니다."} — 봇 토큰과 권한을 확인한 뒤 다시 시도해 주세요.`,
      ),
  });

  const isConfigured = !!config?.botTokenSecretId;

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    setFormError(null);
    setSaveSuccess(false);
    const normalizedUsername = botUsername.trim().replace(/^@+/, "") || config?.botUsername?.trim() || "";
    const resolvedSecretName = secretName.trim() || DEFAULT_SECRET_NAME;
    if (!normalizedUsername) {
      setFormError("봇 사용자명을 입력해 주세요. @BotFather에서 확인한 아이디를 입력하면 바로 연결을 검증할 수 있습니다.");
      return;
    }
    try {
      let secretId = config?.botTokenSecretId ?? null;
      if (botToken.trim()) {
        const existingSecret = secrets?.find((s) => s.name === resolvedSecretName);
        if (existingSecret) {
          await secretsApi.rotate(existingSecret.id, { value: botToken.trim() });
          secretId = existingSecret.id;
        } else {
          const created = await createSecretMutation.mutateAsync({ name: resolvedSecretName, value: botToken.trim() });
          secretId = created.id;
        }
      }
      if (!secretId) {
        setFormError("처음 연결할 때는 @BotFather에서 발급한 봇 토큰을 붙여넣어 주세요.");
        return;
      }
      updateConfigMutation.mutate({ botUsername: normalizedUsername, botTokenSecretId: secretId });
    } catch (err) {
      setFormError(
        `${err instanceof Error ? err.message : "시크릿 저장에 실패했습니다."} — 토큰 형식과 관리자 권한을 확인한 뒤 다시 시도해 주세요.`,
      );
    }
  }

  const isSaving = createSecretMutation.isPending || updateConfigMutation.isPending;
  const storedSecretLabel = config?.botTokenSecretId
    ? (secrets?.find((s) => s.id === config.botTokenSecretId)?.name ?? config.botTokenSecretId)
    : null;

  return (
    <div className="space-y-4">
      <form onSubmit={handleSave} className="space-y-4 rounded-xl border border-border bg-muted/40 p-4">
        <div className="space-y-1.5">
          <label htmlFor="channel-bot-token" className={LABEL}>
            봇 토큰
            {isConfigured && <span className={cn("ml-2 font-normal", SUCCESS_TEXT)}>(교체할 때만 새 토큰 입력)</span>}
          </label>
          <Input
            id="channel-bot-token"
            className={cn(FIELD, "font-mono")}
            type="password"
            value={botToken}
            onChange={(e) => setBotToken(e.target.value)}
            placeholder={isConfigured ? "비워 두면 저장된 토큰을 유지합니다" : "123456789:ABCdef..."}
            disabled={!canWrite}
            autoComplete="off"
          />
          <p className={HELP}>@BotFather에서 발급한 토큰을 붙여넣으세요. 회사 시크릿에 암호화되어 저장됩니다.</p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="channel-bot-username" className={LABEL}>봇 사용자명</label>
          <Input
            id="channel-bot-username"
            className={FIELD}
            value={botUsername}
            onChange={(e) => setBotUsername(e.target.value)}
            placeholder="예: papercompanyBot (@ 자동 제거)"
            disabled={!canWrite}
          />
          <p className={HELP}>텔레그램 봇의 영문 사용자명입니다. @ 없이 입력해도 자동으로 정리됩니다.</p>
        </div>

        {isConfigured && storedSecretLabel && (
          <div data-testid="telegram-token-masked" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/80 px-3 py-2">
            <div className="min-w-0 space-y-0.5">
              <span className={LABEL}>저장된 봇 토큰 (원본 미노출)</span>
              <p className="truncate font-mono text-xs text-muted-foreground">{storedSecretLabel}</p>
            </div>
            <span className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium", SUCCESS_BADGE)}>원본 미노출</span>
          </div>
        )}

        {!isConfigured && (
          <details data-testid="telegram-advanced-settings" className="group rounded-lg border border-border bg-background/60 px-3 py-2">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
              <span>고급 설정</span>
              <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
            </summary>
            <div className="mt-2.5 space-y-1.5 border-t border-border pt-2.5">
              <label htmlFor="channel-secret-name" className={LABEL}>시크릿 저장 이름</label>
              <Input
                id="channel-secret-name"
                className={FIELD}
                value={secretName}
                onChange={(e) => setSecretName(e.target.value)}
                placeholder={DEFAULT_SECRET_NAME}
                disabled={!canWrite}
              />
              <p className={HELP}>비워 두면 기본 이름({DEFAULT_SECRET_NAME})으로 자동 생성되어 저장됩니다.</p>
            </div>
          </details>
        )}

        {formError && (
          <p role="alert" className="text-xs text-destructive">{formError}</p>
        )}

        {saveSuccess && (
          <p aria-live="polite" className={cn("flex items-center gap-1.5 text-xs", SUCCESS_TEXT)}>
            <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
            텔레그램 채널 설정이 저장되었습니다. 아래에서 바로 연결을 확인해 보세요.
          </p>
        )}

        <div className="flex items-center justify-end pt-1">
          <Button
            type="submit"
            size="sm"
            className={`h-7 text-xs ${CTA}`}
            disabled={isSaving || !canWrite}
            title={!canWrite ? "채널 설정 저장은 멤버 이상 권한이 필요합니다." : undefined}
          >
            <Save className="mr-1.5 size-3.5" aria-hidden="true" />
            {isSaving ? "저장 중..." : BOT_CTA.saveChanges}
          </Button>
        </div>
      </form>

      {config && <TelegramConnectionActions companyId={companyId} config={config} canWrite={canWrite} />}
      <Separator className="bg-border" />
      <ChannelDebugSandbox
        companyId={companyId}
        isConfigured={isConfigured}
        canWrite={canWrite}
        configuredBotUsername={config?.botUsername}
        enabled={config?.enabled}
        onStatusChange={onStatusChange}
      />
    </div>
  );
}

export function ChannelConfig({ companyId: companyIdProp, embedded = false }: { companyId?: string; embedded?: boolean } = {}) {
  const { selectedCompanyId, canWrite = true, currentRole } = useCompany();
  const companyId = companyIdProp ?? selectedCompanyId;
  const { setBreadcrumbs } = useBreadcrumbs();
  const [testStatus, setTestStatus] = useState<ChannelConnectionStatus>("unknown");
  const handleStatusChange = useCallback((status: ChannelConnectionStatus) => setTestStatus(status), []);

  useEffect(() => {
    if (!embedded) setBreadcrumbs([{ label: "외부 채널" }]);
  }, [embedded, setBreadcrumbs]);

  const { data: config, isLoading, error } = useQuery({
    queryKey: queryKeys.channel.config(companyId!),
    queryFn: () => channelApi.getConfig(companyId!),
    enabled: !!companyId,
  });

  if (!companyId) return <EmptyState icon={MessageSquare} message="채널을 설정할 회사를 먼저 선택하세요." />;
  if (isLoading) return <PageSkeleton variant="detail" />;

  const isConfigured = !!config?.botTokenSecretId;
  const statusPill = !config
    ? { label: "연결 대기", cls: "border-primary/30 bg-primary/10 text-primary" }
    : config.enabled
      ? { label: config.botUsername ? `수신 활성 · @${config.botUsername}` : "수신 활성", cls: SUCCESS_BADGE }
      : { label: config.botUsername ? `일시중지됨 · @${config.botUsername}` : "일시중지됨", cls: MUTED_BADGE };

  const strip = [
    { label: BOT_KIND_LABELS.telegram, value: !config ? "미설정" : config.enabled ? "수신 활성" : "일시중지됨", dot: !config ? STATUS_DOT.unknown : config.enabled ? STATUS_DOT.connected : STATUS_DOT.checking },
    { label: "연결 봇", value: !config ? "—" : config.botUsername ? `@${config.botUsername}` : "미지정", dot: "bg-primary" },
    { label: "봇 토큰", value: !config ? "—" : isConfigured ? "암호화 저장됨" : "미등록", dot: !config ? STATUS_DOT.unknown : isConfigured ? STATUS_DOT.connected : STATUS_DOT.error },
    { label: "연결 검증", value: STATUS_LABEL[testStatus], dot: STATUS_DOT[testStatus] },
  ];

  return (
    <div data-testid="channel-config-root" className={cn("w-full space-y-3 tabular-nums", embedded && "max-w-4xl")}>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error instanceof Error ? error.message : String(error)}
        </p>
      )}

      {!embedded && (
        <div className="cockpit-strip h-10 w-full gap-0 overflow-hidden rounded-xl" role="group" aria-label="Channel summary">
          {strip.map((cell) => (
            <div key={cell.label} className="cockpit-cell min-w-0 flex-1 justify-center">
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${cell.dot}`} />
              <span className="truncate">{cell.label}</span>
              <b className="ml-1 truncate">{cell.value}</b>
            </div>
          ))}
        </div>
      )}

      <div className="cockpit-toolbar tactile-card h-10 rounded-xl px-2">
        <div className="flex min-w-0 items-baseline gap-2">
          {embedded
            ? <h2 className="truncate text-balance text-sm font-semibold text-foreground">외부 메신저 채널</h2>
            : <h1 className="truncate text-balance text-sm font-semibold text-foreground">외부 메신저 채널</h1>}
          <span className="hidden truncate text-xs text-muted-foreground md:inline">에이전트 알림과 명령을 주고받을 외부 메신저를 연결합니다.</span>
        </div>
        {!canWrite && (
          <span className="ml-auto inline-flex shrink-0 items-center rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300" title="채널 설정 및 연결 확인은 멤버 이상 권한이 필요합니다.">
            읽기 전용{currentRole ? ` (${currentRole})` : ""}
          </span>
        )}
      </div>

      <div className={cn("w-full space-y-4 rounded-xl border p-4", !embedded && "max-w-4xl", CARD)}>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <MessageSquare className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h2 className="truncate text-balance text-sm font-semibold text-foreground">{BOT_KIND_LABELS.telegram}</h2>
          </div>
          <span data-testid="telegram-header-status" className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold", statusPill.cls)}>
            {statusPill.label}
          </span>
        </div>
        <TelegramSection key={companyId} companyId={companyId} config={config ?? null} canWrite={canWrite} onStatusChange={handleStatusChange} />
      </div>
    </div>
  );
}
