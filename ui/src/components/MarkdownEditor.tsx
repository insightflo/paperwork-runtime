import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type DragEvent } from "react";
import { $convertFromMarkdownString } from "@lexical/markdown";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { LinkPlugin } from "@lexical/react/LexicalLinkPlugin";
import { ListPlugin } from "@lexical/react/LexicalListPlugin";
import { MarkdownShortcutPlugin } from "@lexical/react/LexicalMarkdownShortcutPlugin";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { TablePlugin } from "@lexical/react/LexicalTablePlugin";
import { cn } from "../lib/utils";
import {
  ImagePastePlugin, ImperativeEditorPlugin, MarkdownSyncPlugin, MentionDeletionPlugin, type EditorImperativeApi,
} from "./markdown-editor/lexical-markdown-plugins";
import { EDITOR_TRANSFORMERS, MARKDOWN_EDITOR_NODES, sanitizeImageUrl } from "./markdown-editor/markdown-nodes";
import {
  applyMention, decorateProjectMentions, detectMention, type MentionOption, type MentionState,
} from "./markdown-editor/mention-helpers";

export type { MentionOption };

interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  contentClassName?: string;
  onBlur?: () => void;
  imageUploadHandler?: (file: File) => Promise<string>;
  bordered?: boolean;
  /** List of mentionable entities. Enables @-mention autocomplete. */
  mentions?: MentionOption[];
  /** Called on Cmd/Ctrl+Enter */
  onSubmit?: () => void;
}

export interface MarkdownEditorRef {
  focus: () => void;
}

const EDITOR_THEME = {
  heading: { h1: "text-xl font-bold", h2: "text-lg font-bold", h3: "text-base font-semibold" },
  list: { ul: "list-disc pl-5", ol: "list-decimal pl-5", listitem: "list-item" },
  quote: "border-l-2 border-border pl-3 text-muted-foreground",
  code: "block rounded bg-[#1e1e2e] text-[#cdd6f4] p-2 font-mono text-xs overflow-x-auto",
  link: "text-primary underline",
  text: { bold: "font-semibold", italic: "italic", strikethrough: "line-through", code: "font-mono text-[0.85em] bg-accent/60 px-1 rounded" },
  table: "border-collapse w-full my-2 text-sm",
  tableCell: "border border-border px-2 py-1 text-left align-top",
  tableCellHeader: "border border-border px-2 py-1 text-left font-semibold bg-muted/50",
};

const hasFilePayload = (evt: DragEvent<HTMLDivElement>) => Array.from(evt.dataTransfer?.types ?? []).includes("Files");

