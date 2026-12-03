export type ThinAdapterOutputStream = "stdout" | "stderr";

export type ThinAdapterActivityCallback = (
  signal?: string,
) => void | Promise<void>;

export interface ThrottledOutputActivityOptions {
  intervalMs?: number;
  now?: () => number;
}

const DEFAULT_ACTIVITY_INTERVAL_MS = 5_000;

function normalizeSignal(streamOrSignal: ThinAdapterOutputStream | string): string {
  if (streamOrSignal === "stdout") return "stdout_chunk";
  if (streamOrSignal === "stderr") return "stderr_chunk";
  return streamOrSignal;
}

/**
 * Create a throttled `onActivity` emitter for child stdout/stderr chunk signals.
 * Never throws or drops logs when `onActivity` is missing or slow.
 */
export function createThrottledOutputActivityEmitter(
  onActivity: ThinAdapterActivityCallback | undefined,
  intervalMsOrOptions: number | ThrottledOutputActivityOptions = DEFAULT_ACTIVITY_INTERVAL_MS,
): (streamOrSignal: ThinAdapterOutputStream | string, suppress?: boolean) => Promise<void> {
  const options =
    typeof intervalMsOrOptions === "number"
      ? { intervalMs: intervalMsOrOptions }
      : intervalMsOrOptions;
  const intervalMs =
    typeof options.intervalMs === "number" && Number.isFinite(options.intervalMs) && options.intervalMs >= 0
      ? options.intervalMs
      : DEFAULT_ACTIVITY_INTERVAL_MS;
  const now = options.now ?? Date.now;
  let lastEmitMs: number | null = null;

  return async (streamOrSignal: ThinAdapterOutputStream | string, suppress = false): Promise<void> => {
    if (!onActivity || suppress) return;
    const currentMs = now();
    if (lastEmitMs !== null && currentMs - lastEmitMs < intervalMs) {
      return;
    }
    lastEmitMs = currentMs;
    await onActivity(normalizeSignal(streamOrSignal));
  };
}

/**
 * Wrap `onLog` so every stdout/stderr chunk triggers throttled activity liveness
 * without dropping log chunks even if `onActivity` fails.
 */
export function wrapOnLogWithThrottledActivity(
  onLog: (stream: ThinAdapterOutputStream, chunk: string) => Promise<void>,
  onActivity: ThinAdapterActivityCallback | undefined,
  intervalMsOrOptions: number | ThrottledOutputActivityOptions = DEFAULT_ACTIVITY_INTERVAL_MS,
): (stream: ThinAdapterOutputStream, chunk: string) => Promise<void> {
  if (!onActivity) return onLog;
  const emitActivity = createThrottledOutputActivityEmitter(onActivity, intervalMsOrOptions);
  return async (stream: ThinAdapterOutputStream, chunk: string): Promise<void> => {
    try {
      await emitActivity(stream);
    } catch {
      // Activity liveness is best-effort; never drop log output.
    }
    await onLog(stream, chunk);
  };
}
