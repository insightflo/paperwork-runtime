import { useCallback, useEffect, useRef, useState } from "react";

export interface StoredDraft<T> { data: T; savedAt: number }

export interface UseFormDraftOptions<T> {
  storageKey: string | null;
  enabled: boolean;
  value: T;
  isEmpty: (value: T) => boolean;
  onRestore: (data: T) => void;
  skipRestore?: boolean;
  debounceMs?: number;
}

export interface UseFormDraftResult {
  hasRestoredDraft: boolean;
  restoredAt: number | null;
  discardDraft: () => void;
  clearDraft: () => void;
}

function getStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch { return null; }
}

export function readStoredDraft<T>(key: string): StoredDraft<T> | null {
  try {
    const raw = getStorage()?.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDraft<T>>;
    if (!parsed || typeof parsed !== "object" || !("data" in parsed)) return null;
    return { data: parsed.data as T, savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : Date.now() };
  } catch { return null; }
}

export function writeStoredDraft<T>(key: string, data: T): boolean {
  try {
    const storage = getStorage();
    if (!storage) return false;
    storage.setItem(key, JSON.stringify({ data, savedAt: Date.now() }));
    return true;
  } catch { return false; }
}

export function removeStoredDraft(key: string): void {
  try { getStorage()?.removeItem(key); } catch { /* ignore quota or private-mode errors */ }
}

export function useFormDraft<T>({
  storageKey, enabled, value, isEmpty, onRestore, skipRestore = false, debounceMs = 0,
}: UseFormDraftOptions<T>): UseFormDraftResult {
  const [hasRestoredDraft, setHasRestoredDraft] = useState(false);
  const [restoredAt, setRestoredAt] = useState<number | null>(null);
  const valueRef = useRef(value);
  const onRestoreRef = useRef(onRestore);
  const isEmptyRef = useRef(isEmpty);
  const hydratedKeyRef = useRef<string | null>(null);
  const lastSyncedJsonRef = useRef("");
  const skipNextSaveRef = useRef(false);
  valueRef.current = value;
  onRestoreRef.current = onRestore;
  isEmptyRef.current = isEmpty;

  useEffect(() => {
    if (!enabled || !storageKey) {
      hydratedKeyRef.current = null; lastSyncedJsonRef.current = ""; skipNextSaveRef.current = false;
      setHasRestoredDraft(false); setRestoredAt(null);
      return;
    }
    if (hydratedKeyRef.current === storageKey) return;
    hydratedKeyRef.current = storageKey;
    const stored = skipRestore ? null : readStoredDraft<T>(storageKey);
    if (stored && !isEmptyRef.current(stored.data)) {
      lastSyncedJsonRef.current = JSON.stringify(stored.data); skipNextSaveRef.current = true;
      setHasRestoredDraft(true); setRestoredAt(stored.savedAt); onRestoreRef.current(stored.data);
      return;
    }
    lastSyncedJsonRef.current = ""; setHasRestoredDraft(false); setRestoredAt(null);
  }, [enabled, skipRestore, storageKey]);

  const serialized = enabled && storageKey ? JSON.stringify(value) : "";
  useEffect(() => {
    if (!enabled || !storageKey || hydratedKeyRef.current !== storageKey) return;
    if (skipNextSaveRef.current) { skipNextSaveRef.current = false; return; }
    const persist = () => {
      if (isEmptyRef.current(valueRef.current)) {
        if (lastSyncedJsonRef.current !== "") { removeStoredDraft(storageKey); lastSyncedJsonRef.current = ""; }
        setHasRestoredDraft(false); setRestoredAt(null);
        return;
      }
      if (serialized !== lastSyncedJsonRef.current && writeStoredDraft(storageKey, valueRef.current)) {
        lastSyncedJsonRef.current = serialized;
      }
    };
    if (debounceMs > 0) { const t = window.setTimeout(persist, debounceMs); return () => window.clearTimeout(t); }
    persist();
  }, [debounceMs, enabled, serialized, storageKey]);

  const clearDraft = useCallback(() => {
    if (storageKey) removeStoredDraft(storageKey);
    lastSyncedJsonRef.current = ""; setHasRestoredDraft(false); setRestoredAt(null);
  }, [storageKey]);

  return { hasRestoredDraft, restoredAt, discardDraft: clearDraft, clearDraft };
}