export const MarkdownEditor = forwardRef<MarkdownEditorRef, MarkdownEditorProps>(function MarkdownEditor({
  value, onChange, placeholder, className, contentClassName, onBlur, imageUploadHandler, bordered = true, mentions, onSubmit,
}: MarkdownEditorProps, forwardedRef) {
  const containerRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef<EditorImperativeApi | null>(null);
  const latestValueRef = useRef(value);
  const initialValueRef = useRef(value);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const imageUploadHandlerRef = useRef(imageUploadHandler);
  imageUploadHandlerRef.current = imageUploadHandler;

  const [mentionState, setMentionState] = useState<MentionState | null>(null);
  const mentionStateRef = useRef<MentionState | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionActive = mentionState !== null && Boolean(mentions?.length);

  const projectColorById = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const m of mentions ?? []) {
      if (m.kind === "project" && m.projectId) map.set(m.projectId, m.projectColor ?? null);
    }
    return map;
  }, [mentions]);

  const filteredMentions = useMemo(() => {
    if (!mentionState || !mentions) return [];
    const q = mentionState.query.toLowerCase();
    return mentions.filter((m) => m.name.toLowerCase().includes(q)).slice(0, 8);
  }, [mentionState?.query, mentions]);

  useImperativeHandle(forwardedRef, () => ({ focus: () => apiRef.current?.focus() }), []);

  const uploadImageFile = useCallback(async (file: File) => {
    const handler = imageUploadHandlerRef.current;
    if (!handler) return;
    try {
      const rawSrc = await handler(file);
      const safeSrc = sanitizeImageUrl(rawSrc);
      if (!safeSrc) {
        setUploadError("Invalid image URL");
        return;
      }
      setUploadError(null);
      apiRef.current?.insertImage(safeSrc, "image");
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Image upload failed");
    }
  }, []);

  const checkMention = useCallback(() => {
    if (!mentions?.length || !containerRef.current) {
      mentionStateRef.current = null;
      setMentionState(null);
      return;
    }
    const result = detectMention(containerRef.current);
    mentionStateRef.current = result;
    setMentionState(result);
    if (result) setMentionIndex(0);
  }, [mentions]);

  useEffect(() => {
    if (!mentions?.length) return;
    const el = containerRef.current;
    const onInput = () => requestAnimationFrame(checkMention);
    document.addEventListener("selectionchange", checkMention);
    el?.addEventListener("input", onInput, true);
    return () => {
      document.removeEventListener("selectionchange", checkMention);
      el?.removeEventListener("input", onInput, true);
    };
  }, [checkMention, mentions]);

  useEffect(() => {
    const editable = containerRef.current?.querySelector('[contenteditable="true"]');
    if (!editable) return;
    decorateProjectMentions(containerRef.current, projectColorById);
    const observer = new MutationObserver(() => decorateProjectMentions(containerRef.current, projectColorById));
    observer.observe(editable, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, [projectColorById, value]);

  const selectMention = useCallback((option: MentionOption) => {
    const state = mentionStateRef.current;
    if (!state) return;
    if (!apiRef.current?.insertMention(state.query, option)) {
      const current = latestValueRef.current;
      const next = applyMention(current, state.query, option);
      if (next !== current) {
        latestValueRef.current = next;
        apiRef.current?.setMarkdown(next);
        onChange(next);
      }
      requestAnimationFrame(() => apiRef.current?.focus());
    }
    requestAnimationFrame(() => decorateProjectMentions(containerRef.current, projectColorById));
    mentionStateRef.current = null;
    setMentionState(null);
  }, [onChange, projectColorById]);

  const initialConfig = useMemo(() => ({
    namespace: "paperwork-markdown-editor",
    nodes: MARKDOWN_EDITOR_NODES,
    theme: EDITOR_THEME,
    editorState: initialValueRef.current ? () => $convertFromMarkdownString(initialValueRef.current, EDITOR_TRANSFORMERS) : undefined,
    onError: (err: Error) => console.error("Lexical editor error:", err),
  }), []);

  const canDropImage = Boolean(imageUploadHandler);

  return (
    <div
      ref={containerRef}
      className={cn(
        "relative paperwork-mdxeditor-scope",
        bordered ? "rounded-md border border-border bg-transparent" : "bg-transparent",
        isDragOver && "ring-1 ring-primary/60 bg-accent/20",
        className,
      )}
      onKeyDownCapture={(e) => {
        if (onSubmit && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault(); e.stopPropagation(); onSubmit(); return;
        }
        if (!mentionActive) return;
        if (e.key === " ") { mentionStateRef.current = null; setMentionState(null); return; }
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); mentionStateRef.current = null; setMentionState(null); return; }
        if (filteredMentions.length > 0) {
          if (e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); setMentionIndex((p) => Math.min(p + 1, filteredMentions.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); setMentionIndex((p) => Math.max(p - 1, 0)); }
          else if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); e.stopPropagation(); selectMention(filteredMentions[mentionIndex]); }
        }
      }}
      onDragEnter={(evt) => { if (canDropImage && hasFilePayload(evt)) { dragDepthRef.current += 1; setIsDragOver(true); } }}
      onDragOver={(evt) => { if (canDropImage && hasFilePayload(evt)) { evt.preventDefault(); evt.dataTransfer.dropEffect = "copy"; } }}
      onDragLeave={() => {
        if (!canDropImage) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setIsDragOver(false);
      }}
      onDrop={(evt) => {
        dragDepthRef.current = 0; setIsDragOver(false);
        if (!canDropImage) return;
        const imageFile = Array.from(evt.dataTransfer?.files ?? []).find((f) => f.type.startsWith("image/"));
        if (imageFile) { evt.preventDefault(); void uploadImageFile(imageFile); }
      }}
    >
      <LexicalComposer initialConfig={initialConfig}>
        <div className={cn("paperwork-mdxeditor relative", !bordered && "paperwork-mdxeditor--borderless")}>
          <RichTextPlugin
            contentEditable={
              <ContentEditable
                aria-label="editable markdown"
                onBlur={() => onBlur?.()}
                className={cn(
                  "paperwork-mdxeditor-editable paperwork-mdxeditor-content mdxeditor-root-contenteditable focus:outline-none [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:list-item",
                  contentClassName,
                )}
              />
            }
            placeholder={placeholder ? <div className="paperwork-mdxeditor-placeholder">{placeholder}</div> : null}
            ErrorBoundary={LexicalErrorBoundary}
          />
          <ListPlugin />
          <LinkPlugin />
          <TablePlugin />
          <HistoryPlugin />
          <MarkdownShortcutPlugin transformers={EDITOR_TRANSFORMERS} />
          <MarkdownSyncPlugin value={value} latestValueRef={latestValueRef} onChange={onChange} />
          <ImperativeEditorPlugin apiRef={apiRef} />
          <MentionDeletionPlugin />
          {canDropImage && <ImagePastePlugin onUploadFile={(file) => void uploadImageFile(file)} />}
        </div>
      </LexicalComposer>

      {mentionActive && filteredMentions.length > 0 && (
        <div
          className="absolute z-50 min-w-[180px] max-h-[200px] overflow-y-auto rounded-md border border-border bg-popover shadow-md"
          style={{ top: mentionState.top + 4, left: mentionState.left }}
        >
          {filteredMentions.map((option, i) => (
            <button
              type="button"
              key={option.id}
              className={cn(
                "flex items-center gap-2 w-full px-3 py-1.5 text-sm text-left hover:bg-accent/50 transition-colors",
                i === mentionIndex && "bg-accent",
              )}
              onMouseDown={(e) => { e.preventDefault(); selectMention(option); }}
              onMouseEnter={() => setMentionIndex(i)}
            >
              {option.kind === "project" && option.projectId ? (
                <span className="inline-flex h-2 w-2 rounded-full border border-border/50" style={{ backgroundColor: option.projectColor ?? "#64748b" }} />
              ) : (
                <span className="text-muted-foreground">@</span>
              )}
              <span>{option.name}</span>
              {option.kind === "project" && option.projectId && (
                <span className="ml-auto text-[10px] uppercase tracking-wide text-muted-foreground">Project</span>
              )}
            </button>
          ))}
        </div>
      )}

      {isDragOver && canDropImage && (
        <div aria-live="polite" className={cn("pointer-events-none absolute inset-1 z-40 flex items-center justify-center rounded-md border border-dashed border-primary/80 bg-primary/10 text-xs font-medium text-primary", !bordered && "inset-0 rounded-sm")}>
          Drop image to upload
        </div>
      )}
      {uploadError && <p role="alert" className="px-3 pb-2 text-xs text-destructive">{uploadError}</p>}
    </div>
  );
});
