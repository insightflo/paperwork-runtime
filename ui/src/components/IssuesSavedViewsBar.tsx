import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { Bookmark, Check, Pencil, Plus, Trash2, X } from "lucide-react";
import type { AuthSession } from "../api/auth";
import { useCompany } from "../context/CompanyContext";
import { useOptionalToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { matchesPaperworkStorageEventKey } from "@/lib/storage-keys";
import { cn } from "../lib/utils";
import type { IssuesSyncableViewState } from "../lib/issues-url-sync";
import {
  BUILT_IN_ISSUE_PRESETS, createSavedIssueView, deleteSavedIssueView, isBuiltInPresetActive,
  isSavedViewActive, loadSavedIssueViews, persistSavedIssueViews, renameSavedIssueView,
  savedViewToPatch, savedViewsStorageKey, toggleBuiltInPresetPatch, type SavedIssueView,
} from "../lib/issues-saved-views";

const FALLBACK_QUERY_CLIENT_CTX = createContext<QueryClient | undefined>(undefined);
const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const INSET_FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

type EditorState = { mode: "create" } | { mode: "rename"; id: string };

function useOptionalCompanyId(override?: string | null): string | null {
  let contextCompanyId: string | null = null;
  try {
    contextCompanyId = useCompany()?.selectedCompanyId ?? null;
  } catch {
    contextCompanyId = null;
  }
  return override !== undefined ? override : contextCompanyId;
}

function readSessionUserId(client: QueryClient | undefined): string | null {
  const session = client?.getQueryData<AuthSession | null>(queryKeys.auth.session);
  return session?.user?.id ?? session?.session?.userId ?? null;
}

function useOptionalCurrentUserId(override?: string | null): string | null {
  const queryClient = useContext(QueryClientContext ?? FALLBACK_QUERY_CLIENT_CTX);
  const [userId, setUserId] = useState<string | null>(() => readSessionUserId(queryClient));

  useEffect(() => {
    setUserId(readSessionUserId(queryClient));
    if (!queryClient) return;
    return queryClient.getQueryCache().subscribe((event) => {
      if (event?.query?.queryKey?.[0] === "auth") setUserId(readSessionUserId(queryClient));
    });
  }, [queryClient]);

  return override !== undefined ? override : userId;
}

interface InlineNameFormProps {
  groupLabel: string;
  inputLabel: string;
  placeholder?: string;
  value: string;
  error: string | null;
  confirmLabel: string;
  cancelLabel: string;
  compactIcons?: boolean;
  onChange: (next: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

function InlineNameForm({
  groupLabel, inputLabel, placeholder, value, error, confirmLabel, cancelLabel,
  compactIcons = false, onChange, onConfirm, onCancel,
}: InlineNameFormProps) {
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    if (compactIcons) inputRef.current?.select();
  }, [compactIcons]);

  useEffect(() => {
    if (error) inputRef.current?.focus();
  }, [error]);

  return (
    <div className="inline-flex flex-wrap items-center gap-1" role="group" aria-label={groupLabel}>
      <input
        ref={inputRef} type="text" aria-label={inputLabel} placeholder={placeholder} value={value}
        aria-invalid={error ? "true" : undefined} aria-describedby={error ? errorId : undefined}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); onConfirm(); }
          else if (e.key === "Escape") { e.preventDefault(); onCancel(); }
        }}
        className={cn(
          `h-7 rounded-md border border-input bg-card px-2 text-xs text-foreground placeholder:text-muted-foreground ${FOCUS_RING}`,
          compactIcons ? "w-36" : "w-40",
        )}
      />
      <button
        type="button" aria-label={compactIcons ? confirmLabel : undefined} onClick={onConfirm}
        className={compactIcons
          ? `inline-flex size-7 items-center justify-center rounded-md border border-border bg-card text-foreground transition-colors hover:bg-muted ${FOCUS_RING}`
          : `inline-flex h-7 items-center rounded-md border border-primary bg-primary px-2 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 ${FOCUS_RING}`}
      >
        {compactIcons ? <Check className="size-3.5" aria-hidden="true" /> : confirmLabel}
      </button>
      <button
        type="button" aria-label={cancelLabel} onClick={onCancel}
        className={compactIcons
          ? `inline-flex size-7 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ${FOCUS_RING}`
          : `inline-flex h-7 items-center rounded-md border border-border bg-card px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ${FOCUS_RING}`}
      >
        {compactIcons ? <X className="size-3.5" aria-hidden="true" /> : "Cancel"}
      </button>
      {error && <span id={errorId} role="alert" className="text-xs text-destructive">{error}</span>}
    </div>
  );
}

export interface IssuesSavedViewsBarProps {
  viewState: IssuesSyncableViewState;
  onUpdateView: (patch: Partial<IssuesSyncableViewState>) => void;
  companyId?: string | null;
  currentUserId?: string | null;
}

