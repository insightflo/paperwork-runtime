import { useCallback, useEffect, useMemo, useState } from "react";
import { readPaperworkStorageItem, writePaperworkStorageItem } from "../lib/storage-keys";

function storageKeyFor(scope: string, companyId: string | null | undefined): string | null {
  return companyId ? `paperwork.${scope}.${companyId}` : null;
}

function readCollapsedMap<K extends string>(
  key: string | null,
  sectionIds: readonly K[],
  defaults?: Partial<Record<K, boolean>>,
): Record<K, boolean> {
  const base = {} as Record<K, boolean>;
  for (const id of sectionIds) base[id] = Boolean(defaults?.[id]);
  if (!key) return base;
  try {
    const raw = readPaperworkStorageItem(key);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    if (parsed && typeof parsed === "object") {
      for (const id of sectionIds) if (typeof parsed[id] === "boolean") base[id] = parsed[id];
    }
  } catch { /* ignore malformed storage */ }
  return base;
}

export function usePersistedCompanyValue<T extends string>(
  companyId: string | null | undefined,
  scope: string,
  defaultValue: T,
  allowed?: readonly T[],
): [T, (next: T) => void] {
  const key = storageKeyFor(scope, companyId);
  const allowedKey = allowed ? allowed.join("\0") : "";
  const read = useCallback((): T => {
    if (!key) return defaultValue;
    const raw = readPaperworkStorageItem(key);
    if (raw !== null && (!allowed || (allowed as readonly string[]).includes(raw))) return raw as T;
    return defaultValue;
  }, [key, defaultValue, allowedKey]);

  const [value, setValueState] = useState<T>(read);
  useEffect(() => { setValueState(read()); }, [read]);

  const setValue = useCallback((next: T) => {
    setValueState(next);
    if (key) writePaperworkStorageItem(key, next);
  }, [key]);
  return [value, setValue];
}

export function usePersistedCollapsible<K extends string>(
  companyId: string | null | undefined,
  scope: string,
  sectionIds: readonly K[],
  defaultCollapsed?: Partial<Record<K, boolean>>,
) {
  const key = storageKeyFor(`collapsible.${scope}`, companyId);
  const idsKey = sectionIds.join("\0");
  const [collapsed, setCollapsed] = useState<Record<K, boolean>>(() => readCollapsedMap(key, sectionIds, defaultCollapsed));
  useEffect(() => { setCollapsed(readCollapsedMap(key, sectionIds, defaultCollapsed)); }, [key, idsKey]);

  const update = useCallback((fn: (prev: Record<K, boolean>) => Record<K, boolean>) => {
    setCollapsed((prev) => {
      const next = fn(prev);
      if (key) writePaperworkStorageItem(key, JSON.stringify(next));
      return next;
    });
  }, [key]);

  const toggle = useCallback((id: K) => update((p) => ({ ...p, [id]: !p[id] })), [update]);
  const setSectionCollapsed = useCallback((id: K, v: boolean) => update((p) => ({ ...p, [id]: v })), [update]);
  const setAll = useCallback((v: boolean) => update(() => Object.fromEntries(sectionIds.map((id) => [id, v])) as Record<K, boolean>), [idsKey, update]);
  const expandAll = useCallback(() => setAll(false), [setAll]);
  const collapseAll = useCallback(() => setAll(true), [setAll]);
  const isCollapsed = useCallback((id: K) => Boolean(collapsed[id]), [collapsed]);
  const collapsedCount = useMemo(() => sectionIds.filter((id) => Boolean(collapsed[id])).length, [collapsed, idsKey]);
  const allCollapsed = sectionIds.length > 0 && collapsedCount === sectionIds.length;
  return { collapsed, isCollapsed, toggle, setSectionCollapsed, expandAll, collapseAll, allCollapsed, collapsedCount };
}
