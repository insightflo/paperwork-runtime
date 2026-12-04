// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { $isLinkNode } from "@lexical/link";
import { $convertFromMarkdownString, $convertToMarkdownString } from "@lexical/markdown";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { $isTableNode } from "@lexical/table";
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, createEditor, type LexicalEditor } from "lexical";
import { ImperativeEditorPlugin, type EditorImperativeApi } from "../lexical-markdown-plugins";
import {
  EDITOR_TRANSFORMERS, MARKDOWN_EDITOR_NODES, MarkdownImageNode, MentionSafeLinkNode, sanitizeImageUrl,
} from "../markdown-nodes";
import { decorateProjectMentions } from "../mention-helpers";

function createTestEditor() {
  return createEditor({
    namespace: "lexical-markdown-plugins-test",
    nodes: MARKDOWN_EDITOR_NODES,
    onError: (error: Error) => { throw error; },
  });
}

function EditorCapturePlugin({ onReady }: { onReady: (editor: LexicalEditor) => void }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => { onReady(editor); }, [editor, onReady]);
  return null;
}

describe("sanitizeImageUrl and MarkdownImageNode XSS guard", () => {
  it("allows safe protocols/relative paths and rejects dangerous URLs", () => {
    expect(sanitizeImageUrl("  https://example.com/a.png  ")).toBe("https://example.com/a.png");
    expect(sanitizeImageUrl("http://localhost:3100/a.png")).toBe("http://localhost:3100/a.png");
    expect(sanitizeImageUrl("blob:https://example.com/uuid")).toBe("blob:https://example.com/uuid");
    expect(sanitizeImageUrl("/api/attachments/1/content")).toBe("/api/attachments/1/content");
    expect(sanitizeImageUrl("./img/a.png")).toBe("./img/a.png");
    expect(sanitizeImageUrl("../img/a.png")).toBe("../img/a.png");
    expect(sanitizeImageUrl("assets/a.png")).toBe("assets/a.png");

    for (const bad of [
      "javascript:alert(1)", "  JAVASCRIPT:alert(1)", "java\nscript:alert(1)", "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>", "data:image/svg+xml,<svg onload=alert(1)>",
      "//evil.example/a.png", "/\\evil.example/a.png", "   ",
    ]) {
      expect(sanitizeImageUrl(bad), bad).toBeNull();
    }
  });

  it("renders inert fallback on invalid MarkdownImageNode and enforces XSS guard in markdown and importDOM", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const editor = createTestEditor();
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();

    editor.update(() => {
      const unsafeNode = new MarkdownImageNode("javascript:alert(1)", "xss");
      expect(unsafeNode.__src).toBe("");
      expect((unsafeNode.exportDOM().element as HTMLElement).tagName).toBe("SPAN");
      expect(unsafeNode.decorate().type).toBe("span");

      $convertFromMarkdownString("![xss](data:image/svg+xml,<svg onload=alert(1)>)", EDITOR_TRANSFORMERS);
      const first = $getRoot().getFirstChild();
      const children = $isElementNode(first) ? first.getChildren() : [];
      expect(children.some((n) => n instanceof MarkdownImageNode)).toBe(false);
      expect(children.some((n) => $isLinkNode(n))).toBe(false);
      expect($getRoot().getTextContent()).toContain("![xss](data:image/svg+xml");

      const domMap = MarkdownImageNode.importDOM();
      const badImg = document.createElement("img");
      badImg.setAttribute("src", "javascript:alert(1)");
      const goodImg = document.createElement("img");
      goodImg.setAttribute("src", "https://example.com/ok.png");
      goodImg.setAttribute("alt", "ok");
      expect(domMap?.img?.(badImg)?.conversion(badImg)).toBeNull();
      const converted = domMap?.img?.(goodImg)?.conversion(goodImg);
      expect(converted && "node" in converted && converted.node instanceof MarkdownImageNode ? converted.node.__src : null)
        .toBe("https://example.com/ok.png");
    });
  });
});

