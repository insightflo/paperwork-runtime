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
const FIELD = "h-8 border-border bg-background text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-cyan-700 focus-visible:ring-cyan-700/20 dark:focus-visible:border-cyan-400 dark:focus-visible:ring-cyan-400/25";
const CTA = "bg-cyan-700 text-white hover:bg-cyan-800 dark:bg-cyan-500 dark:text-slate-950 dark:hover:bg-cyan-400";
const LABEL = "text-xs font-medium text-muted-foreground";
const HELP = "text-xs text-muted-foreground";
const SUCCESS_TEXT = "text-emerald-700 dark:text-emerald-300";
const NEUTRAL_DOT = "bg-slate-400 dark:bg-slate-500";
const SUCCESS_DOT = "bg-emerald-500 dark:bg-emerald-400";
const WARNING_DOT = "bg-amber-500 dark:bg-amber-400";
const ERROR_DOT = "bg-rose-500 dark:bg-rose-400";
const INFO_DOT = "bg-cyan-700 dark:bg-cyan-400";
const STATUS_DOT: Record<ConnectionStatus, string> = { unknown: NEUTRAL_DOT, checking: WARNING_DOT, connected: SUCCESS_DOT, error: ERROR_DOT };
const STATUS_LABEL: Record<ConnectionStatus, string> = { unknown: "Not tested", checking: "Testing", connected: "Connected", error: "Failed" };

// ---------------------------------------------------------------------------
// Status indicator
// ---------------------------------------------------------------------------

interface StatusIndicatorProps {
  status: ConnectionStatus;
  errorMessage?: string;
  botUsername?: string;
}

