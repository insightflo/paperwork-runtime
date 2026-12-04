import { useEffect, type JSX, type MutableRefObject } from "react";
import { CodeHighlightNode, CodeNode } from "@lexical/code";
import { $createLinkNode, AutoLinkNode, LinkNode } from "@lexical/link";
import { ListItemNode, ListNode } from "@lexical/list";
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  TRANSFORMERS,
  type ElementTransformer,
  type MultilineElementTransformer,
  type TextMatchTransformer,
  type Transformer,
} from "@lexical/markdown";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $createHorizontalRuleNode, $isHorizontalRuleNode, HorizontalRuleNode } from "@lexical/react/LexicalHorizontalRuleNode";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { HeadingNode, QuoteNode } from "@lexical/rich-text";
import {
  $createTableCellNode,
  $createTableNode,
  $createTableRowNode,
  $isTableCellNode,
  $isTableNode,
  $isTableRowNode,
  TableCellHeaderStates,
  TableCellNode,
  TableNode,
  TableRowNode,
} from "@lexical/table";
import { buildProjectMentionHref } from "@paperclipai/shared";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  COMMAND_PRIORITY_LOW,
  DecoratorNode,
  PASTE_COMMAND,
  type DOMExportOutput,
  type Klass,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import { registerMentionDeletionCommands } from "../../lib/mention-deletion";
import type { MentionOption } from "./mention-helpers";

export type SerializedMarkdownImageNode = Spread<{ alt: string; src: string }, SerializedLexicalNode>;

/** Inline image decorator node that round-trips with Markdown `![alt](src)`. */
export class MarkdownImageNode extends DecoratorNode<JSX.Element> {
  __src: string;
  __alt: string;
  static getType() { return "markdown-image"; }
  static clone(node: MarkdownImageNode) { return new MarkdownImageNode(node.__src, node.__alt, node.__key); }
  static importJSON(s: SerializedMarkdownImageNode) { return new MarkdownImageNode(s.src, s.alt); }
  constructor(src: string, alt = "", key?: NodeKey) { super(key); this.__src = src; this.__alt = alt; }
  exportJSON(): SerializedMarkdownImageNode {
    return { ...super.exportJSON(), type: "markdown-image", version: 1, alt: this.__alt, src: this.__src };
  }
  createDOM() {
    const span = document.createElement("span");
    span.className = "inline-block align-bottom";
    return span;
  }
  updateDOM() { return false; }
  exportDOM(): DOMExportOutput {
    const img = document.createElement("img");
    img.src = this.__src;
    img.alt = this.__alt;
    return { element: img };
  }
  isInline() { return true; }
  getTextContent() { return `![${this.__alt}](${this.__src})`; }
  decorate(): JSX.Element { return <img src={this.__src} alt={this.__alt} className="max-h-72 rounded" />; }
}

export function $createMarkdownImageNode(src: string, alt = ""): MarkdownImageNode {
  return new MarkdownImageNode(src, alt);
}

const HR_TRANSFORMER: ElementTransformer = {
  dependencies: [HorizontalRuleNode],
  export: (node) => ($isHorizontalRuleNode(node) ? "***" : null),
  regExp: /^(---|\*\*\*|___)\s?$/,
  replace: (parentNode, _children, _match, isImport) => {
    const line = $createHorizontalRuleNode();
    if (isImport || parentNode.getNextSibling()) parentNode.replace(line);
    else parentNode.insertBefore(line);
  },
  type: "element",
};

const IMAGE_TRANSFORMER: TextMatchTransformer = {
  dependencies: [MarkdownImageNode],
  export: (node) => (node instanceof MarkdownImageNode ? `![${node.__alt}](${node.__src})` : null),
  importRegExp: /!\[([^[]*)\]\(([^()\s]+)\)/,
  regExp: /!\[([^[]*)\]\(([^()\s]+)\)$/,
  replace: (textNode, match) => {
    textNode.replace($createMarkdownImageNode(match[2] ?? "", match[1] ?? ""));
  },
  trigger: ")",
  type: "text-match",
};

const TABLE_ROW_RE = /^\|(.+)\|\s?$/;
const TABLE_SEP_RE = /^\|(?:\s*:?-+:?\s*\|)+\s?$/;

const TABLE_TRANSFORMER: MultilineElementTransformer = {
  dependencies: [TableNode, TableRowNode, TableCellNode],
  regExpStart: TABLE_ROW_RE,
  regExpEnd: { optional: true, regExp: /^(?!\|)/ },
  export: (node) => {
    if (!$isTableNode(node)) return null;
    const rows: string[] = [];
    node.getChildren().forEach((row, r) => {
      if (!$isTableRowNode(row)) return;
      const cells = row.getChildren().filter($isTableCellNode).map((c) => c.getTextContent().trim());
      rows.push(`| ${cells.join(" | ")} |`);
      if (r === 0) rows.push(`| ${cells.map(() => "---").join(" | ")} |`);
    });
    return rows.join("\n");
  },
  handleImportAfterStartMatch: ({ lines, rootNode, startLineIndex }) => {
    const rawRows: string[][] = [];
    let idx = startLineIndex;
    while (idx < lines.length && TABLE_ROW_RE.test(lines[idx])) {
      if (!TABLE_SEP_RE.test(lines[idx])) {
        rawRows.push(lines[idx].trim().slice(1, -1).split("|").map((c) => c.trim()));
      }
      idx++;
    }
    if (rawRows.length === 0) return null;
    const table = $createTableNode();
    rawRows.forEach((cells, rowIdx) => {
      const row = $createTableRowNode();
      cells.forEach((text) => {
        const cell = $createTableCellNode(rowIdx === 0 ? TableCellHeaderStates.ROW : TableCellHeaderStates.NO_STATUS);
        cell.append($createParagraphNode().append($createTextNode(text)));
        row.append(cell);
      });
      table.append(row);
    });
    rootNode.append(table);
    return [true, idx - 1];
  },
  replace: () => false,
  type: "multiline-element",
};

export const EDITOR_TRANSFORMERS: Transformer[] = [...TRANSFORMERS, HR_TRANSFORMER, IMAGE_TRANSFORMER, TABLE_TRANSFORMER];

export const LEXICAL_EDITOR_NODES: Array<Klass<LexicalNode>> = [
  HeadingNode, QuoteNode, ListNode, ListItemNode, CodeNode, CodeHighlightNode,
  LinkNode, AutoLinkNode, HorizontalRuleNode, TableNode, TableRowNode, TableCellNode, MarkdownImageNode,
];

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
        editor.update(() => {
          const selection = $getSelection();
          const imageNode = $createMarkdownImageNode(src, alt);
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
          const start = text.lastIndexOf(token, offset);
          if (start === -1) return;
          const before = text.slice(0, start);
          const after = text.slice(offset);
          const space = $createTextNode(after ? ` ${after}` : " ");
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
