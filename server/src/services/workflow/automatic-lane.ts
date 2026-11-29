export interface SelfSchedulingLane {
  stop(): void;
  isActive(): boolean;
}

export interface SelfSchedulingLaneOptions {
  intervalMs: number;
  initialDelayMs?: number;
  isCurrent: () => boolean;
  trackTask: <T>(task: Promise<T>) => Promise<T>;
  run: () => Promise<void>;
  onError: (error: unknown) => void;
}

export function createSelfSchedulingLane(options: SelfSchedulingLaneOptions): SelfSchedulingLane {
  const intervalMs = Math.max(1, options.intervalMs);
  const initialDelayMs = Math.max(0, Math.min(options.initialDelayMs ?? intervalMs, intervalMs));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let active = false;

  function arm(delayMs: number): void {
    if (!active || !options.isCurrent()) return;
    timer = setTimeout(fire, delayMs);
    timer.unref?.();
  }

  function fire(): void {
    timer = null;
    if (!active || !options.isCurrent()) return;
    const task = Promise.resolve()
      .then(options.run)
      .catch(options.onError)
      .finally(() => {
        if (active && options.isCurrent()) arm(intervalMs);
      });
    options.trackTask(task);
  }

  active = true;
  arm(initialDelayMs);

  return {
    stop() {
      active = false;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    isActive() {
      return active;
    },
  };
}
