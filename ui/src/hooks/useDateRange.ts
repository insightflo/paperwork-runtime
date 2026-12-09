import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type DatePreset = "mtd" | "7d" | "30d" | "ytd" | "all" | "custom";

export const PRESET_LABELS: Record<DatePreset, string> = {
  mtd: "Month to Date", "7d": "Last 7 Days", "30d": "Last 30 Days", ytd: "Year to Date", all: "All Time", custom: "Custom",
};
export const PRESET_KEYS: DatePreset[] = ["mtd", "7d", "30d", "ytd", "all", "custom"];

const VALID_PRESETS = new Set<string>(PRESET_KEYS);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DateRangeUrlState {
  preset: DatePreset;
  customFrom: string;
  customTo: string;
}

function toSearchParams(search: string | URLSearchParams): URLSearchParams {
  return new URLSearchParams(search instanceof URLSearchParams ? search.toString() : search);
}

function sanitizeDateInput(raw: string | null): string {
  const trimmed = raw?.trim() ?? "";
  return ISO_DATE_RE.test(trimmed) ? trimmed : "";
}

export function parseDateRangeFromSearch(search: string | URLSearchParams): DateRangeUrlState {
  const params = toSearchParams(search);
  const rawPeriod = params.get("period")?.trim() ?? "";
  const preset: DatePreset = VALID_PRESETS.has(rawPeriod) ? (rawPeriod as DatePreset) : "mtd";
  if (preset !== "custom") return { preset, customFrom: "", customTo: "" };
  return { preset, customFrom: sanitizeDateInput(params.get("from")), customTo: sanitizeDateInput(params.get("to")) };
}

export function serializeDateRangeToSearch(
  state: DateRangeUrlState,
  existingSearch: string | URLSearchParams = "",
): URLSearchParams {
  const params = toSearchParams(existingSearch);
  params.delete("period");
  params.delete("from");
  params.delete("to");
  if (state.preset !== "mtd" && VALID_PRESETS.has(state.preset)) {
    params.set("period", state.preset);
  }
  if (state.preset === "custom") {
    const cleanFrom = sanitizeDateInput(state.customFrom);
    const cleanTo = sanitizeDateInput(state.customTo);
    if (cleanFrom) params.set("from", cleanFrom);
    if (cleanTo) params.set("to", cleanTo);
  }
  return params;
}

function replaceDateRangeInUrl(state: DateRangeUrlState): void {
  if (typeof window === "undefined") return;
  const query = serializeDateRangeToSearch(state, window.location.search).toString();
  const nextUrl = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl === currentUrl) return;
  try {
    window.history.replaceState(window.history.state, "", nextUrl);
  } catch {
    // Ignore history restrictions in sandboxed environments.
  }
}

function computeRange(preset: DatePreset): { from: string; to: string } {
  const now = new Date();
  const to = now.toISOString();
  switch (preset) {
    case "mtd":
      return { from: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(), to };
    case "7d":
      return { from: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7, 0, 0, 0, 0).toISOString(), to };
    case "30d":
      return { from: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30, 0, 0, 0, 0).toISOString(), to };
    case "ytd":
      return { from: new Date(now.getFullYear(), 0, 1).toISOString(), to };
    case "all":
    case "custom":
      return { from: "", to: "" };
  }
}

function floorToMinute(d: Date): string {
  const floored = new Date(d);
  floored.setSeconds(0, 0);
  return floored.toISOString();
}

export interface UseDateRangeResult {
  preset: DatePreset;
  setPreset: (p: DatePreset) => void;
  customFrom: string;
  setCustomFrom: (v: string) => void;
  customTo: string;
  setCustomTo: (v: string) => void;
  from: string;
  to: string;
  customReady: boolean;
}

export function useDateRange(): UseDateRangeResult {
  const [state, setState] = useState<DateRangeUrlState>(() =>
    parseDateRangeFromSearch(typeof window !== "undefined" ? window.location.search : ""),
  );
  const prevStateRef = useRef(state);
  const skipNextSyncRef = useRef(false);

  const setPreset = useCallback((preset: DatePreset) => {
    setState((prev) => (prev.preset === preset ? prev : { ...prev, preset }));
  }, []);
  const setCustomFrom = useCallback((customFrom: string) => {
    setState((prev) => (prev.customFrom === customFrom ? prev : { ...prev, customFrom }));
  }, []);
  const setCustomTo = useCallback((customTo: string) => {
    setState((prev) => (prev.customTo === customTo ? prev : { ...prev, customTo }));
  }, []);

  useEffect(() => {
    if (prevStateRef.current === state) return;
    prevStateRef.current = state;
    if (skipNextSyncRef.current) {
      skipNextSyncRef.current = false;
      return;
    }
    replaceDateRangeInUrl(state);
  }, [state]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const next = parseDateRangeFromSearch(window.location.search);
      setState((prev) => {
        if (prev.preset === next.preset && prev.customFrom === next.customFrom && prev.customTo === next.customTo) {
          return prev;
        }
        skipNextSyncRef.current = true;
        return next;
      });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [minuteTick, setMinuteTick] = useState(() => floorToMinute(new Date()));
  useEffect(() => {
    const now = new Date();
    const msToNextMinute = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
    const timeout = setTimeout(() => {
      setMinuteTick(floorToMinute(new Date()));
      intervalRef.current = setInterval(() => setMinuteTick(floorToMinute(new Date())), 60_000);
    }, msToNextMinute);
    return () => {
      clearTimeout(timeout);
      if (intervalRef.current != null) clearInterval(intervalRef.current);
    };
  }, []);

  const { preset, customFrom, customTo } = state;
  const { from, to } = useMemo(() => {
    if (preset !== "custom") return computeRange(preset);
    const fromDate = customFrom ? new Date(`${customFrom}T00:00:00`) : null;
    const toDate = customTo ? new Date(`${customTo}T23:59:59.999`) : null;
    return {
      from: fromDate && !Number.isNaN(fromDate.getTime()) ? fromDate.toISOString() : "",
      to: toDate && !Number.isNaN(toDate.getTime()) ? toDate.toISOString() : "",
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset, customFrom, customTo, minuteTick]);

  const customReady = preset !== "custom" || (!!customFrom && !!customTo);
  return { preset, setPreset, customFrom, setCustomFrom, customTo, setCustomTo, from, to, customReady };
}
