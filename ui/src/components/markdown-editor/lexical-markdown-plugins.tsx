import { useEffect, type MutableRefObject } from "react";
import { $createLinkNode } from "@lexical/link";
import { $convertFromMarkdownString, $convertToMarkdownString } from "@lexical/markdown";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { buildProjectMentionHref } from "@paperclipai/shared";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  COMMAND_PRIORITY_LOW,
  PASTE_COMMAND,
  type LexicalNode,
} from "lexical";
import { registerMentionDeletionCommands } from "../../lib/mention-deletion";
import { $createMarkdownImageNode, EDITOR_TRANSFORMERS, sanitizeImageUrl } from "./markdown-nodes";
import type { MentionOption } from "./mention-helpers";

export interface EditorImperativeApi {
  focus: () => void;
  setMarkdown: (markdown: string) => void;
  insertImage: (src: string, alt?: string) => void;
  insertMention: (query: string, option: MentionOption) => boolean;
}

export function MarkdownSyncPlugin({
  value,
  latestValueRef,
  onChange,
}: {
  value: string;
  latestValueRef: MutableRefObject<string>;
  onChange: (value: string) => void;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (value === latestValueRef.current) return;
    latestValueRef.current = value;
    editor.update(() => $convertFromMarkdownString(value, EDITOR_TRANSFORMERS), { tag: "external-sync" });
  }, [editor, latestValueRef, value]);

  return (
    <OnChangePlugin
      ignoreSelectionChange
      onChange={(editorState, _editor, tags) => {
        if (tags.has("external-sync")) return;
        const markdown = editorState.read(() => $convertToMarkdownString(EDITOR_TRANSFORMERS));
        if (markdown === latestValueRef.current) return;
        latestValueRef.current = markdown;
        onChange(markdown);
      }}
    />
  );
}

export function ImperativeEditorPlugin({ apiRef }: { apiRef: MutableRefObject<EditorImperativeApi | null> }) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    apiRef.current = {
      focus: () => editor.focus(undefined, { defaultSelection: "rootEnd" }),
      setMarkdown: (markdown) => {
        editor.update(() => $convertFromMarkdownString(markdown, EDITOR_TRANSFORMERS), { tag: "external-sync" });
      },
      insertImage: (src, alt = "image") => {
        const safeSrc = sanitizeImageUrl(src);
        if (!safeSrc) return;
        editor.update(() => {
          const selection = $getSelection();
          const imageNode = $createMarkdownImageNode(safeSrc, alt);
          const trailing = $createParagraphNode();
          if ($isRangeSelection(selection)) {
            selection.insertNodes([imageNode]);
            imageNode.getTopLevelElementOrThrow().insertAfter(trailing);
          } else {
            $getRoot().append($createParagraphNode().append(imageNode), trailing);
          }
          trailing.selectStart();
        });
      },
      insertMention: (query, option) => {
        let inserted = false;
        editor.update(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
          const anchorNode = selection.anchor.getNode();
          if (!$isTextNode(anchorNode)) return;
          const text = anchorNode.getTextContent();
          const token = `@${query}`;
          const offset = selection.anchor.offset;
          const start = offset - token.length;
          if (start < 0 || text.slice(start, offset) !== token) return;
          const before = text.slice(0, start);
          const after = text.slice(offset);
          const space = $createTextNode(after ? (after.startsWith(" ") ? after : ` ${after}`) : " ");
          const nodes: LexicalNode[] = [];
          if (before) nodes.push($createTextNode(before));
          if (option.kind === "project" && option.projectId) {
            const link = $createLinkNode(buildProjectMentionHref(option.projectId, option.projectColor ?? null));
            link.append($createTextNode(`@${option.name}`));
            nodes.push(link, space);
          } else {
            nodes.push($createTextNode(`@${option.name}`), space);
          }
          anchorNode.replace(nodes[0]);
          let prev = nodes[0];
          for (let i = 1; i < nodes.length; i++) {
            prev.insertAfter(nodes[i]);
            prev = nodes[i];
          }
          space.select(1, 1);
          inserted = true;
        });
        return inserted;
      },
    };
    return () => { apiRef.current = null; };
  }, [apiRef, editor]);

  return null;
}

export function MentionDeletionPlugin() {
  const [editor] = useLexicalComposerContext();
  useEffect(() => registerMentionDeletionCommands(editor), [editor]);
  return null;
}

export function ImagePastePlugin({ onUploadFile }: { onUploadFile: (file: File) => void }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    return editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        const items = (event as ClipboardEvent | null)?.clipboardData?.items;
        if (!items) return false;
        for (const item of items) {
          if (item.kind === "file" && item.type.startsWith("image/")) {
            const file = item.getAsFile();
            if (file) {
              (event as ClipboardEvent).preventDefault();
              onUploadFile(file);
              return true;
            }
          }
        }
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
  }, [editor, onUploadFile]);
  return null;
}
