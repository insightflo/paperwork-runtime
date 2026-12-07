import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { channelApi, type ChannelConfig } from "../api/channel";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";

const BUTTON_BASE =
  "rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50";
const NEUTRAL_BUTTON =
  "border-border bg-background text-foreground hover:bg-muted";
const DANGER_BUTTON =
  "border-rose-500/30 bg-rose-500/10 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300";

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
    setErrorMessage(error instanceof Error ? error.message : "Telegram action failed");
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
    <section aria-label="Telegram connection controls" className="space-y-3 rounded-xl border border-border bg-muted/40 p-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-xs font-semibold text-foreground">Connection controls</p>
          <p className="text-xs leading-5 text-muted-foreground">
            Disabling stops live polling and outbound messages immediately. Re-enabling updates the saved configuration; live polling resumes on the next runtime start.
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
          <span>{toggleMutation.isPending ? "Updating..." : config.enabled ? "Enabled" : "Disabled"}</span>
          <span aria-hidden className={cn("h-3 w-3 rounded-full", config.enabled ? "bg-emerald-500" : "bg-amber-500")} />
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
          Disconnect removes the saved Telegram configuration for this company.
        </p>
        {!confirmingDisconnect ? (
          <button
            type="button"
            disabled={disconnectDisabled}
            onClick={() => setConfirmingDisconnect(true)}
            className={cn(BUTTON_BASE, DANGER_BUTTON)}
          >
            Disconnect
          </button>
        ) : (
          <div role="group" aria-label="Confirm Telegram disconnect" className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-amber-700 dark:text-amber-300">
              Disconnect Telegram and delete the saved configuration?
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmingDisconnect(false)}
              className={cn(BUTTON_BASE, NEUTRAL_BUTTON)}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={disconnectDisabled}
              onClick={() => disconnectMutation.mutate()}
              className={cn(BUTTON_BASE, DANGER_BUTTON)}
            >
              {disconnectMutation.isPending ? "Disconnecting..." : "Confirm Disconnect"}
            </button>
          </div>
        )}
      </div>

      {errorMessage && (
        <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">
          {errorMessage}
        </p>
      )}
    </section>
  );
}
