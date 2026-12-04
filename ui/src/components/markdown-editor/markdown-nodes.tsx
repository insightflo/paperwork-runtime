import type { JSX } from "react";
import { CodeHighlightNode, CodeNode } from "@lexical/code";
import { AutoLinkNode, LinkNode, type SerializedLinkNode } from "@lexical/link";
import { ListItemNode, ListNode } from "@lexical/list";
import {
  TRANSFORMERS, type ElementTransformer, type MultilineElementTransformer, type TextMatchTransformer, type Transformer,
} from "@lexical/markdown";
import { $createHorizontalRuleNode, $isHorizontalRuleNode, HorizontalRuleNode } from "@lexical/react/LexicalHorizontalRuleNode";
import { HeadingNode, QuoteNode } from "@lexical/rich-text";
import {
  $createTableCellNode, $createTableNode, $createTableRowNode, $isTableCellNode, $isTableNode, $isTableRowNode,
  TableCellHeaderStates, TableCellNode, TableNode, TableRowNode,
} from "@lexical/table";
import {
  $createParagraphNode, $createTextNode, DecoratorNode, type DOMConversionMap, type DOMExportOutput,
  type LexicalNodeConfig, type NodeKey, type SerializedLexicalNode, type Spread,
} from "lexical";
import { parseMentionChipHref } from "../../lib/mention-chips";

const ALLOWED_IMAGE_PROTOCOLS = new Set(["http:", "https:", "blob:"]);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Allow only http:, https:, blob:, and safe relative paths; reject javascript:, vbscript:, data:, and //. */
export function sanitizeImageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) return trimmed;
  if (!trimmed.includes(":")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_IMAGE_PROTOCOLS.has(parsed.protocol) ? trimmed : null;
  } catch {
    return null;
  }
}

export type SerializedMarkdownImageNode = Spread<{ alt: string; src: string }, SerializedLexicalNode>;

/** Inline image decorator node with strict URL sanitization and HTML import/export support. */
export class MarkdownImageNode extends DecoratorNode<JSX.Element> {
  __src: string;
  __alt: string;

  static getType(): string { return "markdown-image"; }
  static clone(node: MarkdownImageNode): MarkdownImageNode {
    return new MarkdownImageNode(node.__src, node.__alt, node.__key);
  }
  static importJSON(s: SerializedMarkdownImageNode): MarkdownImageNode {
    return new MarkdownImageNode(sanitizeImageUrl(s.src) ?? "", s.alt);
  }
  static importDOM(): DOMConversionMap | null {
    return {
      img: () => ({
        conversion: (domNode: Node) => {
          const img = domNode as Partial<HTMLImageElement>;
          if (domNode.nodeType !== Node.ELEMENT_NODE || img.tagName !== "IMG") return null;
          const safeSrc = sanitizeImageUrl((domNode as Element).getAttribute("src") ?? "");
          if (!safeSrc) return null;
          return { node: $createMarkdownImageNode(safeSrc, (domNode as Element).getAttribute("alt") ?? "") };
        },
        priority: 0,
      }),
    };
  }

  constructor(src = "", alt = "", key?: NodeKey) {
    super(key);
    this.__src = sanitizeImageUrl(src) ?? "";
    this.__alt = alt;
  }
  exportJSON(): SerializedMarkdownImageNode {
    return { ...super.exportJSON(), type: "markdown-image", version: 1, alt: this.__alt, src: this.__src };
  }
  createDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "inline-block align-bottom";
    return span;
  }
  updateDOM(): boolean { return false; }
  exportDOM(): DOMExportOutput {
    const safeSrc = sanitizeImageUrl(this.__src);
    if (!safeSrc) {
      const span = document.createElement("span");
      span.textContent = this.__alt;
      return { element: span };
    }
    const img = document.createElement("img");
    img.src = safeSrc;
    img.alt = this.__alt;
    return { element: img };
  }
  isInline(): boolean { return true; }
  getTextContent(): string { return this.__src ? `![${this.__alt}](${this.__src})` : ""; }
  decorate(): JSX.Element {
    const safeSrc = sanitizeImageUrl(this.__src);
    if (!safeSrc) {
      return <span className="text-xs text-muted-foreground">[invalid image: {this.__alt || "image"}]</span>;
    }
    return <img src={safeSrc} alt={this.__alt} decoding="async" className="max-h-72 rounded" />;
  }
}

export function $createMarkdownImageNode(src: string, alt = ""): MarkdownImageNode {
  return new MarkdownImageNode(src, alt);
}

/** LinkNode replacement preserving verified project:// and agent:// mention hrefs while keeping XSS protection. */
export class MentionSafeLinkNode extends LinkNode {
  static getType(): string { return "mention-safe-link"; }
  static clone(node: MentionSafeLinkNode): MentionSafeLinkNode {
    return new MentionSafeLinkNode(node.__url, { rel: node.__rel, target: node.__target, title: node.__title }, node.__key);
  }
  static importJSON(s: SerializedLinkNode): MentionSafeLinkNode {
    return new MentionSafeLinkNode(s.url, { rel: s.rel ?? null, target: s.target ?? null, title: s.title ?? null }).updateFromJSON(s);
  }
  override sanitizeUrl(url: string): string {
    return parseMentionChipHref(url) ? url : super.sanitizeUrl(url);
  }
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
  export: (node) => (node instanceof MarkdownImageNode && node.__src ? `![${node.__alt}](${node.__src})` : null),
  importRegExp: /!\[([^\[\]]*)\]\(([^()\s]+)\)/,
  regExp: /!\[([^\[\]]*)\]\(([^()\s]+)\)$/,
  replace: (textNode, match) => {
    const safeSrc = sanitizeImageUrl(match[2] ?? "");
    if (!safeSrc) return;
    textNode.replace($createMarkdownImageNode(safeSrc, match[1] ?? ""));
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
    if (!TABLE_SEP_RE.test(lines[startLineIndex + 1] ?? "")) return null;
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

export const EDITOR_TRANSFORMERS: Transformer[] = [IMAGE_TRANSFORMER, ...TRANSFORMERS, HR_TRANSFORMER, TABLE_TRANSFORMER];

export const MARKDOWN_EDITOR_NODES: LexicalNodeConfig[] = [
  HeadingNode, QuoteNode, ListNode, ListItemNode, CodeNode, CodeHighlightNode,
  MentionSafeLinkNode,
  {
    replace: LinkNode,
    with: (node: LinkNode) =>
      new MentionSafeLinkNode(node.getURL(), { rel: node.getRel(), target: node.getTarget(), title: node.getTitle() }),
    withKlass: MentionSafeLinkNode,
  },
  AutoLinkNode, HorizontalRuleNode, TableNode, TableRowNode, TableCellNode, MarkdownImageNode,
];