describe("IMAGE_TRANSFORMER and TABLE_TRANSFORMER", () => {
  it("round-trips ![alt](src) as MarkdownImageNode before LINK transformer", () => {
    const editor = createTestEditor();
    let exported = "";
    editor.update(() => {
      $convertFromMarkdownString("![alt](https://example.com/a.png)", EDITOR_TRANSFORMERS);
      const first = $getRoot().getFirstChild();
      const children = $isElementNode(first) ? first.getChildren() : [];
      expect(children.some((n) => n instanceof MarkdownImageNode)).toBe(true);
      expect(children.some((n) => $isLinkNode(n))).toBe(false);
      exported = $convertToMarkdownString(EDITOR_TRANSFORMERS);
    });
    expect(exported).toBe("![alt](https://example.com/a.png)");
  });

  it("round-trips GFM tables while leaving non-table pipe lines untouched", () => {
    const editor = createTestEditor();
    let tableMd = "";
    let pipeMd = "";
    editor.update(() => {
      $convertFromMarkdownString("| Col A | Col B |\n| --- | --- |\n| 1 | 2 |", EDITOR_TRANSFORMERS);
      expect($getRoot().getChildren().some($isTableNode)).toBe(true);
      tableMd = $convertToMarkdownString(EDITOR_TRANSFORMERS);

      $convertFromMarkdownString("| just a pipe |", EDITOR_TRANSFORMERS);
      expect($getRoot().getChildren().some($isTableNode)).toBe(false);
      pipeMd = $convertToMarkdownString(EDITOR_TRANSFORMERS);
    });
    expect(tableMd).toBe("| Col A | Col B |\n| --- | --- |\n| 1 | 2 |");
    expect(pipeMd).toBe("| just a pipe |");
  });
});

describe("MentionSafeLinkNode, decorateProjectMentions, and insertMention", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("preserves project:// and agent:// hrefs while sanitizing javascript: to about:blank", async () => {
    const apiRef = { current: null as EditorImperativeApi | null };
    await act(async () => {
      root.render(
        <LexicalComposer
          initialConfig={{
            namespace: "mention-safe-link-test",
            nodes: MARKDOWN_EDITOR_NODES,
            editorState: () =>
              $convertFromMarkdownString(
                "[@Proj](project://proj-123?c=336699) [@Agent](agent://agent-123) [Bad](javascript:alert1)",
                EDITOR_TRANSFORMERS,
              ),
            onError: (e) => { throw e; },
          }}
        >
          <RichTextPlugin contentEditable={<ContentEditable />} placeholder={null} ErrorBoundary={LexicalErrorBoundary} />
          <ImperativeEditorPlugin apiRef={apiRef} />
        </LexicalComposer>,
      );
    });

    decorateProjectMentions(host, new Map());
    const anchors = Array.from(host.querySelectorAll("a"));
    expect(anchors.map((a) => a.getAttribute("href"))).toEqual([
      "project://proj-123?c=336699", "agent://agent-123", "about:blank",
    ]);
    expect(anchors[0].dataset.projectMention).toBe("true");
    expect(anchors[0].classList.contains("paperwork-project-mention-chip")).toBe(true);
    expect(anchors[0].getAttribute("contenteditable")).toBe("false");
    expect(anchors[0].style.borderColor).toBeTruthy();

    const editor = createTestEditor();
    editor.update(() => {
      $convertFromMarkdownString("[@Proj](project://proj-123?c=336699)", EDITOR_TRANSFORMERS);
      const first = $getRoot().getFirstChild();
      const link = $isElementNode(first) ? first.getFirstChild() : null;
      expect(link).toBeInstanceOf(MentionSafeLinkNode);
      expect($isLinkNode(link)).toBe(true);
      expect((link as MentionSafeLinkNode).sanitizeUrl("javascript:alert(1)")).toBe("about:blank");
    });
  });

  it("replaces exact caret offset in insertMention without double spaces and blocks unsafe insertImage", async () => {
    const apiRef = { current: null as EditorImperativeApi | null };
    let editor!: LexicalEditor;
    await act(async () => {
      root.render(
        <LexicalComposer initialConfig={{ namespace: "insert-mention-test", nodes: MARKDOWN_EDITOR_NODES, onError: (e) => { throw e; } }}>
          <RichTextPlugin contentEditable={<ContentEditable />} placeholder={null} ErrorBoundary={LexicalErrorBoundary} />
          <ImperativeEditorPlugin apiRef={apiRef} />
          <EditorCapturePlugin onReady={(ed) => { editor = ed; }} />
        </LexicalComposer>,
      );
    });

    const setCaret = async (text: string, offset: number) => {
      await act(async () => {
        editor.update(() => {
          const p = $createParagraphNode();
          const t = $createTextNode(text);
          p.append(t);
          $getRoot().clear().append(p);
          t.select(offset, offset);
        });
      });
    };

    await setCaret("@a@a", 2);
    let ok = false;
    await act(async () => { ok = apiRef.current!.insertMention("a", { id: "1", name: "Alice" }); });
    expect(ok).toBe(true);
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe("@Alice @a");

    await setCaret("@a world", 2);
    await act(async () => { ok = apiRef.current!.insertMention("a", { id: "1", name: "Alice" }); });
    expect(ok).toBe(true);
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe("@Alice world");

    await act(async () => { apiRef.current!.insertImage("javascript:alert(1)", "xss"); });
    expect(host.querySelector("img")).toBeNull();
  });
});
