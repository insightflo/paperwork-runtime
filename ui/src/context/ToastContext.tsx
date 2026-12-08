import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type ToastTone = "info" | "success" | "warn" | "error";

export type ToastAction =
  | { label: string; href: string; onClick?: never }
  | { label: string; onClick: () => void; href?: never };

export interface ToastInput {
  id?: string;
  dedupeKey?: string;
  title: string;
  body?: string;
  tone?: ToastTone;
  ttlMs?: number;
  action?: ToastAction;
}

export interface ToastItem {
  id: string;
  title: string;
  body?: string;
  tone: ToastTone;
  ttlMs: number;
  action?: ToastAction;
  createdAt: number;
}

interface ToastContextValue {
  toasts: ToastItem[];
  pushToast: (input: ToastInput) => string | null;
  dismissToast: (id: string) => void;
  pauseToast: (id: string) => void;
  resumeToast: (id: string) => void;
  clearToasts: () => void;
}

interface ToastTimerState {
  timeoutId: number | null;
  remainingMs: number;
  startedAt: number | null;
  paused: boolean;
}

const DEFAULT_TTL_BY_TONE: Record<ToastTone, number> = {
  info: 4000,
  success: 3500,
  warn: 8000,
  error: 10000,
};
const MIN_TTL_MS = 1500;
const MAX_TTL_MS = 15000;
const MAX_TOASTS = 5;
const DEDUPE_WINDOW_MS = 3500;
const DEDUPE_MAX_AGE_MS = 20000;

const ToastContext = createContext<ToastContextValue | null>(null);

function normalizeTtl(value: number | undefined, tone: ToastTone) {
  const fallback = DEFAULT_TTL_BY_TONE[tone];
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, Math.floor(value)));
}

function generateToastId() {
  return `toast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function getActionDedupeKey(action: ToastAction | undefined): string {
  if (!action) return "";
  return "href" in action && typeof action.href === "string" ? action.href : action.label;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef(new Map<string, ToastTimerState>());
  const dedupeRef = useRef(new Map<string, number>());

  const clearTimer = useCallback((id: string) => {
    const state = timersRef.current.get(id);
    if (!state) return;
    if (state.timeoutId !== null) window.clearTimeout(state.timeoutId);
    timersRef.current.delete(id);
  }, []);

  const clearAllTimers = useCallback(() => {
    for (const state of timersRef.current.values()) {
      if (state.timeoutId !== null) window.clearTimeout(state.timeoutId);
    }
    timersRef.current.clear();
  }, []);

  const dismissToast = useCallback(
    (id: string) => {
      clearTimer(id);
      setToasts((prev) => prev.filter((toast) => toast.id !== id));
    },
    [clearTimer],
  );

  const scheduleTimer = useCallback(
    (id: string, delayMs: number) => {
      const existing = timersRef.current.get(id);
      if (existing?.timeoutId !== null && existing?.timeoutId !== undefined) {
        window.clearTimeout(existing.timeoutId);
      }
      const remainingMs = Math.max(0, delayMs);
      if (remainingMs === 0) {
        dismissToast(id);
        return;
      }
      const timeoutId = window.setTimeout(() => dismissToast(id), remainingMs);
      timersRef.current.set(id, { timeoutId, remainingMs, startedAt: Date.now(), paused: false });
    },
    [dismissToast],
  );

  const pauseToast = useCallback((id: string) => {
    const state = timersRef.current.get(id);
    if (!state || state.paused) return;
    if (state.timeoutId !== null) window.clearTimeout(state.timeoutId);
    const elapsed = state.startedAt !== null ? Math.max(0, Date.now() - state.startedAt) : 0;
    timersRef.current.set(id, {
      timeoutId: null,
      remainingMs: Math.max(0, state.remainingMs - elapsed),
      startedAt: null,
      paused: true,
    });
  }, []);

  const resumeToast = useCallback(
    (id: string) => {
      const state = timersRef.current.get(id);
      if (!state || !state.paused) return;
      scheduleTimer(id, state.remainingMs);
    },
    [scheduleTimer],
  );

  const clearToasts = useCallback(() => {
    clearAllTimers();
    setToasts([]);
  }, [clearAllTimers]);

  const pushToast = useCallback(
    (input: ToastInput) => {
      const now = Date.now();
      const tone = input.tone ?? "info";
      const ttlMs = normalizeTtl(input.ttlMs, tone);
      const dedupeKey =
        input.dedupeKey ??
        input.id ??
        `${tone}|${input.title}|${input.body ?? ""}|${getActionDedupeKey(input.action)}`;

      for (const [key, ts] of dedupeRef.current.entries()) {
        if (now - ts > DEDUPE_MAX_AGE_MS) dedupeRef.current.delete(key);
      }
      const lastSeen = dedupeRef.current.get(dedupeKey);
      if (lastSeen && now - lastSeen < DEDUPE_WINDOW_MS) return null;
      dedupeRef.current.set(dedupeKey, now);

      const id = input.id ?? generateToastId();
      clearTimer(id);

      setToasts((prev) => {
        const nextToast: ToastItem = {
          id,
          title: input.title,
          body: input.body,
          tone,
          ttlMs,
          action: input.action,
          createdAt: now,
        };
        const combined = [nextToast, ...prev.filter((toast) => toast.id !== id)];
        for (const evicted of combined.slice(MAX_TOASTS)) clearTimer(evicted.id);
        return combined.slice(0, MAX_TOASTS);
      });

      scheduleTimer(id, ttlMs);
      return id;
    },
    [clearTimer, scheduleTimer],
  );

  useEffect(() => clearAllTimers, [clearAllTimers]);

  const value = useMemo<ToastContextValue>(
    () => ({ toasts, pushToast, dismissToast, pauseToast, resumeToast, clearToasts }),
    [toasts, pushToast, dismissToast, pauseToast, resumeToast, clearToasts],
  );

  return <ToastContext.Provider value={value}>{children}</ToastContext.Provider>;
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) throw new Error("useToast must be used within a ToastProvider");
  return context;
}

export function useOptionalToast() {
  return useContext(ToastContext);
}
