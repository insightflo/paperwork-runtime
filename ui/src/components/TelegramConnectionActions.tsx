import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { channelApi, type ChannelConfig } from "../api/channel";
import { BOT_CTA } from "../lib/bot-copy";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";

const BUTTON_BASE =
  "rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50";
const NEUTRAL_BUTTON = "border-border bg-background text-foreground hover:bg-muted";
const DANGER_BUTTON =
  "border-destructive/30 bg-destructive/10 text-destructive hover:bg-destructive/15";

interface TelegramConnectionActionsProps {
  companyId: string;
  config: ChannelConfig | null;
  canWrite: boolean;
}

export function TelegramConnectionActions({ companyId, config, canWrite }: TelegramConnectionActionsProps) {
  const queryClient = useQueryClient();
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSuccess = async () => {
    setConfirmingDisconnect(false);
    setErrorMessage(null);
    await queryClient.invalidateQueries({ queryKey: queryKeys.channel.config(companyId) });
  };
  const handleError = (error: unknown) => {
    setErrorMessage(
      error instanceof Error && error.message
        ? error.message
        : "텔레그램 설정 변경에 실패했습니다. 잠시 후 다시 시도하세요.",
    );
  };

  const toggleMutation = useMutation({
    mutationFn: () =>
      channelApi.updateConfig(companyId, {
        botUsername: config?.botUsername ?? "",
        botTokenSecretId: config?.botTokenSecretId ?? "",
        enabled: !(config?.enabled ?? false),
      }),
    onSuccess: handleSuccess,
    onError: handleError,
  });
  const disconnectMutation = useMutation({
    mutationFn: () => channelApi.deleteConfig(companyId),
    onSuccess: handleSuccess,
    onError: handleError,
  });

  if (!config) return null;

  const busy = toggleMutation.isPending || disconnectMutation.isPending;
  const hasCredentials = Boolean(config.botUsername?.trim() && config.botTokenSecretId?.trim());
  const toggleDisabled = !canWrite || !hasCredentials || busy;
  const disconnectDisabled = !canWrite || busy;

  return (
    <section aria-label="텔레그램 연결 제어" className="space-y-3 rounded-xl border border-border bg-muted/40 p-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-xs font-semibold text-foreground">수신 상태 제어</p>
          <p className="text-pretty text-xs leading-5 text-muted-foreground">
            일시중지하면 새 메시지 수신이 멈추며, 다시 켜면 즉시 재개됩니다.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          disabled={toggleDisabled}
          onClick={() => toggleMutation.mutate()}
          className={cn(
            "inline-flex h-7 shrink-0 items-center gap-2 rounded-full border px-2.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50",
            config.enabled
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
          )}
        >
          <span>{toggleMutation.isPending ? "변경 중..." : config.enabled ? "수신 활성" : "일시중지됨"}</span>
          <span aria-hidden="true" className={cn("size-2.5 rounded-full", config.enabled ? "bg-emerald-500" : "bg-amber-500")} />
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <p className="min-w-0 flex-1 text-pretty text-xs leading-5 text-muted-foreground">
          연결을 해제하면 이 회사에 저장된 텔레그램 봇 설정이 삭제됩니다.
        </p>
        {!confirmingDisconnect ? (
          <button
            type="button"
            disabled={disconnectDisabled}
            onClick={() => setConfirmingDisconnect(true)}
            className={cn(BUTTON_BASE, DANGER_BUTTON)}
          >
            {BOT_CTA.disconnectDevice}
          </button>
        ) : (
          <div role="group" aria-label="텔레그램 연결 해제 확인" className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-amber-700 dark:text-amber-300">
              텔레그램 연결을 해제하고 저장된 설정을 삭제할까요?
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmingDisconnect(false)}
              className={cn(BUTTON_BASE, NEUTRAL_BUTTON)}
            >
              {BOT_CTA.cancel}
            </button>
            <button
              type="button"
              disabled={disconnectDisabled}
              onClick={() => disconnectMutation.mutate()}
              className={cn(BUTTON_BASE, DANGER_BUTTON)}
            >
              {disconnectMutation.isPending ? "해제 중..." : "연결 해제 확인"}
            </button>
          </div>
        )}
      </div>

      {errorMessage && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage}
        </p>
      )}
    </section>
  );
}
