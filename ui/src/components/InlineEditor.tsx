import { useState, useRef, useEffect, useCallback } from "react";
import { cn } from "../lib/utils";
import { MarkdownEditor, type MarkdownEditorRef, type MentionOption } from "./MarkdownEditor";
import { useAutosaveIndicator } from "../hooks/useAutosaveIndicator";

interface InlineEditorProps {
  value: string;
  onSave: (value: string) => void | Promise<unknown>;
  as?: "h1" | "h2" | "p" | "span";
  className?: string;
  placeholder?: string;
  multiline?: boolean;
  imageUploadHandler?: (file: File) => Promise<string>;
  mentions?: MentionOption[];
}

/** Shared padding so display and edit modes occupy the exact same box. */
const pad = "px-1 -mx-1";
const markdownPad = "px-1";
const AUTOSAVE_DEBOUNCE_MS = 900;

export function InlineEditor({
  value, onSave, as: Tag = "span", className, placeholder = "Click to edit...",
  multiline = false, imageUploadHandler, mentions,
}: InlineEditorProps) {
  const [editing, setEditing] = useState(false);
  const [multilineFocused, setMultilineFocused] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const displayRef = useRef<HTMLSpanElement>(null);
  const restoreFocusRef = useRef(false);
  const markdownRef = useRef<MarkdownEditorRef>(null);
  const autosaveDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { state: autosaveState, markDirty, reset, runSave } = useAutosaveIndicator();

  useEffect(() => {
    if ((multiline && multilineFocused) || editing || saveError !== null) return;
    setDraft(value);
  }, [value, multiline, multilineFocused, editing, saveError]);

  useEffect(() => () => {
    if (autosaveDebounceRef.current) clearTimeout(autosaveDebounceRef.current);
  }, []);

  const autoSize = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  useEffect(() => {
    if (!editing && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      displayRef.current?.focus();
    }
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
      autoSize(inputRef.current);
    }
  }, [editing, autoSize]);

  const commit = useCallback(async (nextValue = draft) => {
    const trimmed = nextValue.trim();
    if (trimmed && trimmed !== value) {
      try {
        await Promise.resolve(onSave(trimmed));
        setSaveError(null);
      } catch (err) {
        setSaveError(err instanceof Error && err.message ? err.message : "Could not save changes.");
        throw err;
      }
    } else {
      setSaveError(null);
      setDraft(value);
    }
    if (!multiline) {
      setEditing(false);
    }
  }, [draft, multiline, onSave, value]);

  const triggerMultilineSave = useCallback((nextValue = draft) => {
    if (autosaveDebounceRef.current) clearTimeout(autosaveDebounceRef.current);
    const trimmed = nextValue.trim();
    if (!trimmed || trimmed === value) {
      reset();
      setSaveError(null);
      setDraft(value);
      return;
    }
    void Promise.resolve(runSave(() => commit(trimmed))).catch(() => {});
  }, [commit, draft, reset, runSave, value]);

  const handleRetry = useCallback(() => {
    if (retrying) return;
    setRetrying(true);
    const pending = multiline
      ? Promise.resolve(runSave(() => commit(draft)))
      : commit(draft);
    void pending.catch(() => {}).finally(() => setRetrying(false));
  }, [commit, draft, multiline, retrying, runSave]);

  const cancelEdit = useCallback(() => {
    restoreFocusRef.current = !multiline;
    if (autosaveDebounceRef.current) clearTimeout(autosaveDebounceRef.current);
    reset();
    setSaveError(null);
    setDraft(value);
    if (multiline) {
      setMultilineFocused(false);
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    } else {
      setEditing(false);
    }
  }, [multiline, reset, value]);

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" && !multiline) {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      restoreFocusRef.current = true;
      void commit().catch(() => {});
    }
    if (e.key === "Escape") {
      e.preventDefault();
      cancelEdit();
    }
  }

  useEffect(() => {
    if (!multiline || !multilineFocused || saveError !== null) return;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === value) {
      if (autosaveState !== "saved") reset();
      return;
    }
    markDirty();
    if (autosaveDebounceRef.current) clearTimeout(autosaveDebounceRef.current);
    autosaveDebounceRef.current = setTimeout(() => {
      void Promise.resolve(runSave(() => commit(trimmed))).catch(() => {});
    }, AUTOSAVE_DEBOUNCE_MS);
    return () => {
      if (autosaveDebounceRef.current) clearTimeout(autosaveDebounceRef.current);
    };
  }, [autosaveState, commit, draft, markDirty, multiline, multilineFocused, reset, runSave, saveError, value]);

  const errorBanner = saveError ? (
    <div
      role="alert"
      className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
    >
      <span className="min-w-0 truncate">{saveError}</span>
      <button
        type="button"
        disabled={retrying}
        onClick={handleRetry}
        className="shrink-0 rounded border border-destructive/40 bg-background px-2 py-0.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        {retrying ? "Retrying…" : "Retry"}
      </button>
    </div>
  ) : null;

  if (multiline) {
    return (
      <div
        className={cn(markdownPad, "rounded transition-colors", multilineFocused ? "bg-transparent" : "hover:bg-accent/20")}
        onFocusCapture={() => setMultilineFocused(true)}
        onBlurCapture={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setMultilineFocused(false);
          if (saveError !== null) return;
          triggerMultilineSave();
        }}
        onKeyDownCapture={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            if (e.nativeEvent.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
            e.preventDefault();
            e.stopPropagation();
            triggerMultilineSave();
          }
        }}
        onKeyDown={handleKeyDown}
      >
        <MarkdownEditor
          ref={markdownRef}
          value={draft}
          onChange={(next) => { if (saveError) setSaveError(null); setDraft(next); }}
          placeholder={placeholder}
          bordered={false}
          className="bg-transparent"
          contentClassName={cn("paperwork-edit-in-place-content", className)}
          imageUploadHandler={imageUploadHandler}
          mentions={mentions}
          onSubmit={() => triggerMultilineSave()}
        />
        <div className="flex min-h-4 items-center justify-end pr-1">
          <span
            aria-live="polite"
            className={cn(
              "text-[11px] transition-opacity duration-150",
              autosaveState === "error" ? "text-destructive" : "text-muted-foreground",
              autosaveState === "idle" ? "opacity-0" : "opacity-100",
            )}
          >
            {autosaveState === "saving" ? "Autosaving..." : autosaveState === "saved" ? "Saved" : autosaveState === "error" ? "Could not save" : "Idle"}
          </span>
        </div>
        {errorBanner}
      </div>
    );
  }

  if (editing) {
    return (
      <div
        onBlurCapture={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          if (saveError !== null) return;
          void commit().catch(() => {});
        }}
      >
        <textarea
          aria-label={placeholder}
          ref={inputRef}
          value={draft}
          rows={1}
          onChange={(e) => { if (saveError) setSaveError(null); setDraft(e.target.value); autoSize(e.target); }}
          onKeyDown={handleKeyDown}
          className={cn("w-full bg-transparent rounded outline-none resize-none overflow-hidden focus-visible:ring-2 focus-visible:ring-ring", pad, className)}
        />
        {errorBanner}
      </div>
    );
  }

  return (
    <Tag
      className={cn("cursor-pointer rounded hover:bg-accent/50 transition-colors overflow-hidden", pad, !value && "text-muted-foreground italic", className)}
      onClick={() => setEditing(true)}
    >
      <span
        ref={displayRef}
        role="button"
        tabIndex={0}
        aria-label={`Edit ${value || placeholder}`}
        className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          setEditing(true);
        }}
      >
        {value || placeholder}
      </span>
    </Tag>
  );
}
