import { useCallback, useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { channelApi, type ChannelConfig } from "../api/channel";
import { secretsApi } from "../api/secrets";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { PageSkeleton } from "../components/PageSkeleton";
import { EmptyState } from "../components/EmptyState";
import { TelegramConnectionActions } from "../components/TelegramConnectionActions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { MessageSquare, CheckCircle2, XCircle, AlertCircle, RefreshCw, Save } from "lucide-react";
import { cn } from "../lib/utils";

type ConnectionStatus = "unknown" | "checking" | "connected" | "error";

const CARD = "tactile-card border-border bg-card text-card-foreground";
const FIELD =
  "h-8 border-border bg-background text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20";
const CTA = "bg-primary text-primary-foreground hover:bg-primary/90";
const LABEL = "text-xs font-medium text-muted-foreground";
const HELP = "text-xs text-muted-foreground";
const SUCCESS_TEXT = "text-emerald-700 dark:text-emerald-300";
const SUCCESS_BADGE = "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
const MUTED_BADGE = "border-border bg-muted text-muted-foreground";
const NEUTRAL_DOT = "bg-muted-foreground/60";
const SUCCESS_DOT = "bg-emerald-500 dark:bg-emerald-400";
const WARNING_DOT = "bg-amber-500 dark:bg-amber-400";
const ERROR_DOT = "bg-destructive";
const INFO_DOT = "bg-primary";
const STATUS_DOT: Record<ConnectionStatus, string> = { unknown: NEUTRAL_DOT, checking: WARNING_DOT, connected: SUCCESS_DOT, error: ERROR_DOT };
const STATUS_LABEL: Record<ConnectionStatus, string> = { unknown: "Not tested", checking: "Testing", connected: "Connected", error: "Failed" };
const STATUS_BADGE: Record<ConnectionStatus, string> = {
  unknown: MUTED_BADGE,
  checking: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  connected: SUCCESS_BADGE,
  error: "border-destructive/30 bg-destructive/10 text-destructive",
};
const PLANNED_IM_ADAPTERS = [
  { id: "slack", name: "Slack", detail: "워크스페이스 앱 · 이벤트 어댑터 예정" },
  { id: "discord", name: "Discord", detail: "서버 봇 · 게이트웨이 어댑터 예정" },
  { id: "kakaotalk", name: "KakaoTalk", detail: "비즈니스 채널 웹훅 어댑터 예정" },
] as const;

function StatusIndicator({ status, errorMessage, botUsername }: { status: ConnectionStatus; errorMessage?: string; botUsername?: string }) {
  if (status === "unknown" || status === "checking") {
    const checking = status === "checking";
    const Icon = checking ? RefreshCw : AlertCircle;
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Icon className={cn("size-4 shrink-0", checking && "animate-spin")} />
        <span>{checking ? "Testing connection..." : "Not tested"}</span>
      </div>
    );
  }
  if (status === "connected") {
    return (
      <div className={cn("flex items-center gap-2 text-sm", SUCCESS_TEXT)}>
        <CheckCircle2 className="size-4 shrink-0" />
        <span>
          Connected
          {botUsername && <span className="ml-1 min-w-0 truncate text-muted-foreground">(@{botUsername})</span>}
        </span>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2 text-sm text-destructive">
        <XCircle className="size-4 shrink-0" />
        <span>Connection failed</span>
      </div>
      {errorMessage && <p className="pl-6 text-xs text-muted-foreground">{errorMessage}</p>}
    </div>
  );
}

interface TelegramSectionProps {
  companyId: string;
  config: ChannelConfig | null;
  canWrite: boolean;
  onStatusChange?: (status: ConnectionStatus, botUsername?: string) => void;
}

export function TelegramSection({ companyId, config, canWrite, onStatusChange }: TelegramSectionProps) {
  const queryClient = useQueryClient();
  const [botToken, setBotToken] = useState("");
  const [botUsername, setBotUsername] = useState(config?.botUsername ?? "");
  const [secretName, setSecretName] = useState("telegram_bot_token");
  const [formError, setFormError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [testStatus, setTestStatus] = useState<ConnectionStatus>("unknown");
  const [testBotUsername, setTestBotUsername] = useState<string | undefined>();
  const [testError, setTestError] = useState<string | undefined>();

  useEffect(() => {
    if (!config) {
      setTestStatus("unknown");
      setTestBotUsername(undefined);
      setTestError(undefined);
      onStatusChange?.("unknown");
    }
  }, [config, companyId, onStatusChange]);

  const { data: secrets } = useQuery({
    queryKey: queryKeys.secrets.list(companyId),
    queryFn: () => secretsApi.list(companyId),
    enabled: !!companyId,
  });

  const createSecretMutation = useMutation({
    mutationFn: (value: string) =>
      secretsApi.create(companyId, { name: secretName, value, description: "Telegram bot token" }),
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
    onError: (err) => setFormError(err instanceof Error ? err.message : "Failed to save config"),
  });

  const testMutation = useMutation({
    mutationFn: () => channelApi.test(companyId),
    onMutate: () => {
      setTestStatus("checking");
      setTestBotUsername(undefined);
      setTestError(undefined);
    },
    onSuccess: (result) => {
      if (result.ok) {
        setTestStatus("connected");
        setTestBotUsername(result.botUsername);
      } else {
        setTestStatus("error");
        setTestError(result.error ?? "Unknown error");
      }
    },
    onError: (err) => {
      setTestStatus("error");
      setTestError(err instanceof Error ? err.message : "Test failed");
    },
  });

  const isConfigured = !!config?.botTokenSecretId;
  useEffect(() => {
    onStatusChange?.(testStatus, testBotUsername);
  }, [onStatusChange, testStatus, testBotUsername]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    setFormError(null);
    setSaveSuccess(false);
    if (!botUsername.trim()) {
      setFormError("Bot username is required");
      return;
    }
    try {
      let secretId = config?.botTokenSecretId ?? null;
      if (botToken.trim()) {
        const existingSecret = secrets?.find((s) => s.name === secretName);
        if (existingSecret) {
          await secretsApi.rotate(existingSecret.id, { value: botToken });
          secretId = existingSecret.id;
        } else {
          const created = await createSecretMutation.mutateAsync(botToken);
          secretId = created.id;
        }
      }
      if (!secretId) {
        setFormError("A bot token is required to configure the channel");
        return;
      }
      updateConfigMutation.mutate({ botUsername: botUsername.trim(), botTokenSecretId: secretId });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save");
    }
  }

  const isSaving = createSecretMutation.isPending || updateConfigMutation.isPending;
  const storedSecretLabel = config?.botTokenSecretId
    ? (secrets?.find((s) => s.id === config.botTokenSecretId)?.name ?? config.botTokenSecretId)
    : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div aria-live="polite" className="min-w-0 truncate">
            <StatusIndicator status={testStatus} errorMessage={testError} botUsername={testBotUsername} />
          </div>
          <span data-testid="telegram-connection-badge" className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium", STATUS_BADGE[testStatus])}>
            {STATUS_LABEL[testStatus]}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0 text-xs"
          onClick={() => { if (canWrite) testMutation.mutate(); }}
          disabled={!isConfigured || testMutation.isPending || !canWrite}
          title={!canWrite ? "Member, admin, or owner role required to test the channel" : !isConfigured ? "Save a configuration first" : undefined}
        >
          <RefreshCw className={cn("mr-1.5 size-3.5", testMutation.isPending && "animate-spin")} />
          Test Connection
        </Button>
      </div>

      <Separator className="bg-border" />
      {config && <TelegramConnectionActions companyId={companyId} config={config} canWrite={canWrite} />}

      <form onSubmit={handleSave} className="space-y-4 rounded-xl border border-border bg-muted/40 p-4">
        <div className="space-y-1.5">
          <label htmlFor="channel-bot-username" className={LABEL}>Bot username</label>
          <Input id="channel-bot-username" className={FIELD} value={botUsername} onChange={(e) => setBotUsername(e.target.value)} placeholder="e.g. papercompanyBot" disabled={!canWrite} />
          <p className={HELP}>The Telegram username of your bot (without @).</p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="channel-bot-token" className={LABEL}>
            Bot token
            {isConfigured && <span className={cn("ml-2 font-normal", SUCCESS_TEXT)}>(masked — enter new value to rotate)</span>}
          </label>
          <Input
            id="channel-bot-token"
            className={cn(FIELD, "font-mono")}
            type="password"
            value={botToken}
            onChange={(e) => setBotToken(e.target.value)}
            placeholder={isConfigured ? "Leave blank to keep existing token" : "123456789:ABCdef..."}
            disabled={!canWrite}
            autoComplete="off"
          />
          <p className={HELP}>Obtain from @BotFather on Telegram. Stored encrypted in company secrets.</p>
        </div>

        {!isConfigured && (
          <div className="space-y-1.5">
            <label htmlFor="channel-secret-name" className={LABEL}>Secret name</label>
            <Input id="channel-secret-name" className={FIELD} value={secretName} onChange={(e) => setSecretName(e.target.value)} placeholder="telegram_bot_token" disabled={!canWrite} />
            <p className={HELP}>The name under which the token will be saved in company secrets.</p>
          </div>
        )}

        {isConfigured && storedSecretLabel && (
          <div data-testid="telegram-token-masked" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/80 px-3 py-2">
            <div className="min-w-0 space-y-0.5">
              <span className={LABEL}>Stored secret (masked)</span>
              <p className="truncate font-mono text-xs text-muted-foreground">{storedSecretLabel}</p>
            </div>
            <span className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium", SUCCESS_BADGE)}>원본 미노출</span>
          </div>
        )}

        {formError && (
          <p role="alert" className="text-xs text-destructive">{formError}</p>
        )}

        {saveSuccess && (
          <p aria-live="polite" className={cn("flex items-center gap-1.5 text-xs", SUCCESS_TEXT)}>
            <CheckCircle2 className="size-3.5" />
            Configuration saved.
          </p>
        )}

        <div className="flex items-center justify-end pt-1">
          <Button
            type="submit"
            size="sm"
            className={`h-7 text-xs ${CTA}`}
            disabled={isSaving || !canWrite}
            title={!canWrite ? "Member, admin, or owner role required to save channel configuration" : undefined}
          >
            <Save className="mr-1.5 size-3.5" />
            {isSaving ? "Saving..." : "Save"}
          </Button>
        </div>
      </form>
    </div>
  );
}

export function ChannelConfig({ companyId: companyIdProp, embedded = false }: { companyId?: string; embedded?: boolean } = {}) {
  const { selectedCompanyId, canWrite = true, currentRole } = useCompany();
  const companyId = companyIdProp ?? selectedCompanyId;
  const { setBreadcrumbs } = useBreadcrumbs();
  const [testStatus, setTestStatus] = useState<ConnectionStatus>("unknown");
  const handleStatusChange = useCallback((status: ConnectionStatus) => setTestStatus(status), []);

  useEffect(() => {
    if (!embedded) setBreadcrumbs([{ label: "Channel" }]);
  }, [embedded, setBreadcrumbs]);

  const { data: config, isLoading, error } = useQuery({
    queryKey: queryKeys.channel.config(companyId!),
    queryFn: () => channelApi.getConfig(companyId!),
    enabled: !!companyId,
  });

  if (!companyId) return <EmptyState icon={MessageSquare} message="Select a company to configure channels." />;
  if (isLoading) return <PageSkeleton variant="detail" />;

  const isConfigured = !!config?.botTokenSecretId;
  const telegramBadgeLabel = !config ? "연결 가능" : config.enabled ? "활성" : "비활성";
  const telegramBadgeTone = !config ? "border-primary/30 bg-primary/10 text-primary" : config.enabled ? SUCCESS_BADGE : MUTED_BADGE;
  const strip = [
    { label: "Telegram", value: !config ? "—" : config.enabled ? "Enabled" : "Disabled", dot: !config ? NEUTRAL_DOT : config.enabled ? SUCCESS_DOT : WARNING_DOT },
    { label: "Bot", value: !config ? "—" : config.botUsername ? `@${config.botUsername}` : "Not set", dot: INFO_DOT },
    { label: "Token secret", value: !config ? "—" : isConfigured ? "Stored" : "Missing", dot: !config ? NEUTRAL_DOT : isConfigured ? SUCCESS_DOT : ERROR_DOT },
    { label: "Connection test", value: STATUS_LABEL[testStatus], dot: STATUS_DOT[testStatus] },
  ];

  return (
    <div className="space-y-3 tabular-nums">
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error instanceof Error ? error.message : String(error)}
        </p>
      )}

      <div className="cockpit-strip h-10 w-full gap-0 overflow-hidden rounded-xl" role="group" aria-label="Channel summary">
        {strip.map((cell) => (
          <div key={cell.label} className="cockpit-cell min-w-0 flex-1 justify-center">
            <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${cell.dot}`} />
            <span className="truncate uppercase">{cell.label}</span>
            <b className="ml-1 truncate">{cell.value}</b>
          </div>
        ))}
      </div>

      <div className="cockpit-toolbar tactile-card h-10 rounded-xl px-2">
        <div className="flex min-w-0 items-baseline gap-2">
          {embedded
            ? <h2 className="truncate text-balance text-sm font-semibold text-foreground">Channel Configuration</h2>
            : <h1 className="truncate text-balance text-sm font-semibold text-foreground">Channel Configuration</h1>}
          <span className="hidden truncate text-xs text-muted-foreground md:inline">Configure external messaging channels for agent notifications.</span>
        </div>
        {!canWrite && (
          <span className="ml-auto inline-flex shrink-0 items-center rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300" title="Member, admin, or owner role required to configure or test channels">
            Read-only{currentRole ? ` (${currentRole})` : ""}
          </span>
        )}
      </div>

      <section aria-label="External IM adapters" data-testid="external-im-adapters" className="grid w-full max-w-4xl grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <div className={`rounded-xl border p-3 ${CARD}`}>
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-semibold text-foreground">Telegram</span>
            <span className={cn("shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium", telegramBadgeTone)}>{telegramBadgeLabel}</span>
          </div>
          <p className="mt-1 truncate text-[11px] text-muted-foreground">
            {config?.botUsername ? `@${config.botUsername} · 연결 설정됨` : "BotFather 토큰으로 연결"}
          </p>
        </div>
        {PLANNED_IM_ADAPTERS.map((adapter) => (
          <div key={adapter.id} className="rounded-xl border border-border bg-muted/30 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-xs font-semibold text-foreground">{adapter.name}</span>
              <span className={cn("shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium", MUTED_BADGE)}>준비 중</span>
            </div>
            <p className="mt-1 truncate text-[11px] text-muted-foreground">{adapter.detail}</p>
          </div>
        ))}
      </section>

      <div className={`w-full max-w-4xl space-y-4 p-4 ${CARD}`}>
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquare className="size-4 shrink-0 text-muted-foreground" />
          <h2 className="truncate text-balance text-sm font-medium text-foreground">Telegram</h2>
          {config?.enabled && <span className={cn("rounded-full border px-1.5 py-0.5 text-[11px] font-semibold", SUCCESS_BADGE)}>Enabled</span>}
          {config && !config.enabled && <span className={cn("rounded-full border px-1.5 py-0.5 text-[11px] font-semibold", MUTED_BADGE)}>Disabled</span>}
        </div>
        <TelegramSection key={companyId} companyId={companyId} config={config ?? null} canWrite={canWrite} onStatusChange={handleStatusChange} />
      </div>
    </div>
  );
}