export function IssuesSavedViewsBar({
  viewState, onUpdateView, companyId, currentUserId,
}: IssuesSavedViewsBarProps) {
  const resolvedCompanyId = useOptionalCompanyId(companyId);
  const resolvedUserId = useOptionalCurrentUserId(currentUserId);
  const toast = useOptionalToast();

  const [savedViews, setSavedViews] = useState<SavedIssueView[]>(() => loadSavedIssueViews(resolvedCompanyId));
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const saveTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setSavedViews(loadSavedIssueViews(resolvedCompanyId));
    setEditor(null);
    setError(null);
  }, [resolvedCompanyId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const key = savedViewsStorageKey(resolvedCompanyId);
    const onStorage = (event: StorageEvent) => {
      if (matchesPaperworkStorageEventKey(event.key, key)) setSavedViews(loadSavedIssueViews(resolvedCompanyId));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [resolvedCompanyId]);

  const visiblePresets = useMemo(
    () => BUILT_IN_ISSUE_PRESETS.filter((p) => !p.requiresCurrentUser || Boolean(resolvedUserId)),
    [resolvedUserId],
  );

  const closeEditor = useCallback((restoreSaveFocus = false) => {
    setEditor(null);
    setDraft("");
    setError(null);
    if (restoreSaveFocus) saveTriggerRef.current?.focus();
  }, []);

  const commitEditor = useCallback(() => {
    if (!editor) return;
    if (editor.mode === "create") {
      const result = createSavedIssueView(savedViews, draft, viewState);
      if (!result.created) { setError(result.error ?? "Unable to save view."); return; }
      setSavedViews(result.views);
      persistSavedIssueViews(resolvedCompanyId, result.views);
      toast?.pushToast({ title: `Saved view "${result.created.name}"`, tone: "success" });
      closeEditor(true);
      return;
    }
    const result = renameSavedIssueView(savedViews, editor.id, draft);
    if (!result.renamed) { setError(result.error ?? "Unable to rename view."); return; }
    setSavedViews(result.views);
    persistSavedIssueViews(resolvedCompanyId, result.views);
    closeEditor(false);
  }, [closeEditor, draft, editor, resolvedCompanyId, savedViews, toast, viewState]);

  const handleDelete = useCallback((view: SavedIssueView) => {
    const next = deleteSavedIssueView(savedViews, view.id);
    setSavedViews(next);
    persistSavedIssueViews(resolvedCompanyId, next);
    if (editor?.mode === "rename" && editor.id === view.id) closeEditor(false);
    toast?.pushToast({ title: `Deleted view "${view.name}"`, tone: "info" });
  }, [closeEditor, editor, resolvedCompanyId, savedViews, toast]);

  return (
    <div className="flex flex-wrap items-center gap-1.5 tabular-nums" role="region" aria-label="Saved views and quick filters">
      {visiblePresets.map((preset) => {
        const active = isBuiltInPresetActive(preset, viewState);
        return (
          <button
            key={preset.id} type="button" aria-pressed={active}
            onClick={() => onUpdateView(toggleBuiltInPresetPatch(preset, viewState))}
            className={cn(
              `inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs transition-colors ${FOCUS_RING}`,
              active
                ? "border-primary bg-primary font-medium text-primary-foreground"
                : "border-border bg-card text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <span className="truncate">{preset.label}</span>
          </button>
        );
      })}

      {savedViews.length > 0 && <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" />}

      {savedViews.map((view) => {
        const active = isSavedViewActive(view, viewState);
        if (editor?.mode === "rename" && editor.id === view.id) {
          return (
            <InlineNameForm
              key={view.id} compactIcons groupLabel={`Rename ${view.name}`}
              inputLabel={`Rename saved view ${view.name}`} value={draft} error={error}
              confirmLabel={`Confirm rename ${view.name}`} cancelLabel="Cancel rename"
              onChange={(next) => { setDraft(next); if (error) setError(null); }}
              onConfirm={commitEditor} onCancel={() => closeEditor(false)}
            />
          );
        }

        return (
          <div
            key={view.id}
            className={cn(
              "inline-flex h-7 items-center overflow-hidden rounded-full border text-xs transition-colors",
              active ? "border-primary/40 bg-primary/10 text-foreground" : "border-border bg-card text-muted-foreground",
            )}
          >
            <button
              type="button" aria-pressed={active}
              onClick={() => onUpdateView(savedViewToPatch(view, viewState))}
              className={cn(
                `inline-flex h-full items-center gap-1 px-2.5 transition-colors ${INSET_FOCUS}`,
                active ? "font-medium text-foreground" : "hover:bg-muted/60 hover:text-foreground",
              )}
            >
              <Bookmark className="size-3 shrink-0" aria-hidden="true" />
              <span className="max-w-36 truncate">{view.name}</span>
            </button>
            <button
              type="button" aria-label={`Rename saved view ${view.name}`}
              onClick={() => { setEditor({ mode: "rename", id: view.id }); setDraft(view.name); setError(null); }}
              className={`inline-flex h-full items-center justify-center px-1.5 text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground ${INSET_FOCUS}`}
            >
              <Pencil className="size-3" aria-hidden="true" />
            </button>
            <button
              type="button" aria-label={`Delete saved view ${view.name}`}
              onClick={() => handleDelete(view)}
              className={`inline-flex h-full items-center justify-center pl-1 pr-2 text-muted-foreground transition-colors hover:bg-muted/70 hover:text-destructive ${INSET_FOCUS}`}
            >
              <Trash2 className="size-3" aria-hidden="true" />
            </button>
          </div>
        );
      })}

      {editor?.mode === "create" ? (
        <InlineNameForm
          groupLabel="Save current view" inputLabel="Saved view name" placeholder="View name..."
          value={draft} error={error} confirmLabel="Save" cancelLabel="Cancel saving view"
          onChange={(next) => { setDraft(next); if (error) setError(null); }}
          onConfirm={commitEditor} onCancel={() => closeEditor(true)}
        />
      ) : (
        <button
          ref={saveTriggerRef} type="button" aria-expanded="false"
          onClick={() => { setEditor({ mode: "create" }); setDraft(""); setError(null); }}
          className={`inline-flex h-7 items-center gap-1 rounded-full border border-dashed border-border bg-transparent px-2.5 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-muted/50 hover:text-foreground ${FOCUS_RING}`}
        >
          <Plus className="size-3 shrink-0" aria-hidden="true" />
          <span>Save View</span>
        </button>
      )}
    </div>
  );
}