function StatusIndicator({ status, errorMessage, botUsername }: StatusIndicatorProps) {
  if (status === "unknown" || status === "checking") {
    const checking = status === "checking";
    const Icon = checking ? RefreshCw : AlertCircle;
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Icon className={cn("h-4 w-4 shrink-0", checking && "animate-spin")} />
        <span>{checking ? "Testing connection..." : "Not tested"}</span>
      </div>
    );
  }

  if (status === "connected") {
    return (
      <div className={cn("flex items-center gap-2 text-sm", SUCCESS_TEXT)}>
        <CheckCircle2 className="h-4 w-4 shrink-0" />
        <span>
          Connected
          {botUsername && (
            <span className="ml-1 min-w-0 truncate text-muted-foreground">(@{botUsername})</span>
          )}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2 text-sm text-rose-700 dark:text-rose-300">
        <XCircle className="h-4 w-4 shrink-0" />
        <span>Connection failed</span>
      </div>
      {errorMessage && <p className="pl-6 text-xs text-muted-foreground">{errorMessage}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// TelegramSection
// ---------------------------------------------------------------------------

interface TelegramSectionProps {
  companyId: string;
  config: ChannelConfig | null;
  canWrite: boolean;
  onStatusChange?: (status: ConnectionStatus, botUsername?: string) => void;
}

export function TelegramSection({ companyId, config, canWrite, onStatusChange }: TelegramSectionProps) {
  const queryClient = useQueryClient();

  // Form state
  const [botToken, setBotToken] = useState("");
  const [botUsername, setBotUsername] = useState(config?.botUsername ?? "");
  const [secretName, setSecretName] = useState("telegram_bot_token");
  const [formError, setFormError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  // Connection test state
  const [testStatus, setTestStatus] = useState<ConnectionStatus>("unknown");
  const [testBotUsername, setTestBotUsername] = useState<string | undefined>();
  const [testError, setTestError] = useState<string | undefined>();

  // Existing secrets for secret selector
  const { data: secrets } = useQuery({
    queryKey: queryKeys.secrets.list(companyId),
    queryFn: () => secretsApi.list(companyId),
    enabled: !!companyId,
  });

  const createSecretMutation = useMutation({
    mutationFn: (value: string) =>
      secretsApi.create(companyId, {
        name: secretName,
        value,
        description: "Telegram bot token",
      }),
  });

  const updateConfigMutation = useMutation({
    mutationFn: (data: { botUsername: string; botTokenSecretId: string }) =>
      channelApi.updateConfig(companyId, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.channel.config(companyId) });
      setBotToken("");
      setSaveSuccess(true);
      setFormError(null);
      setTimeout(() => setSaveSuccess(false), 3000);
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : "Failed to save config");
    },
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
  // Lifted so the page-level cockpit strip can show the live connection-test state.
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

      // If a new token was entered, store it as a secret first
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

  return (
    <div className="space-y-5">
      {/* Status row */}
      <div className="flex items-center justify-between gap-3">
        <div aria-live="polite" className="min-w-0 truncate">
          <StatusIndicator status={testStatus} errorMessage={testError} botUsername={testBotUsername} />
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0 text-xs"
          onClick={() => {
            if (!canWrite) return;
            testMutation.mutate();
          }}
          disabled={!isConfigured || testMutation.isPending || !canWrite}
          title={!canWrite ? "Member, admin, or owner role required to test the channel" : !isConfigured ? "Save a configuration first" : undefined}
        >
          <RefreshCw className={cn("h-3.5 w-3.5 mr-1.5", testMutation.isPending && "animate-spin")} />
          Test Connection
        </Button>
      </div>

      <Separator className="bg-border" />

      {config && <TelegramConnectionActions companyId={companyId} config={config} canWrite={canWrite} />}

      {/* Config form */}
      <form onSubmit={handleSave} className="space-y-4 rounded-xl border border-border bg-muted/40 p-4">
        {/* Bot username */}
        <div className="space-y-1.5">
          <label htmlFor="channel-bot-username" className={LABEL}>
            Bot username
          </label>
          <Input
            id="channel-bot-username"
            className={FIELD}
            value={botUsername}
            onChange={(e) => setBotUsername(e.target.value)}
            placeholder="e.g. papercompanyBot"
            disabled={!canWrite}
          />
          <p className={HELP}>The Telegram username of your bot (without @).</p>
        </div>

        {/* Bot token */}
        <div className="space-y-1.5">
          <label htmlFor="channel-bot-token" className={LABEL}>
            Bot token
            {isConfigured && (
              <span className={cn("ml-2 font-normal", SUCCESS_TEXT)}>
                (token stored — enter new value to rotate)
              </span>
            )}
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

        {/* Secret name (only shown when not yet configured) */}
        {!isConfigured && (
          <div className="space-y-1.5">
            <label htmlFor="channel-secret-name" className={LABEL}>
              Secret name
            </label>
            <Input
              id="channel-secret-name"
              className={FIELD}
              value={secretName}
              onChange={(e) => setSecretName(e.target.value)}
              placeholder="telegram_bot_token"
              disabled={!canWrite}
            />
            <p className={HELP}>The name under which the token will be saved in company secrets.</p>
          </div>
        )}

        {/* Existing secret selector (if token already stored) */}
        {isConfigured && config?.botTokenSecretId && (
          <div className="space-y-1.5">
            <label className={LABEL}>Stored secret</label>
            <p className="truncate font-mono text-xs text-muted-foreground">
              {secrets?.find((s) => s.id === config.botTokenSecretId)?.name ?? config.botTokenSecretId}
            </p>
          </div>
        )}

        {formError && (
          <p role="alert" className="text-xs text-destructive">{formError}</p>
        )}

        {saveSuccess && (
          <p aria-live="polite" className={cn("flex items-center gap-1.5 text-xs", SUCCESS_TEXT)}>
            <CheckCircle2 className="h-3.5 w-3.5" />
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
            <Save className="h-3.5 w-3.5 mr-1.5" />
            {isSaving ? "Saving..." : "Save"}
          </Button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ChannelConfig page
// ---------------------------------------------------------------------------

export function ChannelConfig() {
  const { selectedCompanyId, canWrite = true, currentRole } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [testStatus, setTestStatus] = useState<ConnectionStatus>("unknown");
  const handleStatusChange = useCallback((status: ConnectionStatus) => {
    setTestStatus(status);
  }, []);

  useEffect(() => {
    setBreadcrumbs([{ label: "Channel" }]);
  }, [setBreadcrumbs]);

  const { data: config, isLoading, error } = useQuery({
    queryKey: queryKeys.channel.config(selectedCompanyId!),
    queryFn: () => channelApi.getConfig(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  if (!selectedCompanyId) {
    return <EmptyState icon={MessageSquare} message="Select a company to configure channels." />;
  }

  if (isLoading) {
    return <PageSkeleton variant="detail" />;
  }

  const isConfigured = !!config?.botTokenSecretId;
  const strip = [
    { label: "Telegram", value: !config ? "—" : config.enabled ? "Enabled" : "Disabled", dot: !config ? NEUTRAL_DOT : config.enabled ? SUCCESS_DOT : WARNING_DOT },
    { label: "Bot", value: !config ? "—" : config.botUsername ? `@${config.botUsername}` : "Not set", dot: INFO_DOT },
    { label: "Token secret", value: !config ? "—" : isConfigured ? "Stored" : "Missing", dot: !config ? NEUTRAL_DOT : isConfigured ? SUCCESS_DOT : ERROR_DOT },
    { label: "Connection test", value: STATUS_LABEL[testStatus], dot: STATUS_DOT[testStatus] },
  ];

  return (
    <div className="space-y-2 tabular-nums">
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error instanceof Error ? error.message : String(error)}
        </p>
      )}

      {/* 1-row 4-column cockpit strip */}
      <div className="cockpit-strip h-10 w-full gap-0 overflow-hidden rounded-xl" role="group" aria-label="Channel summary">
        {strip.map((cell) => (
          <div key={cell.label} className="cockpit-cell min-w-0 flex-1 justify-center">
            <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${cell.dot}`} />
            <span className="truncate uppercase tracking-wide">{cell.label}</span>
            <b className="ml-1 truncate">{cell.value}</b>
          </div>
        ))}
      </div>

      {/* 40px unified toolbar: title */}
      <div className="cockpit-toolbar tactile-card h-10 rounded-xl px-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <h1 className="truncate text-sm font-semibold text-foreground">Channel Configuration</h1>
          <span className="hidden truncate text-xs text-muted-foreground md:inline">Configure external messaging channels for agent notifications.</span>
        </div>
        {!canWrite && (
          <span
            className="ml-auto inline-flex shrink-0 items-center rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
            title="Member, admin, or owner role required to configure or test channels"
          >
            Read-only{currentRole ? ` (${currentRole})` : ""}
          </span>
        )}
      </div>

      {/* Telegram section */}
      <div className={`w-full max-w-4xl space-y-4 p-4 ${CARD}`}>
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquare className="h-4 w-4 shrink-0 text-muted-foreground" />
          <h2 className="truncate text-sm font-medium text-foreground">Telegram</h2>
          {config?.enabled && (
            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
              Enabled
            </span>
          )}
          {config && !config.enabled && (
            <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[11px] font-semibold text-muted-foreground">
              Disabled
            </span>
          )}
        </div>

        <TelegramSection companyId={selectedCompanyId} config={config ?? null} canWrite={canWrite} onStatusChange={handleStatusChange} />
      </div>
    </div>
  );
}
