import { useCallback, useEffect, useRef, useState } from "react";
import {
  readPaperworkStorageItem,
  removePaperworkStorageItem,
  writePaperworkStorageItem,
} from "../../lib/storage-keys";

export const ISSUE_DRAFT_KEY = "paperwork:issue-draft";
export const DRAFT_DEBOUNCE_MS = 800;

export interface IssueDraft {
  title: string;
  description: string;
  status: string;
  priority: string;
  assigneeValue: string;
  assigneeId?: string;
  projectId: string;
  projectWorkspaceId?: string;
  assigneeModelOverride: string;
  assigneeThinkingEffort: string;
  assigneeChrome: boolean;
  executionWorkspaceMode?: string;
  selectedExecutionWorkspaceId?: string;
  useIsolatedExecutionWorkspace?: boolean;
  stagedFileNames?: string[];
  companyId?: string;
  savedAt?: number;
}

export function getIssueDraftKey(companyId: string | null | undefined): string {
  return companyId ? `${ISSUE_DRAFT_KEY}:${companyId}` : ISSUE_DRAFT_KEY;
}

export function hasDraftContent(draft: Partial<IssueDraft> | null | undefined): boolean {
  if (!draft) return false;
  if (typeof draft.title === "string" && draft.title.trim().length > 0) return true;
  if (typeof draft.description === "string" && draft.description.trim().length > 0) return true;
  if (Array.isArray(draft.stagedFileNames) && draft.stagedFileNames.length > 0) return true;
  return Boolean(
    draft.priority ||
      draft.assigneeValue ||
      draft.assigneeId ||
      draft.projectId ||
      draft.assigneeModelOverride ||
      draft.assigneeThinkingEffort ||
      draft.assigneeChrome ||
      draft.selectedExecutionWorkspaceId ||
      (draft.executionWorkspaceMode && draft.executionWorkspaceMode !== "shared_workspace") ||
      (draft.status && draft.status !== "todo"),
  );
}

function parseDraftJson(raw: string | null): IssueDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as IssueDraft;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function loadIssueDraft(companyId: string | null | undefined): IssueDraft | null {
  const scoped = parseDraftJson(readPaperworkStorageItem(getIssueDraftKey(companyId)));
  if (scoped) return scoped;
  if (!companyId) return null;
  const legacyUnscoped = parseDraftJson(readPaperworkStorageItem(ISSUE_DRAFT_KEY));
  if (!legacyUnscoped || (legacyUnscoped.companyId && legacyUnscoped.companyId !== companyId)) {
    return null;
  }
  return legacyUnscoped;
}

export function saveIssueDraft(companyId: string | null | undefined, draft: IssueDraft): void {
  const payload: IssueDraft = {
    ...draft,
    companyId: companyId ?? draft.companyId,
    savedAt: draft.savedAt ?? Date.now(),
  };
  writePaperworkStorageItem(getIssueDraftKey(companyId), JSON.stringify(payload));
}

export function clearIssueDraft(companyId: string | null | undefined): void {
  removePaperworkStorageItem(getIssueDraftKey(companyId));
  if (companyId) {
    const legacyUnscoped = parseDraftJson(readPaperworkStorageItem(ISSUE_DRAFT_KEY));
    if (legacyUnscoped && (!legacyUnscoped.companyId || legacyUnscoped.companyId === companyId)) {
      removePaperworkStorageItem(ISSUE_DRAFT_KEY);
    }
  }
}

export function formatDraftTimestamp(savedAt: number | undefined): string {
  if (!savedAt || !Number.isFinite(savedAt)) return "just now";
  try {
    return new Date(savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "just now";
  }
}

export function useNewIssueDraft({
  companyId,
  debounceMs = DRAFT_DEBOUNCE_MS,
}: {
  companyId: string | null | undefined;
  debounceMs?: number;
}) {
  const [restoredAt, setRestoredAt] = useState<number | null>(null);
  const [hasSavedDraft, setHasSavedDraft] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelPendingSave = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const syncSavedState = useCallback(
    (targetCompanyId: string | null | undefined = companyId) => {
      const existing = loadIssueDraft(targetCompanyId);
      setHasSavedDraft(hasDraftContent(existing));
      return existing;
    },
    [companyId],
  );

  const scheduleSave = useCallback(
    (draft: IssueDraft, targetCompanyId: string | null | undefined = companyId) => {
      cancelPendingSave();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (hasDraftContent(draft)) {
          saveIssueDraft(targetCompanyId, { ...draft, savedAt: Date.now() });
          setHasSavedDraft(true);
        }
      }, debounceMs);
    },
    [cancelPendingSave, companyId, debounceMs],
  );

  const clearDraft = useCallback(
    (targetCompanyId: string | null | undefined = companyId) => {
      cancelPendingSave();
      clearIssueDraft(targetCompanyId);
      setRestoredAt(null);
      setHasSavedDraft(false);
    },
    [cancelPendingSave, companyId],
  );

  const markRestored = useCallback((savedAt: number | undefined) => {
    setRestoredAt(savedAt ?? Date.now());
    setHasSavedDraft(true);
  }, []);

  const dismissRestoredBanner = useCallback(() => setRestoredAt(null), []);

  useEffect(() => cancelPendingSave, [cancelPendingSave]);

  return {
    restoredAt,
    hasSavedDraft,
    scheduleSave,
    cancelPendingSave,
    clearDraft,
    syncSavedState,
    markRestored,
    dismissRestoredBanner,
  };
}
